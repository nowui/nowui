//! 构建侧核对两次实际交付范围。保留原计划中的输入和投影来源，不交给客户端。
use super::{Change, Index, changes, index};
use crate::candidate::{self, Candidate, Scope, Target};
use nowui_ir::ApiPlan;
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    previous_build_id: String,
    build_id: String,
    previous_candidate_id: String,
    candidate_id: String,
    previous_scope: ScopeImpact,
    scope: ScopeImpact,
    changes: Vec<Change>,
}

/// 仅说明哪一侧的批准范围受影响。安装、导入和实际调用需另有证据。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScopeImpact {
    provider_application_id: String,
    consumer_project_id: String,
    target: Target,
    affected_operation_ids: Vec<String>,
}

fn impact(candidate: &Candidate, affected: &HashSet<&str>) -> ScopeImpact {
    // 从各自已核准的候选取交集。撤销只影响上版，新增只影响本版。
    let affected_operation_ids = candidate
        .operations
        .iter()
        .filter(|op| affected.contains(op.operation_id))
        .map(|op| op.operation_id.to_owned())
        .collect();
    ScopeImpact {
        provider_application_id: candidate.provider_application_id.to_owned(),
        consumer_project_id: candidate.consumer_project_id.to_owned(),
        target: *candidate.target,
        affected_operation_ids,
    }
}

fn approved(plan: &ApiPlan, candidate: &Candidate) -> Result<Index, String> {
    let mut declarations = index(plan);
    let mut selected = Index::new();
    for op in &candidate.operations {
        let key = ("operation", op.operation_id.to_owned());
        let mut entry = declarations.remove(&key).ok_or("候选操作缺少声明")?;
        // 位置移动和内部操作集合更名不改变公开合同。来源身份、用途和排序仍须复核。
        let kind = entry.properties.get("kind").and_then(|k| k.as_str());
        let command = kind == Some("command");
        let delete = kind == Some("delete");
        let variant = kind == Some("variantCommand");
        let grouped = kind == Some("groupedQuery");
        let totals = kind == Some("aggregateQuery");
        entry.properties.retain(|aspect, _| match *aspect {
            "provider" | "serviceCalls" | "model" | "bound" | "output" | "order" | "filter"
            | "exists" | "defaultPageSize" | "maxPageSize" | "resultNullable" | "error" => true,
            "aggregate" => grouped || totals,
            "limit" | "result" | "resultMaxItems" => totals,
            "childModel" | "join" | "previewKey" | "previewOutput" | "previewOrder"
            | "previewLimit" | "itemsName" | "hasMoreName" => grouped,
            "guard" => command || delete,
            "source" | "tag" | "branches" => variant,
            "write" | "inputConstraints" | "currencyChecks" | "recovery" | "modelProvider" => {
                command
            }
            _ => false,
        });
        // 候选保留当前 if / else 顺序，跨构建只按声明键比较。
        let mut contract = json!(op);
        if let Some(branches) = contract
            .pointer_mut("/input/branches")
            .and_then(|b| b.as_array_mut())
        {
            branches.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        }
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
            ("contract", contract),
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
) -> Result<Delivery, crate::Failure> {
    let old = candidate::project_offline(previous, previous_scope)?;
    let new = candidate::project_offline(next, next_scope)?;
    let changes = changes(
        &approved(previous, &old).map_err(crate::Failure::configuration)?,
        &approved(next, &new).map_err(crate::Failure::configuration)?,
    );
    let affected = changes
        .iter()
        .flat_map(|change| change.operation_ids.iter().map(String::as_str))
        .collect();
    Ok(Delivery {
        previous_build_id: previous.build_id.clone(),
        build_id: next.build_id.clone(),
        previous_scope: impact(&old, &affected),
        scope: impact(&new, &affected),
        previous_candidate_id: old.candidate_id,
        candidate_id: new.candidate_id,
        changes,
    })
}
