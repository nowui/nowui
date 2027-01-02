//! 只执行编译器提供的 ApiPlan。所有输入值经校验后以参数传入 PostgreSQL。
mod access;
mod admission;
mod aggregate;
mod bounded;
pub mod cache;
mod calendar;
mod capacity;
mod collection;
mod collection_read;
mod command_result;
#[cfg(any(unix, feature = "security-openssl"))]
mod commit;
mod create;
mod cursor;
mod db;
mod decimal;
mod delete_lock;
mod explain;
#[cfg(unix)]
pub mod file;
mod filter;
mod grouped;
mod input;
mod key_evidence;
mod keys;
#[cfg(feature = "security-openssl")]
mod login_catalog;
#[cfg(feature = "security-openssl")]
pub mod login_history;
#[cfg(feature = "security-openssl")]
pub mod login_session;
#[cfg(feature = "migration")]
mod migration;
pub mod notification;
pub mod organization;
mod output;
#[cfg(feature = "security-openssl")]
pub mod password_login;
mod protection;
mod read;
mod receipt_installation;
pub mod schedule;
mod setup;
pub mod sheet;
#[cfg(feature = "security-openssl")]
pub mod sms;
mod trace;
pub mod worker;
pub mod workflow;
mod write;

pub use access::Grant;
pub use capacity::CapacityLimits;
pub use collection::CollectionVersion;
pub use db::Database;
pub use delete_lock::DeleteLockApproval;
#[cfg(feature = "migration")]
pub use migration::{MigrationOwner, ReceiptHistory};
pub use protection::Report;
use std::sync::Arc;
use tokio::sync::RwLock;
pub use trace::{Outcome, ResultCheck, Trace};
#[cfg(feature = "security-openssl")]
pub use write::authorization;

use crate::BatchExecutor;
use deadpool_postgres::Pool;
use nowui_ir::{Action, ApiPlan, Field, FieldKind, Model};
use std::time::Duration;

pub const MAX_REQUEST_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    Input,
    Forbidden,
    Conflict,
    Declared(String),
    Limit,
    Busy,
    CommitUnknown,
    Database,
    Protection,
    Plan,
}
type Result<T> = std::result::Result<T, Error>;

impl From<tokio_postgres::Error> for Error {
    fn from(error: tokio_postgres::Error) -> Self {
        match error.code().map(|code| code.code()) {
            Some("NU001") => Error::Protection,
            Some("40P01" | "40001" | "23503" | "23505") => Error::Conflict,
            Some("55P03" | "57014") => Error::Busy,
            _ => Error::Database,
        }
    }
}

fn model<'a>(plan: &'a ApiPlan, name: &str) -> Result<&'a Model> {
    plan.models
        .iter()
        .find(|m| m.name == name)
        .ok_or(Error::Plan)
}

fn field<'a>(model: &'a Model, name: &str) -> Result<&'a Field> {
    model
        .fields
        .iter()
        .find(|f| f.name == name)
        .ok_or(Error::Plan)
}

fn primary_key(model: &Model) -> Result<&Field> {
    model
        .fields
        .iter()
        .find(|f| f.kind == FieldKind::PrimaryKey)
        .ok_or(Error::Plan)
}

pub struct Api {
    // 受控分页只装入其普通模型及外键闭包，原装配与构建标识始终完整保留。
    page_tables: Option<std::collections::BTreeSet<String>>,
    plan: ApiPlan,
    delete_locks: Vec<DeleteLockApproval>,
    collection_version: Option<collection::Scope>,
    pool: Pool,
    target: Arc<db::Target>,
    admission: RwLock<admission::State>,
    invalidation: admission::Invalidation,
    budget: BatchExecutor,
}

impl Api {
    pub fn new(
        plan: ApiPlan,
        database: Database,
        delete_locks: Vec<DeleteLockApproval>,
        collection_version: Option<CollectionVersion>,
    ) -> Result<Self> {
        setup::validate(&plan, collection_version.as_ref())?;
        delete_lock::validate(&plan, &delete_locks)?;
        let collection_version = collection_version.map(|s| s.validate(&plan)).transpose()?;
        let (pool, target) = database.pool()?;
        Self::configured(plan, delete_locks, collection_version, pool, target)
    }

    fn configured(
        plan: ApiPlan,
        delete_locks: Vec<DeleteLockApproval>,
        collection_version: Option<collection::Scope>,
        pool: Pool,
        target: Arc<db::Target>,
    ) -> Result<Self> {
        let max_bytes = (plan.max_request_bytes as usize).min(MAX_REQUEST_BYTES);
        let budget = capacity::process()
            .online
            .within(max_bytes)
            .ok_or(Error::Plan)?;
        Ok(Self {
            page_tables: None,
            plan,
            delete_locks,
            collection_version,
            pool,
            target,
            admission: RwLock::new(admission::State::default()),
            invalidation: Arc::new(|line| eprintln!("{line}")),
            budget,
        })
    }

    fn storage_models(&self) -> impl Iterator<Item = &Model> {
        self.plan.models.iter().filter(|m| {
            self.page_tables
                .as_ref()
                .is_none_or(|ids| ids.contains(&m.id))
        })
    }

    pub fn plan(&self) -> &ApiPlan {
        &self.plan
    }

    pub async fn execute(
        &self,
        grant: &Grant,
        body: &[u8],
        trace: &mut Trace,
    ) -> Result<Option<Vec<u8>>> {
        if self.page_tables.is_some()
            || trace.build_id != self.plan.build_id
            || grant.operation_id != trace.operation_id
        {
            return Err(Error::Forbidden);
        }
        let operation = self
            .plan
            .operations
            .iter()
            .find(|op| op.id == grant.operation_id)
            .ok_or(Error::Forbidden)?;
        // 普通入口没有原键、持久受理或核对授权，不得执行承诺回执的命令。
        if matches!(&operation.action, Action::Command(c) if c.recovery.is_some())
            || matches!(&operation.action, Action::Create(_))
        {
            return Err(Error::Plan);
        }
        if body.len() > self.plan.max_request_bytes as usize || body.len() > MAX_REQUEST_BYTES {
            return Err(Error::Limit);
        }
        let _permit = trace.online(&self.budget, body.len())?;
        let work = async {
            let request = input::split(
                &operation.action,
                std::str::from_utf8(body).map_err(|_| Error::Input)?,
                trace,
            )?;
            let rows = &request.rows;
            let admission = self.authorize(operation, trace).await?;
            let (result, result_field) = match &operation.action {
                Action::Authentication(_) => return Err(Error::Plan),
                Action::CollectionQuery(query) => (
                    self.collection(query, grant, rows[0], &admission, trace)
                        .await,
                    query.items.as_str(),
                ),
                Action::BoundedQuery(query) => (
                    self.bounded(query, grant, rows[0], &admission, trace).await,
                    query.result.as_str(),
                ),
                Action::AggregateQuery(query) => (
                    self.aggregate(query, grant, rows[0], &admission, trace)
                        .await,
                    query.result.as_str(),
                ),
                Action::TotalQuery(query) => (
                    self.total(query, grant, rows[0], &admission, trace).await,
                    query.result.as_str(),
                ),
                Action::GroupedQuery(query) => (
                    self.grouped(query, grant, rows[0], &admission, trace).await,
                    "list",
                ),
                Action::Query(query) => (
                    self.page(query, grant, rows[0], &admission, trace).await,
                    "list",
                ),
                Action::Command(_) | Action::VariantCommand(_) => {
                    let command = request.update.ok_or(Error::Plan)?;
                    let batch = self.updates(command, grant, rows, trace)?;
                    return self.write(batch, &admission, trace).await;
                }
                Action::Delete(command) => {
                    let batch = self.delete(command, grant, rows)?;
                    return self.write(batch, &admission, trace).await;
                }
                Action::CollectionSave(spec) => {
                    let result = match self.prepare_collection(spec, grant, rows[0], trace) {
                        Ok(batch) => self.write(batch, &admission, trace).await,
                        Err(error) => Err(error),
                    };
                    if let Err(Error::Declared(code)) = &result {
                        admission.check(trace)?;
                        trace.declared_error = Some(code.clone());
                    }
                    return result;
                }
                Action::Create(command) => {
                    let batch = create::prepare(&self.plan, command, grant, rows, trace)?;
                    return self.write(batch, &admission, trace).await;
                }
            };
            // 分组与单行读取的声明错误也会透露查询结果，交付前须复核本次准入。
            if let Err(Error::Declared(code)) = &result {
                admission.check(trace)?;
                match &operation.action {
                    Action::CollectionQuery(q) if &q.on_missing.code == code => {
                        trace.declared_error = Some(code.clone());
                    }
                    Action::BoundedQuery(q)
                        if q.on_missing.as_ref().is_some_and(|m| &m.code == code) =>
                    {
                        trace.declared_error = Some(code.clone());
                    }
                    Action::GroupedQuery(q) if &q.missing_error == code => {}
                    _ => return Err(Error::Plan),
                }
            }
            let page = result?;
            let bytes = output::encode(&page)?;
            admission.check(trace)?;
            trace.result_count = Some(match page.get(result_field) {
                Some(serde_json::Value::Array(rows)) => rows.len(),
                Some(serde_json::Value::Object(_)) => 1,
                Some(serde_json::Value::Null) => 0,
                _ => return Err(Error::Database),
            });
            trace.outcome = Outcome::Read;
            Ok(Some(bytes))
        };
        match tokio::time::timeout(Duration::from_secs(8), work).await {
            Ok(result) => result,
            Err(_) if trace.outcome == Outcome::Unknown => Err(Error::CommitUnknown),
            _ => Err(Error::Busy),
        }
    }
}
