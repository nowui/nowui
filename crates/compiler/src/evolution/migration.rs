//! 只比较两版已选模型的声明。缺失可能源自停用模块，不产生删除指令。
use super::{
    Change, Index,
    evidence::{Basis, Evidence},
};
use nowui_ir::{Action, ApiPlan, MAX_SAFE_INTEGER};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Migration<'a> {
    status: &'static str,
    scope: &'static str,
    previous_structure_digest: String,
    target_structure_digest: String,
    structure_changed: bool,
    basis: Basis<'a>,
    blockers: Vec<&'static str>,
    proposals: Vec<Proposal>,
    executor_checks: Vec<&'static str>,
    unsupported: [&'static str; 1],
}

impl Migration<'_> {
    /// 空切片表示本次比较未发现阻断项，执行仍须独立授权和复核。
    pub fn blockers(&self) -> &[&'static str] {
        &self.blockers
    }

    pub fn previous_structure_digest(&self) -> &str {
        &self.previous_structure_digest
    }

    pub fn target_structure_digest(&self) -> &str {
        &self.target_structure_digest
    }

    /// 使用同份报告的 `changes.get(proposal.change_index)` 取得变更来源。
    pub fn proposals(&self) -> &[Proposal] {
        &self.proposals
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    /// 下标指向同一报告的 changes，复用永久身份、前后值、位置和受影响的操作。
    pub change_index: usize,
    pub kind: &'static str,
    pub before: Option<Location>,
    pub after: Option<Location>,
    conflicting_id: Option<String>,
    pub requires_rule: bool,
    /// 固定小数位改变时，即使原数值全部可表示，也须更换传输编码。
    #[serde(skip_serializing_if = "Option::is_none")]
    encoding_changed: Option<bool>,
    prerequisite: &'static str,
}

#[derive(Clone, Eq, PartialEq, Ord, PartialOrd, Serialize)]
pub struct Location {
    pub table: String,
    pub column: Option<String>,
}

struct Structure<'a> {
    digest: String,
    by_id: BTreeMap<&'a str, Location>,
    by_location: BTreeMap<Location, &'a str>,
}

impl<'a> Structure<'a> {
    fn location(&self, entity: &str, id: &str) -> Option<&Location> {
        self.by_id.get(id).filter(|location| match entity {
            "model" => location.column.is_none(),
            "field" => location.column.is_some(),
            _ => false,
        })
    }

    fn read(plan: &'a ApiPlan, index: &Index) -> Result<Self, String> {
        let mut by_id = BTreeMap::new();
        let mut by_location = BTreeMap::new();
        for model in &plan.models {
            let table = (&model.id, None);
            let columns = model.fields.iter().map(|f| (&f.id, Some(f.column.clone())));
            for (id, column) in std::iter::once(table).chain(columns) {
                let location = Location {
                    table: model.table.clone(),
                    column,
                };
                if by_id.insert(id.as_str(), location.clone()).is_some()
                    || by_location.insert(location, id.as_str()).is_some()
                {
                    return Err("模型或字段的永久身份、物理位置重复，不能比较结构".into());
                }
            }
        }

        // 与 diff 使用相同的身份、所属模型和外键目标。排除路径、逻辑名称和代码顺序。
        let mut objects = BTreeMap::new();
        for ((entity, id), item) in index {
            if !matches!(*entity, "field" | "model") {
                continue;
            }
            let mut definition = item.properties.clone();
            definition.remove("file");
            definition.remove("name");
            if definition.get("kind").and_then(Value::as_str) == Some("integer")
                && definition.get("min").is_some_and(Value::is_null)
            {
                definition.insert("min", Value::from(-MAX_SAFE_INTEGER));
            }
            objects.insert(id, definition);
        }
        Ok(Self {
            digest: crate::digest(&objects)?,
            by_id,
            by_location,
        })
    }
}

// 工程和参数锁的身份在应用、操作属性内，未单列在差异索引中。
pub(super) fn identities<'a>(
    plan: &'a ApiPlan,
    index: &'a Index,
) -> impl Iterator<Item = (&'a str, &'static str)> {
    let locks = plan.operations.iter().filter_map(|op| {
        let id = match &op.action {
            Action::Delete(delete) => &delete.lock.as_ref()?.id,
            Action::CollectionSave(save) => &save.lock.id,
            _ => return None,
        };
        Some((id.as_str(), "lock"))
    });
    index
        .keys()
        .map(|(kind, id)| (id.as_str(), *kind))
        .chain([(plan.assembly.project.id.as_str(), "project")])
        .chain(locks)
}

fn time_kind(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("dateOnly" | "timeOnly" | "localDateTime" | "instant" | "createdAt" | "updatedAt")
    )
}

/// 两个方向都要容纳原值。总位数增加也可能挤掉整数位。
fn decimal_capacity(spec: &Value) -> Option<(u64, u64)> {
    let precision = spec["precision"].as_u64()?;
    let scale = spec["scale"].as_u64()?;
    Some((precision.checked_sub(scale)?, scale))
}

fn classify(change: &Change) -> Option<(&'static str, bool, &'static str)> {
    if !matches!(change.entity, "model" | "field") {
        return None;
    }
    let (before, after) = (&change.before, &change.after);
    let tightened = match change.aspect {
        "min" => {
            let old = before.as_i64().unwrap_or(-MAX_SAFE_INTEGER);
            let new = after.as_i64().unwrap_or(-MAX_SAFE_INTEGER);
            if old == new {
                return None;
            }
            new > old
        }
        "max" => {
            after.as_i64().unwrap_or(MAX_SAFE_INTEGER) < before.as_i64().unwrap_or(MAX_SAFE_INTEGER)
        }
        // 转换字段类型时，长度属性也可能出现或消失。由类型转换单独阻断。
        "maxLength" if before.is_null() || after.is_null() => return None,
        "maxLength" => after.as_u64() < before.as_u64(),
        "nullable" => after == false,
        _ => false,
    };
    Some(match change.aspect {
        "file" | "name" => return None,
        "sensitive" => (
            "conversionRequired",
            true,
            "保护要求改变须独立核实历史数据、存储和全部读写者，禁止按普通文本迁移或降级。",
        ),
        "presence" if after["sensitive"] == true => (
            "newInTarget",
            true,
            "新增受保护字段须先核实存储与用途授权，禁止使用普通文本存储。",
        ),
        "presence" if after.is_null() => (
            "notInTarget",
            true,
            "核实停用、移动、拆分及历史消费者，单独审批旧数据的保留与清退。",
        ),
        "presence" if matches!(after["kind"].as_str(), Some("createdAt" | "updatedAt")) => (
            "newInTarget",
            true,
            "核实系统时间的生成规则。旧表须先确认逐行历史来源和回填规则，不得把迁移时刻当成历史创建或更新时间。",
        ),
        "presence"
            if change.entity == "model"
                && (after.get("unique").is_some() || after.get("partialUnique").is_some()) =>
        {
            (
                "newInTarget",
                true,
                "核实历史归属、重复组合和旧写入者。新写入保护和存量合规须在目标库分别验证。",
            )
        }
        "presence"
            if change.entity == "field"
                && after["nullable"] == false
                && after["default"].is_null() =>
        {
            (
                "newInTarget",
                true,
                "先确认是否已有数据。新增必填列须逐项核实取值来源并给出回填规则。",
            )
        }
        "presence" => (
            "newInTarget",
            false,
            "确认历史未占用此身份和位置，核实已有数据应如何解释。",
        ),
        "table" | "column" => (
            "rename",
            false,
            "确认同一永久身份的物理映射，核对旧版本读写、全部依赖和名称占用。",
        ),
        "unique" => (
            "uniqueChanged",
            true,
            "按前后字段身份和键序核实重复组合、旧写入者及额外误拒。在目标库验证唯一保护和存量合规，撤除保护须另行授权。",
        ),
        "partialUnique" => (
            "partialUniqueChanged",
            true,
            "按本模型键序和条件字段身份核对参与行、历史重复及旧写入者。分别验证条件覆盖、写入保护与存量合规，禁止推为全表唯一。",
        ),
        "indexes" => (
            "indexesChanged",
            false,
            "核对普通索引的键序、有效状态和访问成本。不得用于证明唯一性，旧索引清退须另行授权。",
        ),
        "default" => (
            "defaultChanged",
            false,
            "核对所有创建入口的缺省语义，禁止用新默认值改写存量。",
        ),
        "decimal" => {
            // 新增或移除小数类型时，由 kind 的转换提议阻断。
            let (old_whole, old_scale) = decimal_capacity(before)?;
            let (whole, scale) = decimal_capacity(after)?;
            if whole < old_whole || scale < old_scale {
                (
                    "constraintTightened",
                    true,
                    "逐项核对存量是否有限、整数位是否足够、小数位能否无损表示。禁止依赖写入时舍入。须明确在途任务、旧写入者及消费者的处置规则。",
                )
            } else {
                (
                    "constraintRelaxed",
                    false,
                    "核实旧读者可接受扩大的数值范围和固定小数位编码，核对历史合同及回退条件。",
                )
            }
        }
        "currencyFieldId" => (
            "currencyBindingChanged",
            true,
            "按原字段身份核实存量金额、币种和共用该币种的其他金额。明确在途任务、旧写入者和消费者处置规则，禁止给旧金额直接改币种。",
        ),
        "enumValues" => {
            // 字段类型变化由 kind 的转换提议处理。换键也包含一次删除。
            let (old, new) = (before.as_array()?, after.as_array()?);
            let allowed: BTreeSet<_> = new.iter().filter_map(Value::as_str).collect();
            if old
                .iter()
                .filter_map(Value::as_str)
                .any(|key| !allowed.contains(key))
            {
                (
                    "enumValuesRemoved",
                    true,
                    "按原字段身份核实被移除的键。检查存量、在途任务、旧写入者和所有消费者，明确处置规则后再切换。",
                )
            } else {
                (
                    "enumValuesAdded",
                    false,
                    "核对目标库允许的键及所有旧任务和消费者能否接收新增键，单独验证回退条件。",
                )
            }
        }
        "min" | "max" | "maxLength" | "nullable" if tightened => (
            "constraintTightened",
            true,
            "授权预检越界值与空值，核对仍在写入的入口。存在冲突时须先明确处置规则。",
        ),
        "min" | "max" | "maxLength" | "nullable" => (
            "constraintRelaxed",
            false,
            "核对旧读者是否能接纳扩大的值域，并单独验证回退条件。",
        ),
        "model" | "provider" => (
            "ownershipChanged",
            true,
            "先明确原归属、新归属及每项数据的迁移映射。",
        ),
        "kind" if time_kind(before) || time_kind(after) => (
            "conversionRequired",
            true,
            "核对日期、钟点、本地日期时间和瞬时的取值范围、精度与转换规则。不得推断时区、补入当天日期或截断微秒。",
        ),
        _ => (
            "conversionRequired",
            true,
            "类型或关联变化须明确转换和冲突规则，并检查关联约束与索引。",
        ),
    })
}

pub(super) fn plan<'a>(
    previous: &ApiPlan,
    next: &ApiPlan,
    old: &Index,
    new: &Index,
    changes: &[Change],
    evidence: &'a Evidence,
) -> Result<Migration<'a>, String> {
    let source = Structure::read(previous, old)?;
    let target = Structure::read(next, new)?;
    let mut blockers = Vec::new();
    if previous.requires_protection() || next.requires_protection() {
        blockers.push("protectedStorageUnsupported");
    }
    if super::assembly::access_changed(previous, next) {
        blockers.push("accessChanged");
    }
    let basis = evidence.check(previous, &source.digest, &mut blockers);
    if previous.assembly.project.id != next.assembly.project.id
        || previous.assembly.application.id != next.assembly.application.id
    {
        blockers.push("applicationScopeChanged");
    }
    let previous_kinds: BTreeMap<_, _> = identities(previous, old).collect();
    if identities(next, new)
        .any(|(id, kind)| previous_kinds.get(id).is_some_and(|old| *old != kind))
    {
        blockers.push("identityKindChanged");
    }

    let mut proposals = Vec::new();
    for (change_index, change) in changes.iter().enumerate() {
        let Some((mut kind, mut requires_rule, mut prerequisite)) = classify(change) else {
            continue;
        };
        let id = change.id.as_str();
        let before = source.location(change.entity, id);
        let after = target.location(change.entity, id);
        let conflict = after
            .and_then(|loc| source.by_location.get(loc))
            .or_else(|| before.and_then(|loc| target.by_location.get(loc)))
            .filter(|other| **other != id);
        if conflict.is_some() && matches!(change.aspect, "presence" | "table" | "column") {
            kind = "sameNameReplacement";
            requires_rule = true;
            prerequisite = "同名位置对应不同永久身份，须隔离并核实双方来源，禁止直接复用。";
        }
        proposals.push(Proposal {
            change_index,
            kind,
            before: before.cloned(),
            after: after.cloned(),
            conflicting_id: conflict.map(|id| id.to_string()),
            requires_rule,
            encoding_changed: (change.aspect == "decimal")
                .then(|| change.before["scale"] != change.after["scale"]),
            prerequisite,
        });
    }
    if proposals.iter().any(|p| p.requires_rule) {
        blockers.push("manualResolutionRequired");
    }
    let structure_changed = source.digest != target.digest;
    let mut executor_checks = vec![
        "独立授权后加锁，重新核对库、模式、唯一写节点、发布账本、迁移原件摘要与实际目录。",
        "核对模块依赖、旧版读写者、在途任务和恢复点，分别验证前进与回退路径。",
    ];
    if structure_changed {
        executor_checks.extend([
            "确认原项转换规则后先扩展，按键与版本分批回填，核实并发冲突及实际提交结果。",
            "核对约束、索引、触发器和存量覆盖。中断后核实事务回滚或非事务进度。",
            "验证新旧版本读写和恢复演练后再评估切换，旧结构清退须另行授权。",
        ]);
    }
    Ok(Migration {
        status: if blockers.is_empty() {
            "reviewRequired"
        } else {
            "blocked"
        },
        scope: "selectedModels",
        previous_structure_digest: source.digest,
        target_structure_digest: target.digest,
        structure_changed,
        basis,
        blockers,
        proposals,
        executor_checks,
        unsupported: ["decimalDataPreflight"],
    })
}

#[test]
fn physical_location_must_match_both_identity_and_entity() {
    let table = Location {
        table: "t".into(),
        column: None,
    };
    let column = Location {
        table: "t".into(),
        column: Some("c".into()),
    };
    let structure = Structure {
        digest: String::new(),
        by_id: BTreeMap::from([("a", table.clone()), ("b", column.clone())]),
        by_location: BTreeMap::from([(table.clone(), "a"), (column.clone(), "b")]),
    };
    assert!(structure.location("model", "a") == Some(&table));
    assert!(structure.location("field", "b") == Some(&column));
    assert!(structure.location("field", "a").is_none());
    assert!(structure.location("model", "b").is_none());
    assert!(structure.location("model", "other").is_none());
}
