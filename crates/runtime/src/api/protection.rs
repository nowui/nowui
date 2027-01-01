//! 目录只在部署、切换检查和服务独立复核时读取。业务执行只借用当前有效的准入结果。
use std::collections::{BTreeMap, BTreeSet};

use nowui_ir::{Action, FieldKind, Model, quote_identifier};
use serde::Serialize;
use serde_json::Value;
use tokio_postgres::Client;

use super::{
    Api, Error, Result, collection,
    db::{Lease, TRANSACTION_TIME},
    keys::Keys,
    model, primary_key,
};

type Catalog = BTreeMap<String, Value>;

#[cfg(feature = "migration")]
impl Report {
    pub fn target_digest(&self) -> &str {
        &self.target_digest
    }

    pub fn verification_id(&self) -> &str {
        &self.verification_id
    }

    pub fn checked_at(&self) -> &str {
        &self.checked_at
    }

    pub fn snapshot(&self) -> &str {
        &self.snapshot
    }

    pub fn index_cost_changed(&self) -> bool {
        self.models
            .iter()
            .any(|model| !model.index_differences.is_empty())
    }

    pub(super) fn protection_complete(&self) -> bool {
        self.blocked_operations.is_empty()
            && self.models.iter().all(|m| {
                m.new_writes_protected && m.existing_rows_validated && m.differences.is_empty()
            })
            && self.collection_version.as_ref().is_none_or(|v| {
                v.new_writes_protected && v.existing_scopes_validated && v.differences.is_empty()
            })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    #[cfg(feature = "migration")]
    #[serde(skip)]
    pub(super) locked: Option<std::sync::Arc<super::migration::Locked>>,
    pub(super) verification_id: String,
    pub(super) build_id: String,
    target_digest: String,
    pub(super) checked_at: String,
    pub(super) snapshot: String,
    #[serde(skip)]
    trigger_revisions: BTreeMap<String, Value>,
    pub blocked_operations: BTreeSet<String>,
    // 仅指本构建、目标库和已装配写入口的批准范围，实际获锁由执行记录证明。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    delete_locks: Vec<super::DeleteLockApproval>,
    #[serde(skip_serializing_if = "Option::is_none")]
    collection_version: Option<collection::Evidence>,
    models: Vec<Protection>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Protection {
    model_id: String,
    table: String,
    fields: BTreeMap<String, String>,
    #[serde(flatten)]
    keys: Keys,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    index_differences: Vec<String>,
    new_writes_protected: bool,
    existing_rows_validated: bool,
    differences: Vec<String>,
}

// 两列都必须来自数据库的事务时间。不能只凭两个快照相同就认可缺失的默认值。
fn valid_system_time(column: &Value) -> bool {
    column["type"] == "timestamp(6) with time zone"
        && column["required"] == true
        && column["default"] == TRANSACTION_TIME
}

fn compare(model: &Model, expected: &Value, actual: &Value) -> Protection {
    let mut differences = Vec::new();
    let fields = model
        .fields
        .iter()
        .map(|f| (f.id.clone(), f.column.clone()))
        .collect();
    if actual.is_null() || expected.is_null() {
        differences.push("表或部署记录缺失".into());
    } else {
        for (key, description) in [
            ("oid", "表已重建"),
            ("kind", "关系种类改变"),
            ("persistence", "持久化方式改变"),
            ("partition", "分区或继承范围改变"),
            ("policies", "行策略或重写规则改变"),
            ("permissions", "所有者或表权限改变"),
            ("indexes", "唯一性、索引定义或有效状态改变"),
            ("triggers", "触发器、启用状态或执行函数改变"),
        ] {
            if expected[key] != actual[key] {
                differences.push(description.to_owned());
            }
        }
        for (key, description) in [
            ("p", "主键"),
            ("f", "外键"),
            ("c", "检查约束"),
            ("n", "非空约束"),
            ("u", "唯一约束"),
            ("x", "排斥约束"),
            ("t", "约束触发器"),
        ] {
            if expected["constraints"][key] != actual["constraints"][key] {
                differences.push(format!("{description}定义或生效条件改变"));
            }
        }
        if actual["columns"].as_object().map(|cols| cols.len()) != Some(model.fields.len()) {
            differences.push("列集合不完整或存在额外列".into());
        }
        for field in &model.fields {
            let before = &expected["columns"][&field.column];
            let after = &actual["columns"][&field.column];
            if after.is_null() {
                differences.push(format!("{} 列缺失", field.column));
                continue;
            }
            if matches!(field.kind, FieldKind::CreatedAt | FieldKind::UpdatedAt)
                && !valid_system_time(before)
            {
                differences.push(format!("{} 的部署记录缺少可信系统时间定义", field.column));
            }
            for (key, description) in [
                ("position", "物理身份"),
                ("type", "类型"),
                ("required", "非空要求"),
                ("default", "默认值"),
                ("collation", "排序规则"),
                ("generated", "生成方式"),
                ("identity", "自增方式"),
                ("permissions", "列权限"),
            ] {
                if before[key] != after[key] {
                    differences.push(format!("{} 的{description}改变", field.column));
                }
            }
        }
    }
    let keys = Keys::observed(model, expected, actual);
    let declared = Keys::declared(model);
    if keys.unique.is_none() {
        differences.push("无法核实唯一约束的实际键列".into());
    } else if keys.unique != declared.unique {
        differences.push("实际生效的唯一约束键列与声明不符".into());
    }
    if keys.partial_unique.is_none() {
        differences.push("无法核实条件唯一索引的键列或条件字段".into());
    } else if keys.partial_unique != declared.partial_unique {
        differences.push("实际生效的条件唯一索引与声明的键列或空值条件不符".into());
    }
    // 普通索引的覆盖情况单独报告，不能由此推断唯一性或写入失效。
    let mut index_differences = Vec::new();
    if keys.indexes.is_none() {
        index_differences.push("无法核实普通索引的实际键列".into());
    } else if keys.indexes != declared.indexes {
        index_differences.push("普通索引键列与声明不符，需核对执行成本".into());
    }
    if actual["extraIndex"] == true {
        index_differences
            .push("存在重复、带附加列或无法按声明映射的普通索引，需核对执行成本".into());
    }
    let new_writes_protected = differences.is_empty();
    if actual["validated"] != true {
        differences.push("存量约束未验证".into());
    }
    Protection {
        model_id: model.id.clone(),
        table: model.table.clone(),
        fields,
        keys,
        index_differences,
        new_writes_protected,
        existing_rows_validated: differences.is_empty(),
        differences,
    }
}

impl Api {
    fn write_blocked(&self, blocked: &BTreeSet<String>, name: &str) -> bool {
        blocked.contains(name)
            || self.storage_models().any(|m| {
                m.fields.iter().any(|f| {
                    f.references.as_deref().is_some_and(|target| {
                        (m.name == name && blocked.contains(target))
                            || (target == name && blocked.contains(&m.name))
                    })
                })
            })
    }

    pub(super) async fn catalog(&self, client: &Client, owner_deployment: bool) -> Result<Catalog> {
        let mut names: Vec<_> = self.storage_models().map(|m| m.table.as_str()).collect();
        if self.collection_version.is_some() {
            names.extend([collection::TABLE, "__nowui_build"]);
        } else if owner_deployment {
            names.push("__nowui_build");
        }
        if self.page_tables.is_some() {
            let tables: Vec<_> = self.storage_models().map(|m| m.table.as_str()).collect();
            let allowed: bool = client.query_one(
                "SELECT count(*)=cardinality($1::text[]) AND bool_and(
                    has_table_privilege($2::name,c.oid,'MAINTAIN')
                    AND NOT has_table_privilege($2::name,c.oid,'DELETE,TRUNCATE,TRIGGER')
                    AND NOT has_any_column_privilege($2::name,c.oid,'INSERT,UPDATE,REFERENCES'))
                 FROM pg_catalog.pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relname=ANY($1::text[]) AND c.relname<>'__nowui_build'",
                &[&tables, &self.target.user],
            ).await?.try_get(0)?;
            if !allowed {
                return Err(Error::Protection);
            }
        }
        let rows = client
            .query(
                include_str!("catalog.sql"),
                &[
                    &names,
                    &self.target.user,
                    &(owner_deployment && self.collection_version.is_none()),
                ],
            )
            .await?;
        let mut catalog = Catalog::new();
        for row in rows {
            catalog.insert(row.try_get(0)?, row.try_get(1)?);
        }
        if let Some(scope) = &self.collection_version {
            let deployment = catalog.remove("__nowui_build").ok_or(Error::Protection)?;
            if let Some(version) = catalog.get_mut(collection::TABLE) {
                version["deployment"] = deployment;
                version["maintenance"] =
                    scope.catalog(client, &self.plan, &self.target.user).await?;
            }
        }
        Ok(catalog)
    }

    // 只从本次 CREATE TABLE 的事务记录。禁止从待核对的既有库自动补基线。
    pub(super) async fn record_deployment(
        &self,
        tx: &tokio_postgres::Transaction<'_>,
        independent_owner: bool,
    ) -> Result<()> {
        let target = if independent_owner {
            self.target.observed()?.to_owned()
        } else {
            self.target.verify(tx.client()).await?
        };
        let catalog = self.catalog(tx.client(), independent_owner).await?;
        if independent_owner && self.collection_version.is_none() {
            self.check_build_reader(tx.client()).await?;
        }
        if let Some(scope) = &self.collection_version {
            let version = catalog.get(collection::TABLE).ok_or(Error::Protection)?;
            if !scope.evidence(version, version, true).new_writes_protected
                || !scope.complete(tx.client(), &self.plan).await?
            {
                return Err(Error::Protection);
            }
        }
        if catalog.len() != self.storage_models().count() + usize::from(independent_owner)
            || self.storage_models().any(|model| {
                let Some(t) = catalog.get(&model.table) else {
                    return true;
                };
                model.fields.iter().any(|field| {
                    matches!(field.kind, FieldKind::CreatedAt | FieldKind::UpdatedAt)
                        && !valid_system_time(&t["columns"][&field.column])
                }) || Keys::observed(model, t, t) != Keys::declared(model)
                    || t["validated"] != true
                    || t["partition"] != false
                    || t["policies"] != false
                    || t["permissions"][1] != true
                    || self.collection_version.is_none()
                        && t["permissions"][2] != self.page_tables.is_none()
            })
        {
            return Err(Error::Protection);
        }
        tx.execute(
            "INSERT INTO __nowui_build (build_id, target, objects) VALUES ($1,$2,$3)",
            &[
                &self.plan.build_id,
                &target,
                &tokio_postgres::types::Json(&catalog),
            ],
        )
        .await?;
        Ok(())
    }

    // 普通独立所有者部署只允许执行者读基线，表级和列级的额外写权限都须阻断。
    async fn check_build_reader(&self, client: &Client) -> Result<()> {
        let valid: bool = client
            .query_one(
                "SELECT c.relowner = n.nspowner AND c.relkind = 'r' AND c.relpersistence = 'p'
                AND NOT (c.relispartition OR c.relrowsecurity
                         OR c.relhasrules OR c.relhastriggers)
                AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits
                                WHERE inhrelid=c.oid OR inhparent=c.oid)
                AND NOT pg_has_role($1::name, c.relowner, 'MEMBER')
                AND NOT has_schema_privilege($1::name,n.oid,'CREATE')
                AND has_table_privilege($1::name,c.oid,'SELECT')
                AND NOT has_table_privilege($1::name,c.oid,'DELETE,TRUNCATE,TRIGGER,MAINTAIN')
                AND NOT has_any_column_privilege($1::name,c.oid,'INSERT,UPDATE,REFERENCES')
             FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname=current_schema() AND c.relname='__nowui_build'",
                &[&self.target.user],
            )
            .await?
            .try_get(0)?;
        if !valid {
            return Err(Error::Protection);
        }
        Ok(())
    }

    // 触发器被关闭再开启，外键的 convalidated 仍可能为真。启动、切换或
    // 触发器修订变化后，按一批反连接检查存量。正常复核只读目录。
    async fn check_references(
        &self,
        client: &Client,
        models: &mut [Protection],
        changed: &BTreeSet<String>,
    ) -> Result<()> {
        let mut checks = Vec::new();
        for (index, source) in self.storage_models().enumerate() {
            if !models[index].existing_rows_validated {
                continue;
            }
            for fk in &source.fields {
                let Some(name) = &fk.references else { continue };
                let target = model(&self.plan, name)?;
                if !changed.contains(&source.name) && !changed.contains(&target.name) {
                    continue;
                }
                let from = quote_identifier(&source.table);
                let to = quote_identifier(&target.table);
                let key = quote_identifier(&fk.column);
                let parent = quote_identifier(&primary_key(target)?.column);
                checks.push(format!(
                    "SELECT {index} WHERE EXISTS (
                    SELECT FROM {from} s WHERE s.{key} IS NOT NULL AND NOT EXISTS
                    (SELECT FROM {to} p WHERE p.{parent}=s.{key}))"
                ));
            }
        }
        if checks.is_empty() {
            return Ok(());
        }
        for row in client.query(&checks.join(" UNION "), &[]).await? {
            let affected = &mut models[row.try_get::<_, i32>(0)? as usize];
            affected.existing_rows_validated = false;
            affected
                .differences
                .push("存量存在失去引用目标的外键".into());
        }
        Ok(())
    }

    pub(super) async fn inspect(
        &self,
        client: &Client,
        previous: Option<&Report>,
    ) -> Result<Report> {
        let target_digest = self.target.verify(client).await?;
        self.inspect_target(client, previous, target_digest).await
    }

    pub(super) async fn inspect_target(
        &self,
        client: &Client,
        previous: Option<&Report>,
        target_digest: String,
    ) -> Result<Report> {
        let row = client
            .query_one(
                "SELECT build_id, target, objects, transaction_timestamp()::text,
             pg_current_snapshot()::text FROM __nowui_build",
                &[],
            )
            .await?;
        if row.try_get::<_, &str>(0)? != self.plan.build_id
            || row.try_get::<_, &str>(1)? != target_digest
        {
            return Err(Error::Protection);
        }
        let expected: Value = row.try_get(2)?;
        if self.collection_version.is_none()
            && expected[collection::TABLE]["maintenance"].is_object()
        {
            return Err(Error::Protection);
        }
        let owner_deployment =
            self.collection_version.is_none() && expected.get("__nowui_build").is_some();
        let actual = self.catalog(client, owner_deployment).await?;
        if self.page_tables.is_some() && !owner_deployment {
            return Err(Error::Protection);
        }
        if owner_deployment {
            self.check_build_reader(client).await?;
            if actual.get("__nowui_build") != expected.get("__nowui_build") {
                return Err(Error::Protection);
            }
        }
        let mut models = Vec::new();
        let mut trigger_revisions = BTreeMap::new();
        let mut changed = BTreeSet::new();
        for model in self.storage_models() {
            let protection = compare(
                model,
                &expected[&model.table],
                actual.get(&model.table).unwrap_or(&Value::Null),
            );
            let revision = actual
                .get(&model.table)
                .map(|table| table["triggerRevisions"].clone())
                .unwrap_or_default();
            if previous.and_then(|r| r.trigger_revisions.get(&model.name)) != Some(&revision) {
                changed.insert(model.name.clone());
            }
            if protection.existing_rows_validated {
                trigger_revisions.insert(model.name.clone(), revision);
            }
            models.push(protection);
        }
        self.check_references(client, &mut models, &changed).await?;
        let mut blocked = BTreeSet::new();
        for (model, result) in self.storage_models().zip(&models) {
            if !result.differences.is_empty() {
                trigger_revisions.remove(&model.name);
                blocked.insert(model.name.clone());
            }
        }
        // 一个操作依赖根模型与实际引用的关联模型。写入也依赖引用方的外键保护。
        let mut blocked_operations: BTreeSet<_> = self
            .plan
            .operations
            .iter()
            .filter(|op| match &op.action {
                Action::Authentication(_) => true,
                Action::CollectionQuery(q) => {
                    blocked.contains(&q.key.field.model) || blocked.contains(&q.version.field.model)
                }
                Action::CollectionSave(s) => {
                    blocked.contains(&s.key.field.model) || blocked.contains(&s.version.field.model)
                }
                Action::BoundedQuery(q) => blocked.contains(&q.model),
                Action::AggregateQuery(q) => blocked.contains(&q.model),
                Action::TotalQuery(q) => blocked.contains(&q.model),
                Action::GroupedQuery(q) => {
                    blocked.contains(&q.model) || blocked.contains(&q.child_model)
                }
                Action::Query(q) => {
                    (self.page_tables.is_some() && !blocked.is_empty())
                        || blocked.contains(&q.model)
                        || q.projection
                            .iter()
                            .any(|p| blocked.contains(&p.field.model))
                        || q.filters.iter().any(|p| blocked.contains(&p.field.model))
                        || q.exists
                            .iter()
                            .any(|p| blocked.contains(&p.foreign_key.model))
                        || q.order_by.iter().any(|p| blocked.contains(&p.field.model))
                }
                Action::Create(c) => {
                    self.write_blocked(&blocked, &c.parent.model)
                        || self.write_blocked(&blocked, &c.child.model)
                }
                Action::Command(c) => self.write_blocked(&blocked, &c.model),
                Action::VariantCommand(v) => v
                    .branches
                    .iter()
                    .any(|branch| self.write_blocked(&blocked, &branch.command.model)),
                Action::Delete(c) => self.write_blocked(&blocked, &c.model),
            })
            .map(|o| o.id.clone())
            .collect();
        let mut collection_version = None;
        if let Some(scope) = &self.collection_version {
            let mut evidence = scope.evidence(
                &expected[collection::TABLE],
                actual.get(collection::TABLE).unwrap_or(&Value::Null),
                blocked.is_empty(),
            );
            if evidence.new_writes_protected {
                let continuous = previous
                    .and_then(|r| r.collection_version.as_ref())
                    .is_some_and(|v| v.existing_scopes_validated);
                evidence.existing_scopes_validated =
                    continuous || scope.complete(client, &self.plan).await?;
                if !evidence.existing_scopes_validated {
                    evidence
                        .differences
                        .push("父项与有效集合版本未逐一对应".into());
                }
            }
            if !evidence.existing_scopes_validated {
                blocked_operations.extend(scope.operation_ids.iter().cloned());
                blocked_operations.extend(
                    self.plan
                        .operations
                        .iter()
                        .filter(|op| matches!(op.action, Action::CollectionQuery(_)))
                        .map(|op| op.id.clone()),
                );
            }
            collection_version = Some(evidence);
        }
        Ok(Report {
            #[cfg(feature = "migration")]
            locked: None,
            verification_id: uuid::Uuid::new_v4().to_string(),
            build_id: self.plan.build_id.clone(),
            target_digest,
            checked_at: row.try_get(3)?,
            snapshot: row.try_get(4)?,
            trigger_revisions,
            blocked_operations,
            delete_locks: self.delete_locks.clone(),
            collection_version,
            models,
        })
    }

    /// 切换前独立核对。报告只说明这个快照，不授权后续执行。
    pub async fn verify(&self) -> Result<Report> {
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn
            .client()
            .build_transaction()
            .read_only(true)
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .start()
            .await?;
        let report = self.inspect(tx.client(), None).await?;
        tx.commit().await?;
        conn.release();
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(feature = "migration")]
    #[test]
    fn migration_requires_all_models_even_without_a_blocked_operation() {
        let mut report = Report {
            locked: None,
            verification_id: "verification".into(),
            build_id: "build".into(),
            target_digest: "target".into(),
            checked_at: String::new(),
            snapshot: String::new(),
            trigger_revisions: BTreeMap::new(),
            blocked_operations: BTreeSet::new(),
            delete_locks: Vec::new(),
            collection_version: None,
            models: vec![Protection {
                model_id: "model".into(),
                table: "t".into(),
                fields: BTreeMap::new(),
                keys: Keys::default(),
                index_differences: vec!["cost".into()],
                new_writes_protected: true,
                existing_rows_validated: true,
                differences: vec![],
            }],
        };
        assert!(report.protection_complete());
        assert!(report.index_cost_changed());
        report.models[0].index_differences.clear();
        assert!(!report.index_cost_changed());
        report.models[0].existing_rows_validated = false;
        assert!(!report.protection_complete());
        report.models[0].existing_rows_validated = true;
        report.models[0].new_writes_protected = false;
        assert!(!report.protection_complete());
    }

    #[test]
    fn extra_ordinary_index_only_affects_cost_review() {
        let model: Model = serde_json::from_value(json!({
            "moduleId":"module", "id":"table", "name":"Table", "table":"t",
            "fields":[], "span":{"file":"model.ts","start":0,"end":1}
        }))
        .unwrap();
        let deployed = json!({
            "oid":1, "kind":"r", "partition":false, "validated":true,
            "columns":{}, "indexKeys":[], "uniqueKeys":[], "partialUniqueKeys":[]
        });
        let mut actual = deployed.clone();
        assert!(
            compare(&model, &deployed, &actual)
                .index_differences
                .is_empty()
        );
        actual["extraIndex"] = json!(true);
        let report = compare(&model, &deployed, &actual);
        assert_eq!(report.index_differences.len(), 1);
        assert!(report.new_writes_protected && report.existing_rows_validated);
        assert!(report.differences.is_empty());
        actual["validated"] = json!(false);
        let pending = compare(&model, &deployed, &actual);
        assert!(pending.new_writes_protected && !pending.existing_rows_validated);
        actual["indexes"] = json!([["changed"]]);
        assert!(!compare(&model, &deployed, &actual).new_writes_protected);
    }

    #[test]
    fn system_time_needs_the_exact_database_default() {
        let column = json!({
            "type": "timestamp(6) with time zone", "required": true,
            "default": "CURRENT_TIMESTAMP(6)"
        });
        assert!(valid_system_time(&column));
        for (key, value) in [
            ("default", Value::Null),
            ("default", json!("clock_timestamp()")),
            ("type", json!("timestamp(6) without time zone")),
            ("required", json!(false)),
        ] {
            let mut drift = column.clone();
            drift[key] = value;
            assert!(!valid_system_time(&drift));
        }
    }
}
