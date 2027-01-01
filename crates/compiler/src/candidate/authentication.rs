//! 认证装配的静态来源只交给受信宿主，不进入普通候选或公开导出。
use super::{Target, check_target, valid_digest};
use crate::{Failure, diagnostic::error, read_plan};
use nowui_ir::{Action, AuthenticationIntent};

pub struct AuthenticationRoot {
    pub operation_id: String,
    pub intent: &'static str,
}

pub struct AuthenticationSource {
    pub provider_application_id: String,
    pub build_id: String,
    pub target: Target,
    pub module_id: String,
    pub model_id: String,
    pub account_field_id: String,
    pub phone_field_id: String,
    /// 保留实际集合顺序。按操作身份与角色核对，不能按下标分派。
    pub roots: [AuthenticationRoot; 3],
}

/// 构建、SDK 声明摘要和目标端均由宿主独立提供。消费工程、批准、会话能力和
/// 安装代次须由宿主另核。旧计划可用于历史比较，不可借用当前装配的依据。
pub fn authentication_source(
    plan_bytes: &[u8],
    expected_build_id: &str,
    expected_sdk_abi: &str,
    target: Target,
) -> Result<AuthenticationSource, Failure> {
    let plan = read_plan(plan_bytes)?;
    if plan.build_id != expected_build_id
        || plan.assembly.sdk_abi != expected_sdk_abi
        || !valid_digest(expected_sdk_abi)
    {
        return Err(Failure::configuration(
            "认证装配与本次构建或 SDK 声明摘要不符",
        ));
    }
    let invalid = |(span, reason)| Failure::invalid_plan(&plan, *error(span, reason));
    let (group, _) = plan.authentication_groups().map_err(invalid)?;
    let mut account = None;
    let mut phone = None;
    let mut roots = Vec::new();
    // 共享校验已确认实际选用的集合、三种能力各一次及两列的同模型归属。
    for op in &plan.operations {
        let Action::Authentication(auth) = &op.action else {
            continue;
        };
        check_target(&plan, op, &target)
            .map_err(|reason| Failure::invalid_plan(&plan, *error(&op.span, reason)))?;
        match &auth.intent {
            AuthenticationIntent::LoginWithPassword { user_account, .. } => {
                account = Some(user_account)
            }
            AuthenticationIntent::SendLoginCode { phone: source, .. } => phone = Some(source),
            AuthenticationIntent::LoginWithSms { .. } => {}
        }
        roots.push(AuthenticationRoot {
            operation_id: op.id.clone(),
            intent: auth.intent.method(),
        });
    }
    let (Some(account), Some(phone), Ok(roots)) = (account, phone, roots.try_into()) else {
        return Err(invalid((&group.span, "认证集合缺少完整的根操作或原列")));
    };
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == group.module_id && m.name == account.field.model)
        .ok_or_else(|| invalid((&account.span, "认证原模型不在选用模块内")))?;
    Ok(AuthenticationSource {
        provider_application_id: plan.assembly.application.id.clone(),
        build_id: plan.build_id.clone(),
        target,
        module_id: group.module_id.clone(),
        model_id: model.id.clone(),
        account_field_id: account.field_id.clone(),
        phone_field_id: phone.field_id.clone(),
        roots,
    })
}
