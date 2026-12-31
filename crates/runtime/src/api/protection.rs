//! 目录只在部署、切换检查和服务独立复核时读取。业务执行只借用当前有效的准入结果。
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use nowui_ir::{Action, Model, Operation, quote_identifier};
use serde::Serialize;
use serde_json::Value;
use tokio_postgres::Client;

use super::{Api, Error, Result, Trace, db::Lease, model, primary_key, trace::Verification};

type Catalog = BTreeMap<String, Value>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    verification_id: String,
    build_id: String,
    target_digest: String,
    checked_at: String,
    snapshot: String,
    #[serde(skip)]
    trigger_revisions: BTreeMap<String, Value>,
    pub blocked_operations: BTreeSet<String>,
    models: Vec<Protection>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Protection {
    model_id: String,
    table: String,
    fields: BTreeMap<String, String>,
    new_writes_protected: bool,
    existing_rows_validated: bool,
    differences: Vec<String>,
}

pub(super) struct Admission {
    guard: Lease,
    expires: Instant,
    report: Report,
}

impl Api {
    // 持有读锁直到业务完成，复核交接期间不能丢失本次所用的保护。
    pub(super) async fn authorize(
        &self,
        operation: &Operation,
        trace: &mut Trace,
    ) -> Result<tokio::sync::RwLockReadGuard<'_, Option<Admission>>> {
        trace.verification = Verification::Unavailable;
        let admission = self.admission.read().await;
        let active = admission.as_ref().ok_or(Error::Protection)?;
        if !active.guard.is_open() || active.expires <= Instant::now() {
            return Err(Error::Protection);
        }
        let allowed = !active.report.blocked_operations.contains(&operation.id);
        trace.verification = Verification::Checked {
            verification_id: active.report.verification_id.clone(),
            verification_allowed: allowed,
        };
        if !allowed {
            return Err(Error::Protection);
        }
        Ok(admission)
    }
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
            ("u", "额外唯一约束"),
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
    let new_writes_protected = differences.is_empty();
    if actual["validated"] != true {
        differences.push("存量约束未验证".into());
    }
    Protection {
        model_id: model.id.clone(),
        table: model.table.clone(),
        fields,
        new_writes_protected,
        existing_rows_validated: differences.is_empty(),
        differences,
    }
}

impl Api {
    fn write_blocked(&self, blocked: &BTreeSet<String>, name: &str) -> bool {
        blocked.contains(name)
            || self.plan.models.iter().any(|m| {
                m.fields.iter().any(|f| {
                    f.references.as_deref().is_some_and(|target| {
                        (m.name == name && blocked.contains(target))
                            || (target == name && blocked.contains(&m.name))
                    })
                })
            })
    }

    async fn catalog(&self, client: &Client) -> Result<Catalog> {
        let names: Vec<_> = self.plan.models.iter().map(|m| m.table.as_str()).collect();
        let rows = client.query(include_str!("catalog.sql"), &[&names]).await?;
        let mut catalog = Catalog::new();
        for row in rows {
            catalog.insert(row.try_get(0)?, row.try_get(1)?);
        }
        Ok(catalog)
    }

    // 只从本次 CREATE TABLE 的事务记录。禁止从待核对的既有库自动补基线。
    pub(super) async fn record_deployment(
        &self,
        tx: &tokio_postgres::Transaction<'_>,
    ) -> Result<()> {
        let target = self.target.verify(tx.client()).await?;
        let catalog = self.catalog(tx.client()).await?;
        if catalog.len() != self.plan.models.len()
            || catalog.values().any(|t| {
                t["validated"] != true
                    || t["partition"] != false
                    || t["policies"] != false
                    || t["permissions"][1] != true
                    || t["permissions"][2] != true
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

    // 触发器被关闭再开启，外键的 convalidated 仍可能为真。启动、切换或
    // 触发器修订变化后，按一批反连接检查存量。正常复核只读目录。
    async fn check_references(
        &self,
        client: &Client,
        models: &mut [Protection],
        changed: &BTreeSet<String>,
    ) -> Result<()> {
        let mut checks = Vec::new();
        for (index, source) in self.plan.models.iter().enumerate() {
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

    async fn inspect(&self, client: &Client, previous: Option<&Report>) -> Result<Report> {
        let target_digest = self.target.verify(client).await?;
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
        let actual = self.catalog(client).await?;
        let mut models = Vec::new();
        let mut trigger_revisions = BTreeMap::new();
        let mut changed = BTreeSet::new();
        for model in &self.plan.models {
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
        for (model, result) in self.plan.models.iter().zip(&models) {
            if !result.differences.is_empty() {
                trigger_revisions.remove(&model.name);
                blocked.insert(model.name.clone());
            }
        }
        // 一个操作依赖根模型与实际引用的关联模型。写入也依赖引用方的外键保护。
        let blocked_operations = self
            .plan
            .operations
            .iter()
            .filter(|op| match &op.action {
                Action::BoundedQuery(q) => blocked.contains(&q.model),
                Action::GroupedQuery(q) => {
                    blocked.contains(&q.model) || blocked.contains(&q.child_model)
                }
                Action::Query(q) => {
                    blocked.contains(&q.model)
                        || q.projection
                            .iter()
                            .any(|p| blocked.contains(&p.field.model))
                        || q.filters.iter().any(|p| blocked.contains(&p.field.model))
                        || q.order_by.iter().any(|p| blocked.contains(&p.field.model))
                }
                Action::Create(c) => {
                    self.write_blocked(&blocked, &c.parent.model)
                        || self.write_blocked(&blocked, &c.child.model)
                }
                Action::Command(c) => self.write_blocked(&blocked, &c.model),
                Action::Delete(c) => self.write_blocked(&blocked, &c.model),
            })
            .map(|o| o.id.clone())
            .collect();
        Ok(Report {
            verification_id: uuid::Uuid::new_v4().to_string(),
            build_id: self.plan.build_id.clone(),
            target_digest,
            checked_at: row.try_get(3)?,
            snapshot: row.try_get(4)?,
            trigger_revisions,
            blocked_operations,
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

    /// 先等在途工作结束再释放旧保护。取得表锁之后才建立快照，避免使用等锁前的结论。
    pub async fn refresh(&self) -> Result<Report> {
        let mut admission = self.admission.write().await;
        let previous = if let Some(mut old) = admission.take() {
            old.guard.client().batch_execute("ROLLBACK").await?;
            old.guard.release();
            Some(old.report)
        } else {
            None
        };
        let mut guard = Lease::acquire(&self.pool).await?;
        let mut tables: Vec<_> = self
            .plan
            .models
            .iter()
            .map(|m| quote_identifier(&m.table))
            .collect();
        tables.push("__nowui_build".into());
        tables.sort();
        let lock = format!(
            "BEGIN; LOCK TABLE {} IN SHARE UPDATE EXCLUSIVE MODE;
            SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
            SET LOCAL idle_in_transaction_session_timeout = '15s'",
            tables.join(", ")
        );
        guard.client().batch_execute(&lock).await?;
        let report = self.inspect(guard.client(), previous.as_ref()).await?;
        let expires = Instant::now() + Duration::from_secs(4);
        *admission = Some(Admission {
            guard,
            expires,
            report: report.clone(),
        });
        Ok(report)
    }
}
