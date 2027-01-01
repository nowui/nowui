//! 隔离的双列存储。装配独占空模式，密钥仅用于本次合成数据，不允许重开已有表。
mod lookup_rotation;
use lookup_rotation::LookupState;
pub use lookup_rotation::{LookupRow, LookupSlot, LookupStep};
mod read;
mod rotation;
mod storage;
mod update;

use super::super::{Principal, Root, Verified};
use super::{Authority, BoundUpdate, Error, LocalSource, Result, Update};
use crate::{
    api::{
        Database, MAX_REQUEST_BYTES,
        db::{Lease, Target},
    },
    security::{
        self, EphemeralKeys, Purpose, Scope,
        fields::{self, BoundField, Path, PhoneRule},
        lookup::{self, BoundLookup},
    },
};
use deadpool_postgres::Pool;
use nowui_ir::{ApiPlan, DirectPage, ProtectedColumn, quote_identifier as quote};
use std::{sync::Arc, time::SystemTime};
use uuid::Uuid;

/// 受信来源按本次任职和同一完整路径批准用途。核准遮蔽展示不包含查找或判空。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Use {
    Display(PhoneRule),
    Equal(Uuid),
    IsNull(Uuid),
    ProtectAndIndex(Uuid),
}

pub trait FieldAuthority: Authority {
    fn allows(&self, path: &super::super::Path, field: Uuid, usage: Use) -> bool;

    /// 查找依据换代独立授权。退回、撤旧及恢复依赖需分别核准。
    fn allows_lookup_rotation(
        &self,
        _write: Root,
        _service: Uuid,
        _previous: Uuid,
        _step: LookupStep,
    ) -> bool {
        false
    }

    /// 维护权限独立于业务操作。撤旧前宿主还须核清恢复点和回退依赖。
    fn allows_rotation(
        &self,
        _write: Root,
        _service: Uuid,
        _previous: Uuid,
        _step: RotationStep,
    ) -> bool {
        false
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RotationStep {
    Activate,
    Replace(Uuid),
    Revoke(Uuid),
}

#[derive(Clone, Copy)]
pub struct ColumnApproval {
    pub field: Uuid,
    pub equality_rule: Uuid,
    pub mask: PhoneRule,
}

pub struct Approval {
    pub read: Root,
    pub write: Root,
    pub module: Uuid,
    pub model: Uuid,
    pub unique: ColumnApproval,
    pub nullable: ColumnApproval,
    pub lookup_generation: Uuid,
}

struct Column<'a> {
    policy: ColumnApproval,
    field: &'a nowui_ir::Field,
    lookup: BoundLookup,
    input: BoundField,
    output: BoundField,
}

pub struct Store<'a, A, K> {
    source: &'a LocalSource<A>,
    keys: &'a mut EphemeralKeys<K>,
    rotation: Option<(Uuid, Uuid)>,
    page: DirectPage<'a>,
    read: Root,
    writer: BoundUpdate<'a, ()>,
    columns: [Column<'a>; 2],
    generation: Uuid,
    lookup_state: LookupState,
    pool: Pool,
    target: Arc<Target>,
    table: String,
    key: String,
    catalog: String,
    budget: crate::BatchExecutor,
}

fn protection<T>(result: security::Result<T>) -> Result<T> {
    result.map_err(|e| match e {
        security::Error::Unavailable => Error::Protection,
        security::Error::InvalidInput => Error::Input,
        security::Error::Rejected => Error::Forbidden,
    })
}

fn field_revision(version: i64) -> Result<std::num::NonZeroU64> {
    u64::try_from(version)
        .ok()
        .and_then(std::num::NonZeroU64::new)
        .ok_or(Error::Protection)
}

fn subject(proof: &Verified) -> Result<Uuid> {
    if let Principal::Login { subject, .. } = proof.context.principal
        && !subject.is_nil()
        && proof.expires_at > SystemTime::now()
    {
        Ok(subject)
    } else {
        Err(Error::Forbidden)
    }
}

impl<'a> Column<'a> {
    fn bind(
        plan: &mut ApiPlan,
        approval: &Approval,
        origin: &ProtectedColumn<'a>,
        policy: &ColumnApproval,
    ) -> Result<Self> {
        if policy.field.to_string() != origin.field.id {
            return Err(Error::Plan);
        }
        let build_id = &plan.build_id.clone();
        let scope = Scope {
            environment: approval.read.scope.environment,
            domain: approval.read.scope.domain,
            purpose: Purpose::Field,
        };
        let field = policy.field;
        let model = approval.model;
        let usage = |operation, path| fields::Approval {
            build_id,
            operation,
            model,
            field,
            scope,
            path,
        };
        let input = protection(BoundField::bind(
            plan,
            usage(
                approval.write.operation,
                Path::Input(&origin.assignment.input),
            ),
        ))?;
        let output = protection(BoundField::bind(
            plan,
            usage(
                approval.read.operation,
                Path::Masked(&origin.projection.name, policy.mask),
            ),
        ))?;
        let lookup = protection(BoundLookup::bind(
            plan,
            lookup::Approval {
                build_id,
                operation: approval.read.operation,
                model,
                field,
                scope: Scope {
                    purpose: Purpose::Lookup,
                    ..scope
                },
                input: &origin.filter.input,
                rule: policy.equality_rule,
            },
        ))?;
        Ok(Self {
            policy: *policy,
            field: origin.field,
            lookup,
            input,
            output,
        })
    }
}

/// 空模式中每个合成对象的两列初值。版本从 1 开始。
pub struct Seed<'s> {
    pub key: Uuid,
    pub unique: &'s str,
    pub nullable: Option<&'s str>,
}

impl<'a, A: Authority, K: security::Authority> Store<'a, A, K> {
    /// 宿主先重读同版计划并独立核准规则、两个根和两个原列。
    /// owner 只用于安装，合成初值另按准备主体核权。
    pub async fn initialize(
        plan: &'a mut ApiPlan,
        approval: Approval,
        source: &'a LocalSource<A>,
        keys: &'a mut EphemeralKeys<K>,
        database: Database,
        owner: Database,
        seed: (Uuid, &[Seed<'_>]),
    ) -> Result<Self> {
        Self::initialize_store(plan, approval, source, keys, (database, owner), seed, false).await
    }

    /// 明确选用新空模式的双槽安装。不能为已有表补录安装依据。
    pub async fn initialize_rotatable(
        plan: &'a mut ApiPlan,
        approval: Approval,
        source: &'a LocalSource<A>,
        keys: &'a mut EphemeralKeys<K>,
        database: Database,
        owner: Database,
        seed: (Uuid, &[Seed<'_>]),
    ) -> Result<Self> {
        Self::initialize_store(plan, approval, source, keys, (database, owner), seed, true).await
    }

    async fn initialize_store(
        plan: &'a mut ApiPlan,
        approval: Approval,
        source: &'a LocalSource<A>,
        keys: &'a mut EphemeralKeys<K>,
        (database, owner): (Database, Database),
        seed: (Uuid, &[Seed<'_>]),
        rotatable: bool,
    ) -> Result<Self> {
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        let pair = crate::api::setup::validate_protected_pair(plan)?;
        let read = approval.read;
        let write = approval.write;
        if read.scope != write.scope
            || read.build_id != write.build_id
            || read.build_id != plan.build_id.as_bytes()
            || read.operation.to_string() != pair.read.id
            || write.operation.to_string() != pair.write.id
            || read.scope.application.to_string() != plan.assembly.application.id
            || approval.module.to_string() != pair.model.module_id
            || approval.model.to_string() != pair.model.id
            || approval.lookup_generation.is_nil()
            || pair.command.recovery.is_some()
            || pair.command.result.is_some()
            || pair.command.precondition.is_some()
            || pair.version.column != "version"
            || pair.query.order_by.len() != 1
            || pair.query.order_by[0].field.field != pair.key.name
            || !pair.query.exists.is_empty()
            || pair.unique.fields[0].field_id != approval.unique.field.to_string()
        {
            return Err(Error::Plan);
        }
        let mut origins = pair.fields;
        origins.sort_by_key(|c| c.field.nullable);
        let mut checked = plan.clone();
        let columns = [
            Column::bind(&mut checked, &approval, &origins[0], &approval.unique)?,
            Column::bind(&mut checked, &approval, &origins[1], &approval.nullable)?,
        ];
        let page = DirectPage {
            operation: pair.read,
            model: pair.model,
            query: pair.query,
            read: origins.iter().map(|o| (o.projection, o.field)).collect(),
            filter: pair
                .query
                .filters
                .iter()
                .map(|f| {
                    origins
                        .iter()
                        .find(|c| c.filter.input == f.input)
                        .map(|c| (f, c.field))
                        .ok_or(Error::Plan)
                })
                .collect::<Result<_>>()?,
            order: vec![(&pair.query.order_by[0], pair.key)],
        };
        let writer = BoundUpdate {
            authority: (),
            root: write,
            op: pair.write,
            command: pair.command,
            update: Update::new(pair.model, pair.command)?,
            max_bytes: (plan.max_request_bytes as usize).min(MAX_REQUEST_BYTES),
            build_id: &plan.build_id,
        };
        let (pool, target) = database.pool()?;
        let budget = crate::BatchExecutor::new(crate::BatchLimits {
            max_items: crate::api::input::MAX_ITEMS,
            max_bytes: writer.max_bytes,
            max_concurrent_batches: crate::api::db::CONNECTIONS,
            max_in_flight_bytes: writer.max_bytes * crate::api::db::CONNECTIONS,
        })
        .map_err(|_| Error::Plan)?;
        let mut store = Self {
            budget,
            source,
            keys,
            rotation: None,
            page,
            read,
            writer,
            columns,
            generation: approval.lookup_generation,
            lookup_state: LookupState::new(rotatable, seed.1)?,
            pool,
            target,
            table: quote(&pair.model.table),
            key: quote(&pair.key.column),
            catalog: String::new(),
        };
        store.catalog = store.install(owner, seed).await?;
        Ok(store)
    }
}
impl<A: FieldAuthority, K: security::Authority> Store<'_, A, K> {
    pub async fn query(
        &self,
        request: A::Request,
        body: &str,
        trace: &mut super::Trace,
    ) -> Result<Vec<u8>> {
        self.check_call(trace, self.read, body)?;
        self.limited(body, self.read_page(request, body, trace))
            .await
    }
    pub async fn update(
        &self,
        request: A::Request,
        body: &str,
        trace: &mut super::Trace,
    ) -> Result<()> {
        self.check_call(trace, self.writer.root, body)?;
        let result = self
            .limited(body, self.apply_update(request, body, trace))
            .await;
        if trace.outcome == super::Outcome::Unknown {
            return Err(Error::CommitUnknown);
        }
        result
    }

    async fn limited<T>(&self, body: &str, work: impl Future<Output = Result<T>>) -> Result<T> {
        let task = self.budget.run(std::slice::from_ref(&body), |_| work);
        tokio::time::timeout(std::time::Duration::from_secs(8), task)
            .await
            .map_err(|_| Error::Busy)?
            .map_err(|_| Error::Busy)?
    }

    fn check_call(&self, trace: &super::Trace, root: Root, body: &str) -> Result<()> {
        if trace.build_id != self.writer.build_id
            || trace.operation_id != root.operation.to_string()
            || trace.outcome != super::Outcome::Rejected
            || trace.receipt_lookup
            || !trace.statements.is_empty()
        {
            return Err(Error::Forbidden);
        }
        if body.len() > self.writer.max_bytes {
            return Err(Error::Limit);
        }
        Ok(())
    }
    async fn connection(&self, trace: &mut super::Trace, now: std::time::Instant) -> Result<Lease> {
        let mut conn = Lease::acquire(&self.pool).await?;
        conn.observe(&mut trace.connection, now);
        Ok(conn)
    }
}
