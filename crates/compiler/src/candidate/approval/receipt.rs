//! 只读核对能力跟随原命令，不产生第二个业务操作。以下记录只在受信宿主内传递。
use super::Approval;
use crate::candidate::{check_scope_groups, project_members, selections};
use crate::{Failure, read_plan};
use nowui_ir::{Action, ApiPlan, FieldKind, Operation};
use std::time::SystemTime;

#[derive(Clone, PartialEq, Eq)]
pub struct ReceiptCheck {
    pub provider_application_id: String,
    pub operation_id: String,
}

/// 由核对权限来源返回。不得用原命令的投影批准代替。
#[derive(Clone, PartialEq)]
pub struct ReceiptApproval {
    pub check: ReceiptCheck,
    pub approval: Approval,
}

/// 由受信历史来源按根提供。只有独立核准有序父键的保存和核对能力，
/// 且已核实当前库与该版本安装原件一致时，才可返回 Create。
#[derive(Clone, PartialEq, Eq)]
pub enum ReceiptCapability {
    Update,
    Create {
        installation_id: String,
        parent_key_id: String,
    },
}

/// 由服务方对本次根、实际目标库、连续历史及规范化规则独立核准。
#[derive(Clone, PartialEq, Eq)]
pub struct ReceiptHistory {
    pub check: ReceiptCheck,
    pub authentication_domain: String,
    pub environment: String,
    pub build_id: String,
    pub target_digest: String,
    /// 服务端 History.epoch 的 UUID 原始字节。
    pub epoch: [u8; 16],
    /// 与原合同的服务端规范化版本一致。首版仅支持 1。
    pub normalization: i16,
    pub capability: ReceiptCapability,
}

type Evidence = (ReceiptApproval, ReceiptHistory);

fn valid_digest(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn verify(
    check: &ReceiptCheck,
    expected: &Approval,
    evidence: &Evidence,
) -> Result<(), &'static str> {
    let (grant, history) = evidence;
    let approval = &grant.approval;
    if &grant.check != check
        || approval == expected
        || approval.provider_application_id != expected.provider_application_id
        || approval.authentication_domain != expected.authentication_domain
        || approval.environment != expected.environment
        || approval.consumer_project_id != expected.consumer_project_id
        || approval.target != expected.target
        || approval.build_id != expected.build_id
        || approval.scope_sha256 != expected.scope_sha256
        || !approval.valid_at(SystemTime::now())
    {
        return Err("回执核对需要同一范围内独立有效的只读批准");
    }
    if &history.check != check
        || history.authentication_domain != expected.authentication_domain
        || history.environment != expected.environment
        || history.build_id != expected.build_id
        || history.normalization != 1
        || history.epoch == [0; 16]
        || !valid_digest(&history.target_digest)
    {
        return Err("无法证明该命令在当前构建和目标库中具备连续的回执历史");
    }
    Ok(())
}

fn verify_capability(
    plan: &ApiPlan,
    op: &Operation,
    capability: &ReceiptCapability,
) -> Result<(), &'static str> {
    if plan.has_access_exceptions() || !op.service_calls.is_empty() {
        return Err("回执交付仅支持无访问例外的直接根命令");
    }
    match (&op.action, capability) {
        (
            Action::Create(create),
            ReceiptCapability::Create {
                installation_id,
                parent_key_id,
            },
        ) => {
            let parent = crate::command::write_model(plan, op, &create.parent.model)
                .map_err(|_| "缺少创建的原父模型")?;
            // read_plan 已确认返回列就是本次父模型的非空主键。
            let key = crate::field(parent, &create.parent.key, &create.parent.span)
                .map_err(|_| "缺少创建的原父键")?;
            if !valid_digest(installation_id) || parent_key_id != &key.id {
                return Err("创建回执缺少同版存储或原父键的核对依据");
            }
        }
        (Action::Command(command), ReceiptCapability::Update) => {
            if command.result.is_some() || command.precondition.is_some() {
                return Err("回执更新仅支持无附加条件和无输出的直接更新");
            }
            let model = plan
                .models
                .iter()
                .find(|m| m.module_id == op.module_id && m.name == command.model)
                .ok_or("回执更新必须使用根操作所属模块的模型")?;
            for item in &command.set {
                let field = crate::field(model, &item.field, &item.span)
                    .map_err(|_| "找不到回执更新的原列")?;
                if field.kind == FieldKind::Currency
                    || field.decimal.as_ref().is_some_and(|d| d.currency.is_some())
                {
                    return Err("回执更新暂不支持币种或带币种的金额");
                }
            }
        }
        _ => return Err("回执恢复能力与原命令种类不符"),
    }
    Ok(())
}

/// 仅供受信宿主生成候选。receipt 须逐根重取独立只读批准及已验证的服务历史。
/// 创建还须确认当前构建能保存、按原序核对并独立核权交付每个父键。
/// 缺失、撤销、历史中断或无法证明时返回 None。安装及调用仍须重新核准。
pub fn project_with_receipts(
    plan_bytes: &[u8],
    scope_bytes: &[u8],
    expected: &Approval,
    mut current: impl FnMut() -> Option<Approval>,
    mut receipt: impl FnMut(&ReceiptCheck) -> Option<(ReceiptApproval, ReceiptHistory)>,
) -> Result<Vec<u8>, Failure> {
    expected.check(current(), SystemTime::now())?;
    let scope = expected.scope(scope_bytes)?;
    let plan = read_plan(plan_bytes)?;
    let selected = selections(&plan, &scope)?;
    check_scope_groups(&plan, &scope, &selected, true)
        .map_err(|d| Failure::invalid_plan(&plan, *d))?;
    let mut records = Vec::new();
    let candidate = project_members(&plan, &scope, selected, |op| {
        let check = ReceiptCheck {
            provider_application_id: plan.assembly.application.id.clone(),
            operation_id: op.id.clone(),
        };
        let evidence = receipt(&check).ok_or("缺少回执核对批准或服务端恢复依据")?;
        verify(&check, expected, &evidence)?;
        verify_capability(&plan, op, &evidence.1.capability)?;
        records.push((check, evidence));
        Ok(())
    })?;
    if records.is_empty() {
        return Err(Failure::configuration("所选范围没有声明回执的命令"));
    }
    let bytes = serde_json::to_vec(&candidate).map_err(|_| Failure::tool("无法编码候选"))?;
    for (check, evidence) in &records {
        if receipt(check).as_ref() != Some(evidence) {
            return Err(Failure::configuration("回执核对批准或服务端恢复依据已变化"));
        }
    }
    expected.check(current(), SystemTime::now())?;
    let now = SystemTime::now();
    if records
        .iter()
        .any(|(_, (grant, _))| !grant.approval.valid_at(now))
    {
        return Err(Failure::configuration("回执核对批准已失效"));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn check_grant_and_history_must_both_match_the_original_root() {
        let mut original = super::super::tests::approval();
        original.expires_at = SystemTime::now() + Duration::from_secs(600);
        let check = ReceiptCheck {
            provider_application_id: original.provider_application_id.clone(),
            operation_id: "root".into(),
        };
        let grant = ReceiptApproval {
            check: check.clone(),
            approval: original.clone(),
        };
        let history = ReceiptHistory {
            check: check.clone(),
            authentication_domain: original.authentication_domain.clone(),
            environment: original.environment.clone(),
            build_id: original.build_id.clone(),
            target_digest: "ab".repeat(32),
            epoch: [1; 16],
            normalization: 1,
            capability: ReceiptCapability::Update,
        };
        let mut evidence = (grant, history);
        assert!(verify(&check, &original, &evidence).is_err());
        evidence.0.approval.revision = "read-only".into();
        assert!(verify(&check, &original, &evidence).is_ok());
        let mut other = evidence.clone();
        other.0.approval.scope_sha256[0] ^= 1;
        assert!(verify(&check, &original, &other).is_err());
        evidence.1.check.operation_id = "other".into();
        assert!(verify(&check, &original, &evidence).is_err());
    }
}
