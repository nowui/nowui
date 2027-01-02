//! 受信宿主的逐项更新裁决。离线检查不签发写入凭证，受控写入单独核验资格。
mod controlled;
mod intent;
mod page;
pub use page::{ControlledPage, PageApproval, PageDecision, RelatedApproval};
pub mod receipt;
pub use controlled::fields;
pub use controlled::{ControlledUpdate, LocalSource};

use super::{Command, Error, Grant, Groups, Result, Trace, Update, allow, decimal, input, model};
use crate::{
    api::{MAX_REQUEST_BYTES, setup},
    security::authentication::Scope,
};
use nowui_ir::{AccessMode, Action, ApiPlan, FieldKind, Operation};
use std::{collections::BTreeMap, time::SystemTime};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Root {
    pub scope: Scope,
    pub build_id: [u8; 64],
    pub operation: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Principal {
    Anonymous,
    Login {
        subject: Uuid,
        session_generation: Uuid,
        appointment: Option<Uuid>,
    },
}

/// 入口与授权来源独立核对同一主体、会话代次、所选任职和授权修订。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Context {
    pub root: Root,
    pub principal: Principal,
    pub revision: Uuid,
}

pub struct Verified {
    pub context: Context,
    /// 宿主取会话、主体和本次任职有效期的交集。
    pub expires_at: SystemTime,
}

pub struct Path {
    pub id: Uuid,
    pub context: Context,
    pub operation_allowed: bool,
    pub grant: Grant,
    pub expires_at: SystemTime,
}

/// 宿主只能从同一环境、应用、域与当前修订取齐候选，不可预先合并各授予。
pub struct Snapshot {
    pub current: Verified,
    pub paths: Vec<Path>,
}

pub trait Authority {
    type Request;
    /// 认证异常必须拒绝，不可降为匿名。
    fn verify(&self, request: Self::Request) -> Option<Verified>;
    /// 同时核实会话仍有效、任职属于主体且适用、本次授权修订仍在生效。
    fn current(&self, root: Root, principal: Principal) -> Option<Snapshot>;
}

pub struct Decision {
    /// 与原始输入下标一一对应。等价授予只保留一个完整依据。
    pub paths: Vec<Uuid>,
    pub group_count: usize,
    pub revision: Uuid,
}

pub struct BoundUpdate<'a, A> {
    authority: A,
    root: Root,
    op: &'a Operation,
    command: &'a Command,
    update: Update<'a>,
    max_bytes: usize,
    build_id: &'a str,
}

impl<'a, A> BoundUpdate<'a, A> {
    /// root 由宿主独立批准。这里只复用结构检查，不经普通 API 装载或建连。
    pub fn bind(plan: &'a mut ApiPlan, root: Root, authority: A) -> Result<Self> {
        Self::bind_kind(plan, root, authority, None)
    }

    fn bind_kind(
        plan: &'a mut ApiPlan,
        root: Root,
        authority: A,
        recovery: Option<nowui_ir::Recovery>,
    ) -> Result<Self> {
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        plan.check_access().map_err(|_| Error::Plan)?;
        setup::validate_structure(plan, None)?;
        let scope = root.scope;
        if [
            scope.application,
            scope.environment,
            scope.domain,
            root.operation,
        ]
        .iter()
        .any(Uuid::is_nil)
            || plan.assembly.application.id != scope.application.to_string()
            || plan.build_id.as_bytes() != root.build_id
        {
            return Err(Error::Plan);
        }
        let id = root.operation.to_string();
        let op = plan
            .operations
            .iter()
            .find(|op| op.id == id)
            .ok_or(Error::Plan)?;
        let Action::Command(command) = &op.action else {
            return Err(Error::Plan);
        };
        let update = Update::new(model(plan, &command.model)?, command)?;
        if !op.service_calls.is_empty()
            || command.result.is_some()
            || command.recovery != recovery
            || update
                .columns
                .iter()
                .any(|c| c.kind == FieldKind::Currency || decimal::currency_id(c).is_some())
        {
            return Err(Error::Plan);
        }
        Ok(Self {
            authority,
            root,
            op,
            command,
            update,
            build_id: &plan.build_id,
            max_bytes: MAX_REQUEST_BYTES.min(plan.max_request_bytes as usize),
        })
    }

    pub fn evaluate(&self, request: A::Request, body: &str) -> Result<Decision>
    where
        A: Authority,
    {
        let proof = self.authority.verify(request).ok_or(Error::Forbidden)?;
        self.check_proof(&proof)?;
        let snapshot = self
            .authority
            .current(self.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        let mut trace = Trace::start(self.build_id, &self.op.id);
        self.prepare(&proof, &snapshot, body, &mut trace)
            .map(|(decision, _)| decision)
    }

    fn check_proof(&self, proof: &Verified) -> Result<()> {
        let context = proof.context;
        let mode = self.op.access.as_ref().map(|a| a.mode);
        if context.root != self.root
            || !context.valid(mode)
            || proof.expires_at <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    fn eligible<'s>(
        &self,
        proof: &Verified,
        snapshot: &'s Snapshot,
    ) -> Result<BTreeMap<Uuid, (&'s Path, &'s std::collections::BTreeSet<Uuid>)>> {
        let context = proof.context;
        let mode = self.op.access.as_ref().map(|a| a.mode);
        let now = SystemTime::now();
        let expiry = proof.expires_at.min(snapshot.current.expires_at);
        if snapshot.current.context != context || expiry <= now {
            return Err(Error::Forbidden);
        }

        let mut ids = std::collections::HashSet::new();
        let mut eligible = BTreeMap::new();
        for path in &snapshot.paths {
            if path.id.is_nil() || !ids.insert(path.id) {
                return Err(Error::Forbidden);
            }
            if path.context == context
                && path.expires_at > now
                && (mode.is_some() || path.operation_allowed)
                && path.grant.operation_id == self.op.id
                && self.update.check_filters(&path.grant).is_ok()
                && let Ok(keys) = path.grant.keys(self.update.model)
            {
                eligible.insert(path.id, (path, keys));
            }
        }
        if eligible.is_empty() {
            return Err(Error::Forbidden);
        }
        Ok(eligible)
    }

    fn prepare(
        &self,
        proof: &Verified,
        snapshot: &Snapshot,
        body: &str,
        trace: &mut Trace,
    ) -> Result<(Decision, Groups)> {
        let context = proof.context;
        let expiry = proof.expires_at.min(snapshot.current.expires_at);
        let eligible = self.eligible(proof, snapshot)?;
        if body.len() > self.max_bytes {
            return Err(Error::Limit);
        }
        let batch = input::split(&self.op.action, body, trace)?;
        let mut selected = Vec::with_capacity(batch.rows.len());
        let mut candidates = Vec::new();
        let (groups, _) =
            self.update
                .group_changes(self.command, &batch.rows, trace, |index, key, column| {
                    if let Some(column) = column {
                        candidates.retain(|path: &&Path| {
                            allow(&path.grant.write, self.update.model, column).is_ok()
                        });
                        selected[index] = *candidates.first().ok_or(Error::Forbidden)?;
                    } else {
                        candidates.clear();
                        candidates.extend(
                            eligible
                                .values()
                                .filter(|(_, keys)| keys.contains(&key))
                                .map(|(path, _)| *path),
                        );
                        selected.push(*candidates.first().ok_or(Error::Forbidden)?);
                    }
                    Ok(())
                })?;
        let end = SystemTime::now();
        if end >= expiry || selected.iter().any(|path| path.expires_at <= end) {
            return Err(Error::Forbidden);
        }
        let paths = selected.into_iter().map(|path| path.id).collect();
        Ok((
            Decision {
                paths,
                group_count: groups.len(),
                revision: context.revision,
            },
            groups,
        ))
    }
}

impl Context {
    pub(in crate::api) fn valid(&self, mode: Option<AccessMode>) -> bool {
        !self.revision.is_nil()
            && match self.principal {
                Principal::Anonymous => mode == Some(AccessMode::Public),
                Principal::Login {
                    subject,
                    session_generation,
                    appointment,
                } => {
                    !subject.is_nil()
                        && !session_generation.is_nil()
                        && !appointment.is_some_and(|id| id.is_nil())
                }
            }
    }
}

#[cfg(test)]
mod tests;
