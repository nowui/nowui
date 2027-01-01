//! 一个受信配置只选择一个关系角色。批准覆盖的是已选择的写入口，
//! 数据库是否对每条写入路径维护范围版本须另行核验。
use nowui_ir::{ApiPlan, ModelWrite, Relation, quote_identifier as quote};
use postgres_protocol::escape::escape_literal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_postgres::Client;

use super::{Error, Result, field, primary_key};

pub(super) const TABLE: &str = "__nowui_collection_version";
const FUNCTION: &str = "__nowui_advance_collection";
pub(super) const LOCK: &str = "__nowui_lock_collection";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Scope {
    #[serde(flatten)]
    pub role: CollectionVersion,
    pub operation_ids: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Evidence {
    #[serde(flatten)]
    scope: Scope,
    pub new_writes_protected: bool,
    pub existing_scopes_validated: bool,
    pub differences: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionVersion {
    module_id: String,
    model_id: String,
    foreign_key_id: String,
    parent_model_id: String,
    parent_key_id: String,
    #[serde(
        default,
        deserialize_with = "provided_save",
        skip_serializing_if = "Option::is_none"
    )]
    save: Option<SaveApproval>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveApproval {
    operation_id: String,
    lock_id: String,
    member_field_id: String,
}

fn provided_save<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<SaveApproval>, D::Error> {
    SaveApproval::deserialize(d).map(Some)
}

impl CollectionVersion {
    pub(super) fn relation<'a>(&self, plan: &'a ApiPlan) -> Result<Relation<'a>> {
        plan.relation(
            &self.module_id,
            &self.model_id,
            &self.foreign_key_id,
            &self.parent_model_id,
            &self.parent_key_id,
        )
        .ok_or(Error::Plan)
    }

    // 先由 delete_lock 核准每个根操作及 Service。这里独立核对全部写点的实际角色。
    pub(super) fn validate(self, plan: &ApiPlan) -> Result<Scope> {
        let relation = self.relation(plan)?;
        // 当前仅为这对表授予执行权限，父模型只允许读取与加锁。
        if self.model_id == self.parent_model_id
            || plan.models.len() != 2
            || plan
                .model_writes(&self.module_id, &self.parent_model_id)
                .ok_or(Error::Plan)?
                .next()
                .is_some()
            || plan
                .models
                .iter()
                .any(|m| m.table == TABLE || m.table == "__nowui_build")
            || [&self.model_id, &self.foreign_key_id]
                .iter()
                .any(|s| !nowui_ir::uuid_v4(s))
        {
            return Err(Error::Plan);
        }
        let writers = plan
            .model_writes(&self.module_id, &self.model_id)
            .ok_or(Error::Plan)?;
        let mut operations = Vec::new();
        let mut save = self.save.as_ref();
        for (op, site) in writers {
            match site {
                ModelWrite::Delete(delete) => {
                    let lock = delete.lock.as_deref().ok_or(Error::Plan)?;
                    if !relation.matches_lock(lock) {
                        return Err(Error::Plan);
                    }
                }
                ModelWrite::CollectionDelete(s) | ModelWrite::CollectionInsert(s) => {
                    // 同一根的删除与新增已通过关系和映射核对，只消费一次独立批准。
                    if operations.last() == Some(&op.id) {
                        continue;
                    }
                    let approved = save.take().ok_or(Error::Plan)?;
                    if approved.operation_id != op.id
                        || approved.lock_id != s.lock.id
                        || approved.member_field_id
                            != field(relation.child, &s.member.field.field)?.id
                    {
                        return Err(Error::Plan);
                    }
                }
                _ => return Err(Error::Plan),
            }
            operations.push(op.id.clone());
        }
        if operations.is_empty() || save.is_some() {
            return Err(Error::Plan);
        }
        Ok(Scope {
            role: self,
            operation_ids: operations,
        })
    }
}

impl Scope {
    fn insert_columns<'a>(&self, r: Relation<'a>) -> Result<Vec<&'a str>> {
        let Some(save) = &self.role.save else {
            return Ok(Vec::new());
        };
        let member = r
            .child
            .fields
            .iter()
            .find(|f| f.id == save.member_field_id)
            .ok_or(Error::Plan)?;
        Ok(vec![
            &primary_key(r.child)?.column,
            &r.foreign.column,
            &member.column,
        ])
    }

    pub(super) async fn catalog(
        &self,
        client: &Client,
        plan: &ApiPlan,
        writer: &str,
    ) -> Result<Value> {
        let r = self.role.relation(plan)?;
        let row = client
            .query_one(
                include_str!("collection_catalog.sql"),
                &[
                    &writer,
                    &r.child.table,
                    &r.parent.table,
                    &FUNCTION,
                    &r.key.column,
                    &self.insert_columns(r)?,
                    &LOCK,
                ],
            )
            .await?;
        let mut facts: Value = row.try_get(0)?;
        facts["scope"] = json!(self);
        Ok(facts)
    }

    // 首次准入、切换及中断后的恢复需核实全部父项。有效的连续复核只核目录，
    // 期间每条变更由同事务触发器检查实际受影响的版本行。
    pub(super) async fn complete(&self, client: &Client, plan: &ApiPlan) -> Result<bool> {
        let r = self.role.relation(plan)?;
        let sql = format!(
            "SELECT NOT EXISTS (
                SELECT FROM {} p FULL JOIN {} v ON p.{} = v.parent_id
                WHERE (p.{} IS NOT NULL) IS DISTINCT FROM v.active)",
            quote(&r.parent.table),
            TABLE,
            quote(&r.key.column),
            quote(&r.key.column)
        );
        Ok(client.query_one(&sql, &[]).await?.try_get(0)?)
    }

    pub(super) fn evidence(
        &self,
        expected: &Value,
        actual: &Value,
        models_valid: bool,
    ) -> Evidence {
        let mut differences = Vec::new();
        let before = &expected["maintenance"];
        let after = &actual["maintenance"];
        if !models_valid {
            differences.push("关系两端的模型保护不完整".into());
        }
        if before["scope"] != json!(self) || after["scope"] != before["scope"] {
            differences.push("批准的关系或写入口与部署不一致".into());
        }
        if after["permissions"] != true {
            differences.push("所有者或执行权限不符合要求".into());
        }
        if after["function"]["trusted"] != true || after["function"] != before["function"] {
            differences.push("集合版本函数缺失或修订改变，须可靠重建".into());
        }
        if self.role.save.is_some()
            && (after["versionLock"]["trusted"] != true
                || after["versionLock"] != before["versionLock"])
        {
            differences.push("集合版本锁函数或其授权已改变".into());
        }
        if after["enabled"] != true || after["triggers"] != before["triggers"] {
            differences.push("集合版本触发器缺失或修订改变，须可靠重建".into());
        }
        if !internal_table(actual)
            || !internal_table(&actual["deployment"])
            || !after["internal"].is_array()
            || after["internal"] != before["internal"]
            || expected != actual && differences.is_empty()
        {
            differences.push("集合版本表或部署记录改变".into());
        }
        Evidence {
            scope: self.clone(),
            new_writes_protected: differences.is_empty(),
            existing_scopes_validated: false,
            differences,
        }
    }

    pub(super) fn install(&self, plan: &ApiPlan, schema: &str, writer: &str) -> Result<String> {
        let r = self.role.relation(plan)?;
        let qualified = |name: &str| format!("{}.{}", quote(schema), quote(name));
        let versions = qualified(TABLE);
        let child = qualified(&r.child.table);
        let parent = qualified(&r.parent.table);
        let model_id = escape_literal(&r.child.id);
        let field_id = escape_literal(&r.foreign.id);
        let key = quote(&r.key.column);
        // 函数正文与标识符分别引用，不能把字段名拼进美元引号限定的源码。
        let body = format!(
            include_str!("collection_trigger.sql"),
            child_table = escape_literal(&child),
            parent_table = escape_literal(&parent),
            parent_name = escape_literal(&r.parent.table),
            versions = versions,
            model_id = model_id,
            field_id = field_id,
            key = key,
            foreign = quote(&r.foreign.column),
            stop_at = 2 * super::input::MAX_ITEMS + 1,
        );
        let mut ddl = format!(
            include_str!("collection_install.sql"),
            versions = versions,
            model_id = model_id,
            field_id = field_id,
            key = key,
            child = child,
            parent = parent,
            function = qualified(FUNCTION),
            body = escape_literal(&body),
            writer = quote(writer)
        );
        if self.role.save.is_some() {
            // 仅所有者能改版本。执行者可按批准角色锁定一条有效版本，并取得锁后的值。
            let lock = qualified(LOCK);
            let lock_body = escape_literal(&format!(
                "SELECT version FROM {versions} WHERE model_id = {model_id}
                 AND foreign_key_id = {field_id} AND parent_id = $1 AND active FOR UPDATE"
            ));
            let columns = self
                .insert_columns(r)?
                .into_iter()
                .map(quote)
                .collect::<Vec<_>>()
                .join(", ");
            let writer = quote(writer);
            ddl.push_str(&format!(
                "CREATE FUNCTION {lock}(uuid) RETURNS SETOF bigint LANGUAGE sql
                 VOLATILE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS {lock_body};
                 REVOKE ALL ON FUNCTION {lock}(uuid) FROM PUBLIC;
                 GRANT EXECUTE ON FUNCTION {lock}(uuid) TO {writer};
                 GRANT INSERT ({columns}) ON {child} TO {writer};"
            ));
        }
        Ok(ddl)
    }
}

fn internal_table(table: &Value) -> bool {
    !table["oid"].is_null()
        && table["kind"] == "r"
        && table["persistence"] == "p"
        && table["partition"] == false
        && table["policies"] == false
        && table["triggers"].is_null()
        && table["validated"] == true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (Scope, Value) {
        let scope = Scope {
            role: CollectionVersion {
                module_id: "module".into(),
                model_id: "child".into(),
                foreign_key_id: "source".into(),
                parent_model_id: "parent".into(),
                parent_key_id: "key".into(),
                save: None,
            },
            operation_ids: vec!["direct".into(), "service".into()],
        };
        let mut table = json!({
            "oid": 1, "kind": "r", "persistence": "p", "partition": false,
            "policies": false, "triggers": null, "validated": true,
            "columns": {"version":{"permissions":null}},
            "constraints":{"p":[1,2,3]},
        });
        table["deployment"] = table.clone();
        table["maintenance"] = json!({
            "scope":scope, "internal":[[1,"a",1],[2,"a",2]], "permissions":true,
            "function":{"trusted":true,"revision":"a","digest":"unchanged"},
            "enabled":true,"triggers":[{"revision":"a"}]
        });
        (scope, table)
    }

    #[test]
    fn saving_requires_a_distinct_approval_and_a_trusted_version_lock() {
        let (mut scope, mut expected) = sample();
        let mut config = json!(scope.role);
        assert!(config.get("save").is_none());
        for invalid in [
            Value::Null,
            json!({ "operationId": "save", "lockId": "lock" }),
        ] {
            config["save"] = invalid;
            assert!(serde_json::from_value::<CollectionVersion>(config.clone()).is_err());
        }
        config["save"] = json!({"operationId":"save","lockId":"lock","memberFieldId":"member"});
        scope.role = serde_json::from_value(config).unwrap();
        scope.operation_ids.push("save".into());
        expected["maintenance"]["scope"] = json!(scope);
        assert!(
            !scope
                .evidence(&expected, &expected, true)
                .new_writes_protected
        );
        expected["maintenance"]["versionLock"] = json!({"trusted":true,"revision":"a"});
        assert!(
            scope
                .evidence(&expected, &expected, true)
                .new_writes_protected
        );
        for lock in [
            Value::Null,
            json!({"trusted":false,"revision":"a"}),
            json!({"trusted":true,"revision":"b"}),
        ] {
            let mut actual = expected.clone();
            actual["maintenance"]["versionLock"] = lock;
            assert!(
                !scope
                    .evidence(&expected, &actual, true)
                    .new_writes_protected
            );
        }
    }

    #[test]
    fn revision_change_blocks_even_after_restoring_the_same_definition() {
        let (scope, expected) = sample();
        let report = scope.evidence(&expected, &expected, true);
        assert!(report.new_writes_protected);
        // 仅核对目录不能证明现有父项逐一对应。
        assert!(!report.existing_scopes_validated);
        assert!(
            !scope
                .evidence(&expected, &expected, false)
                .new_writes_protected
        );
        for (path, replacement) in [
            ("/maintenance/function/revision", json!("b")),
            ("/maintenance/triggers/0/revision", json!("b")),
            ("/maintenance/internal/0/1", json!("b")),
            ("/maintenance/function", Value::Null),
            ("/maintenance/enabled", json!(false)),
            ("/maintenance/permissions", json!(false)),
            ("/maintenance/scope/foreignKeyId", json!("other")),
            ("/oid", json!(3)),
            ("/deployment/oid", json!(4)),
            ("/constraints/p", json!([1, 3, 2])),
            ("/columns/version/permissions", json!(["third party"])),
            ("/triggers", json!(["unexpected"])),
            ("/policies", json!(true)),
            ("/partition", json!(true)),
        ] {
            let mut actual = expected.clone();
            *actual.pointer_mut(path).unwrap() = replacement;
            let evidence = scope.evidence(&expected, &actual, true);
            assert!(
                !evidence.new_writes_protected && !evidence.differences.is_empty(),
                "{path}"
            );
        }
    }

    #[test]
    fn internal_objects_cannot_start_with_extra_triggers_or_rules() {
        let (scope, mut table) = sample();
        table["deployment"]["policies"] = json!(true);
        assert!(!scope.evidence(&table, &table, true).new_writes_protected);
        table["deployment"]["policies"] = json!(false);
        table["triggers"] = json!([1]);
        assert!(!scope.evidence(&table, &table, true).new_writes_protected);
    }
}
