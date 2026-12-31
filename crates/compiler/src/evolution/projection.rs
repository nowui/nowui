//! 构建侧核对两次实际交付范围。保留原计划中的输入和投影来源，不交给客户端。
use super::{Change, Index, changes, index};
use crate::candidate::{self, Candidate, Scope};
use nowui_ir::ApiPlan;
use serde::Serialize;
use serde_json::json;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    previous_build_id: String,
    build_id: String,
    previous_candidate_id: String,
    candidate_id: String,
    changes: Vec<Change>,
}

fn approved(plan: &ApiPlan, candidate: &Candidate) -> Result<Index, String> {
    let mut declarations = index(plan);
    let mut selected = Index::new();
    for op in &candidate.operations {
        let key = ("operation", op.operation_id.to_owned());
        let mut entry = declarations.remove(&key).ok_or("候选操作缺少声明")?;
        // 位置移动和内部操作集合更名不改变公开合同。来源身份、用途和排序仍须复核。
        let command = entry
            .properties
            .get("kind")
            .is_some_and(|kind| kind == "command");
        entry.properties.retain(|aspect, _| {
            matches!(
                *aspect,
                "provider"
                    | "serviceCalls"
                    | "model"
                    | "bound"
                    | "output"
                    | "order"
                    | "filter"
                    | "exists"
                    | "defaultPageSize"
                    | "maxPageSize"
            ) || command
                && matches!(
                    *aspect,
                    "guard"
                        | "write"
                        | "inputConstraints"
                        | "currencyChecks"
                        | "recovery"
                        | "modelProvider"
                )
        });
        entry.properties.extend([
            (
                "providerApplicationId",
                json!(candidate.provider_application_id),
            ),
            ("consumerProjectId", json!(candidate.consumer_project_id)),
            ("target", json!(candidate.target)),
            ("formatVersion", json!(candidate.format_version)),
            ("maxRequestBytes", json!(candidate.max_request_bytes)),
            ("maxResponseBytes", json!(candidate.max_response_bytes)),
            ("contract", json!(op)),
        ]);
        selected.insert(key, entry);
    }
    Ok(selected)
}

pub fn compare_candidates(
    previous: &ApiPlan,
    previous_scope: &Scope,
    next: &ApiPlan,
    next_scope: &Scope,
) -> Result<Delivery, String> {
    let old = candidate::project(previous, previous_scope)?;
    let new = candidate::project(next, next_scope)?;
    let changes = changes(&approved(previous, &old)?, &approved(next, &new)?);
    Ok(Delivery {
        previous_build_id: previous.build_id.clone(),
        build_id: next.build_id.clone(),
        previous_candidate_id: old.candidate_id,
        candidate_id: new.candidate_id,
        changes,
    })
}
