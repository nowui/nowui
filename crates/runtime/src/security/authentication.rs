//! 可信宿主为应用选择唯一 IAM 来源，逐次核准匿名进入认证意图。
//! 不接收登录材料，不签发凭据或会话，准入结果不代表认证成功。
use super::{Error, Result};
use nowui_ir::{Access, Action, ApiPlan, Assembly, AuthenticationIntent, OperationGroup};
use std::time::SystemTime;
use uuid::Uuid;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub environment: Uuid,
    pub application: Uuid,
    pub domain: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct IamSource {
    pub id: Uuid,
    pub module: Uuid,
    pub model: Uuid,
    pub account_field: Uuid,
    pub phone_field: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Roots {
    pub password: Uuid,
    pub send_code: Uuid,
    pub sms: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    LoginWithPassword,
    SendLoginCode,
    LoginWithSms,
}

impl Roots {
    fn intent(&self, operation: Uuid) -> Result<Intent> {
        if operation == self.password {
            Ok(Intent::LoginWithPassword)
        } else if operation == self.send_code {
            Ok(Intent::SendLoginCode)
        } else if operation == self.sms {
            Ok(Intent::LoginWithSms)
        } else {
            Err(Error::Rejected)
        }
    }
}

/// 当前环境中该应用的独立批准。修订和期限由宿主的权威策略提供。
#[derive(Clone, PartialEq, Eq)]
pub struct Approval {
    pub scope: Scope,
    pub project: Uuid,
    pub build_id: [u8; 64],
    /// 该应用适用的来源全集，恰好一项才可启用。
    pub sources: Vec<IamSource>,
    pub roots: Roots,
    pub revision: Uuid,
    pub origin: Uuid,
    /// 独立允许匿名进入的根操作。公开声明不填充此集合。
    pub anonymous: Vec<Uuid>,
    pub expires_at: SystemTime,
}

pub enum Protection {
    NoAmbientCredentials,
    Automatic { csrf_verified: bool },
}

/// 仅由宿主按本次受信入口、实际请求来源和防护判断产生。不可从业务输入反序列化。
pub struct VerifiedRequest {
    pub scope: Scope,
    pub operation: Uuid,
    pub build_id: [u8; 64],
    pub revision: Uuid,
    pub origin: Uuid,
    pub protection: Protection,
    pub expires_at: SystemTime,
}

pub trait Authority {
    type Request;
    fn current(&self, application: Uuid) -> Result<Approval>;
    /// 逐次核实来源与防护，缺少依据或无法判断凭据携带方式时拒绝。
    fn verify(&self, request: Self::Request) -> Result<VerifiedRequest>;
}

pub struct BoundAuthentication<A> {
    authority: A,
    approval: Approval,
}

impl<A: Authority> BoundAuthentication<A> {
    /// scope 来自受信应用入口，不能由计划或请求选择。
    pub fn bind(plan: &mut ApiPlan, scope: Scope, authority: A) -> Result<Self> {
        let approval = authority.current(scope.application)?;
        if approval.scope != scope || approval.expires_at <= SystemTime::now() {
            return Err(Error::Rejected);
        }
        check_plan(plan, &approval)?;
        Ok(Self {
            authority,
            approval,
        })
    }

    /// 只返回本次核实的意图，不产生可反复使用的授权句柄。
    pub fn admit(&self, operation: Uuid, request: A::Request) -> Result<Intent> {
        let bound = &self.approval;
        let intent = bound.roots.intent(operation)?;
        let proof = self.authority.verify(request)?;
        let current = self.authority.current(bound.scope.application)?;
        let now = SystemTime::now();
        if &current != bound
            || current.expires_at <= now
            || !current.anonymous.contains(&operation)
            || proof.operation != operation
            || proof.scope != bound.scope
            || proof.build_id != bound.build_id
            || proof.revision != bound.revision
            || proof.origin != bound.origin
            || proof.expires_at <= now
            || matches!(
                proof.protection,
                Protection::Automatic {
                    csrf_verified: false
                }
            )
        {
            return Err(Error::Rejected);
        }
        Ok(intent)
    }
}

fn check_plan(plan: &mut ApiPlan, approval: &Approval) -> Result<()> {
    plan.verify_build_id().map_err(|_| Error::Rejected)?;
    plan.check_access().map_err(|_| Error::Rejected)?;
    plan.check_recovery().map_err(|_| Error::Rejected)?;
    plan.check_protection().map_err(|_| Error::Rejected)?;
    let assembly = &plan.assembly;
    let [source] = approval.sources.as_slice() else {
        return Err(Error::Rejected);
    };
    let roots = approval.roots;
    let ids = [
        approval.scope.application,
        approval.project,
        source.module,
        source.model,
        source.account_field,
        source.phone_field,
        roots.password,
        roots.send_code,
        roots.sms,
    ];
    if ids
        .iter()
        .enumerate()
        .any(|(i, id)| id.is_nil() || ids[..i].contains(id))
        || [
            source.id,
            approval.scope.environment,
            approval.scope.domain,
            approval.revision,
            approval.origin,
        ]
        .iter()
        .any(Uuid::is_nil)
        || approval.anonymous.len() > 3
        || approval
            .anonymous
            .iter()
            .enumerate()
            .any(|(i, op)| roots.intent(*op).is_err() || approval.anonymous[..i].contains(op))
        || plan.build_id.as_bytes() != approval.build_id
        || assembly.invalid_group_span().is_some()
        || assembly.application.id != approval.scope.application.to_string()
        || assembly.project.id != approval.project.to_string()
    {
        return Err(Error::Rejected);
    }

    let module_id = source.module.to_string();
    let group = selected_group(assembly, &module_id)?;
    let model_id = source.model.to_string();
    let mut models = plan
        .models
        .iter()
        .filter(|m| m.module_id == module_id && m.id == model_id);
    let model = models.next().ok_or(Error::Rejected)?;
    if plan.operations.len() != 3 || models.next().is_some() {
        return Err(Error::Rejected);
    }
    for (member, op) in group.members.iter().zip(&plan.operations) {
        if op.module_id != module_id
            || member.id != op.id
            || member.name != op.name
            || member.declaration != op.span
        {
            return Err(Error::Rejected);
        }
    }
    for id in [roots.password, roots.send_code, roots.sms] {
        let operation = id.to_string();
        let op = plan
            .operations
            .iter()
            .find(|op| op.id == operation)
            .ok_or(Error::Rejected)?;
        let Action::Authentication(auth) = &op.action else {
            return Err(Error::Rejected);
        };
        let Access::Public = auth.access;
        let (input, expected) = match (roots.intent(id)?, &auth.intent) {
            (
                Intent::LoginWithPassword,
                AuthenticationIntent::LoginWithPassword { user_account, .. },
            ) => (user_account, source.account_field),
            (Intent::SendLoginCode, AuthenticationIntent::SendLoginCode { phone, .. }) => {
                (phone, source.phone_field)
            }
            (Intent::LoginWithSms, AuthenticationIntent::LoginWithSms { .. }) => continue,
            _ => return Err(Error::Rejected),
        };
        if input.field_id != expected.to_string()
            || input.field.model != model.name
            || !model
                .fields
                .iter()
                .any(|f| f.id == input.field_id && f.name == input.field.field)
        {
            return Err(Error::Rejected);
        }
    }
    Ok(())
}

fn valid_path(path: &str) -> bool {
    !path.contains(['\\', ':', '?', '#', '%'])
        && !path.contains(char::is_whitespace)
        && !path.contains(char::is_control)
        && path.split('/').all(|s| !matches!(s, "" | "." | ".."))
}

fn selected_group<'a>(assembly: &'a Assembly, module_id: &str) -> Result<&'a OperationGroup> {
    // 首批只准应用直接选用同一提供模块的一组认证根。
    let mut selected = assembly.groups.iter().filter(|g| g.selected_at.is_some());
    let group = selected.next().ok_or(Error::Rejected)?;
    let mut modules = assembly.modules.iter().filter(|m| m.id == module_id);
    let module = modules.next().ok_or(Error::Rejected)?;
    let root = module
        .manifest
        .strip_suffix("/package.json")
        .ok_or(Error::Rejected)?;
    let local = group
        .span
        .file
        .strip_prefix(root)
        .and_then(|s| s.strip_prefix('/'));
    if !local.is_some_and(valid_path)
        || selected.next().is_some()
        || modules.next().is_some()
        || group.module_id != module_id
        || group.members.len() != 3
        || !assembly.imports.iter().any(|site| {
            site.consumer_id == assembly.project.id
                && site.provider_id == module_id
                && !site.reexport
                && site.span.file == assembly.application.span.file
                && site.target == group.span.file
                && site.span.start < site.span.end
                && site.span.end <= assembly.application.span.start
                && site
                    .specifier
                    .strip_prefix(&module.name)
                    .and_then(|s| s.strip_prefix('/'))
                    .is_some_and(valid_path)
        })
    {
        return Err(Error::Rejected);
    }
    Ok(group)
}
