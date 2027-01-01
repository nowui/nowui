//! 可信宿主为应用选择唯一 IAM 来源，逐次核准匿名进入认证意图。
//! 准入不处理登录材料。口令计算独立进行，两者都不签发会话。
pub mod password;
pub mod session;
use super::{Error, Result};
use nowui_ir::{Access, Action, ApiPlan, AuthenticationIntent};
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
    /// 仅口令方式绑定账号原列。
    pub account_field: Option<Uuid>,
    /// 仅短信方式绑定手机号原列。
    pub phone_field: Option<Uuid>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Roots {
    pub password: Option<Uuid>,
    pub send_code: Option<Uuid>,
    pub sms: Option<Uuid>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Intent {
    LoginWithPassword,
    SendLoginCode,
    LoginWithSms,
}

impl Roots {
    /// 只返回该用途的原操作，未选用时没有占位身份。
    pub fn operation(self, intent: Intent) -> Option<Uuid> {
        match intent {
            Intent::LoginWithPassword => self.password,
            Intent::SendLoginCode => self.send_code,
            Intent::LoginWithSms => self.sms,
        }
    }

    fn selected(self) -> impl Iterator<Item = (Intent, Uuid)> {
        [
            Intent::LoginWithPassword,
            Intent::SendLoginCode,
            Intent::LoginWithSms,
        ]
        .into_iter()
        .filter_map(move |intent| self.operation(intent).map(|id| (intent, id)))
    }

    pub(crate) fn intent(self, operation: Uuid) -> Result<Intent> {
        let mut found = self.selected().filter(|(_, id)| *id == operation);
        let (intent, _) = found.next().ok_or(Error::Rejected)?;
        if found.next().is_some() {
            return Err(Error::Rejected);
        }
        Ok(intent)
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
    pub(crate) authority: A,
    pub(crate) approval: Approval,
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
        let intent = self.approval.roots.intent(operation)?;
        self.validate(intent, &self.authority.verify(request)?)?;
        Ok(intent)
    }

    pub(crate) fn validate(&self, intent: Intent, proof: &VerifiedRequest) -> Result<()> {
        if !self.approval.anonymous.contains(&proof.operation) {
            return Err(Error::Rejected);
        }
        self.validate_source(intent, proof)
    }

    /// 核对已绑定的入口与本次请求防护。登录准入和存量会话用途须分别核准。
    pub(crate) fn validate_source(&self, intent: Intent, proof: &VerifiedRequest) -> Result<()> {
        let bound = &self.approval;
        let current = self.authority.current(bound.scope.application)?;
        let now = SystemTime::now();
        if &current != bound
            || current.expires_at <= now
            || bound.roots.operation(intent) != Some(proof.operation)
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
        Ok(())
    }
}

/// 核对受信批准中的唯一来源、完整方式及匿名范围。实际计划仍须由 BoundAuthentication 绑定。
pub fn selected_source(approval: &Approval) -> Result<&IamSource> {
    let [source] = approval.sources.as_slice() else {
        return Err(Error::Rejected);
    };
    let roots = approval.roots;
    let ids = [
        Some(approval.scope.application),
        Some(approval.project),
        Some(source.module),
        Some(source.model),
        source.account_field,
        source.phone_field,
        roots.password,
        roots.send_code,
        roots.sms,
    ];
    if roots.password.is_none() && roots.sms.is_none()
        || roots.password.is_some() != source.account_field.is_some()
        || roots.send_code.is_some() != roots.sms.is_some()
        || roots.sms.is_some() != source.phone_field.is_some()
        || ids
            .iter()
            .enumerate()
            .any(|(i, id)| id.is_some_and(|v| v.is_nil() || ids[..i].contains(id)))
        || [
            source.id,
            approval.scope.environment,
            approval.scope.domain,
            approval.revision,
            approval.origin,
        ]
        .iter()
        .any(Uuid::is_nil)
        || approval.anonymous.len() > roots.selected().count()
        || approval
            .anonymous
            .iter()
            .enumerate()
            .any(|(i, op)| roots.intent(*op).is_err() || approval.anonymous[..i].contains(op))
    {
        return Err(Error::Rejected);
    }
    Ok(source)
}

fn check_plan(plan: &mut ApiPlan, approval: &Approval) -> Result<()> {
    plan.verify_build_id().map_err(|_| Error::Rejected)?;
    plan.check_access().map_err(|_| Error::Rejected)?;
    plan.check_recovery().map_err(|_| Error::Rejected)?;
    plan.check_protection().map_err(|_| Error::Rejected)?;
    let assembly = &plan.assembly;
    let source = selected_source(approval)?;
    let roots = approval.roots;
    if plan.build_id.as_bytes() != approval.build_id
        || assembly.invalid_group_span().is_some()
        || assembly.application.id != approval.scope.application.to_string()
        || assembly.project.id != approval.project.to_string()
    {
        return Err(Error::Rejected);
    }

    let module_id = source.module.to_string();
    // 共享检查沿实际选用顺序核对各集合。分页根仍须独立授权，不能借用匿名认证资格。
    let (group, _) = plan.authentication_groups().map_err(|_| Error::Rejected)?;
    if group.module_id != module_id || group.members.len() != roots.selected().count() {
        return Err(Error::Rejected);
    }
    let model_id = source.model.to_string();
    let mut models = plan
        .models
        .iter()
        .filter(|m| m.module_id == module_id && m.id == model_id);
    let model = models.next().ok_or(Error::Rejected)?;
    if models.next().is_some()
        || plan.models.iter().any(|other| {
            other.module_id == module_id && other.name == model.name && other.id != model.id
        })
    {
        return Err(Error::Rejected);
    }
    for (intent, id) in roots.selected() {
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
        let (input, expected) = match (intent, &auth.intent) {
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
        // 核准身份与声明名都必须唯一指向同一列。
        let mut fields = model
            .fields
            .iter()
            .filter(|f| f.id == input.field_id || f.name == input.field.field);
        let field = fields.next().ok_or(Error::Rejected)?;
        if input.field_id != expected.ok_or(Error::Rejected)?.to_string()
            || input.field.model != model.name
            || field.id != input.field_id
            || field.name != input.field.field
            || fields.next().is_some()
        {
            return Err(Error::Rejected);
        }
    }
    Ok(())
}
