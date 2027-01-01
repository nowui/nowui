//! 仅供独立执行器核验既有部署。锁和快照限于返回的事务，不证明所有外部写者已隔离。
use super::{
    Api, Database, Error, Report, Result, collection, db::Lease, delete_lock, keys::Keys, setup,
};
use nowui_ir::{ApiPlan, Field, FieldKind, Model, quote_identifier as quote};
use serde_json::Value;
use tokio_postgres::{Client, IsolationLevel, Transaction};

mod history;
pub use history::ReceiptHistory;
mod extension;
mod index;

pub struct MigrationOwner<'a> {
    api: &'a Api,
    client: Client,
    owner: String,
    index_step: index::Step,
}

// 仅在本次持锁核验成功后生成。绝不把事务凭据或基线目录写入对外报告。
pub(super) struct Locked {
    xid: String,
    pid: i32,
    owner: String,
    objects: Value,
}

#[derive(Clone, Copy)]
enum Purpose {
    Deployment,
    Receipt,
    Backfill,
}

fn lock_sql(schema: &str, tables: &[&str], purpose: Purpose) -> String {
    let schema = quote(schema);
    let mut names: Vec<_> = tables
        .iter()
        .map(|name| format!("ONLY {schema}.{}", quote(name)))
        .collect();
    names.sort();
    match purpose {
        Purpose::Deployment | Purpose::Receipt => {
            format!("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE", names.join(", "))
        }
        Purpose::Backfill => {
            let deployment = format!("ONLY {schema}.\"__nowui_build\"");
            names.retain(|name| name != &deployment);
            format!(
                "LOCK TABLE {deployment} IN ACCESS SHARE MODE; LOCK TABLE {} IN ROW EXCLUSIVE MODE",
                names.join(", ")
            )
        }
    }
}

impl Api {
    /// 普通连接先证明实际写入环境。所有者只用于其独立事务，不借用在线准入。
    pub async fn migration_owner(
        &self,
        owner: &Database,
        expected_target: &str,
    ) -> Result<MigrationOwner<'_>> {
        if self.plan.models.iter().any(|m| {
            matches!(
                m.table.as_str(),
                "__nowui_build"
                    | "__nowui_migrations"
                    | "__nowui_backfill"
                    | "__nowui_index_step"
                    | "__nowui_receipts"
                    | "__nowui_receipt_origin"
                    | collection::TABLE
            )
        }) {
            return Err(Error::Plan);
        }
        self.plan
            .clone()
            .verify_build_id()
            .map_err(|_| Error::Plan)?;
        let connection = Lease::acquire(&self.pool).await?;
        let actual = self.target.verify(connection.shared()).await?;
        connection.release();
        if actual != expected_target {
            return Err(Error::Protection);
        }
        let client = owner.owner(&self.target).await?;
        self.target
            .verify_owner_target(&client, owner.user(), false)
            .await?;
        Ok(MigrationOwner {
            api: self,
            client,
            owner: owner.user().to_owned(),
            index_step: index::Step::Idle,
        })
    }
}

impl MigrationOwner<'_> {
    /// 先锁后取快照。上层需要在同一事务继续核对批准、迁移账本并决定提交或回滚。
    pub async fn verify_locked(&mut self) -> Result<(Transaction<'_>, Report)> {
        self.lock_deployment(Purpose::Deployment).await
    }

    pub async fn verify_receipt_locked(
        &mut self,
        history: &ReceiptHistory,
    ) -> Result<(Transaction<'_>, Report)> {
        let api = self.api;
        let (tx, report) = self.lock_deployment(Purpose::Receipt).await?;
        api.check_receipt_history(&tx, history).await?;
        Ok((tx, report))
    }

    async fn lock_deployment(&mut self, purpose: Purpose) -> Result<(Transaction<'_>, Report)> {
        let owner = self.owner.clone();
        let (tx, mut report) = self.verify(purpose).await?;
        let row = tx
            .query_one(
                "SELECT pg_current_xact_id()::text, pg_backend_pid(), objects FROM __nowui_build",
                &[],
            )
            .await?;
        report.locked = Some(std::sync::Arc::new(Locked {
            xid: row.try_get(0)?,
            pid: row.try_get(1)?,
            owner,
            objects: row.try_get(2)?,
        }));
        Ok((tx, report))
    }

    /// 每个回填批次独立复核，允许常规行写入。锁后读新快照，不签发刷新部署的依据。
    pub async fn verify_batch(&mut self) -> Result<(Transaction<'_>, Report)> {
        self.verify(Purpose::Backfill).await
    }

    async fn verify(&mut self, purpose: Purpose) -> Result<(Transaction<'_>, Report)> {
        let api = self.api;
        if matches!(purpose, Purpose::Backfill)
            && (api.collection_version.is_some() || !api.delete_locks.is_empty())
        {
            return Err(Error::Plan);
        }
        let mut tables = vec!["__nowui_build"];
        tables.extend(api.plan.models.iter().map(|m| m.table.as_str()));
        if api.collection_version.is_some() {
            tables.push(collection::TABLE);
        }
        if matches!(purpose, Purpose::Receipt) {
            tables.extend(super::receipt_installation::TABLES);
        }
        let tx = self
            .client
            .build_transaction()
            .isolation_level(match purpose {
                Purpose::Deployment => IsolationLevel::RepeatableRead,
                Purpose::Backfill | Purpose::Receipt => IsolationLevel::ReadCommitted,
            })
            .start()
            .await?;
        tx.batch_execute(&lock_sql(&api.target.schema, &tables, purpose))
            .await?;
        api.target
            .verify_owner_target(tx.client(), &self.owner, false)
            .await?;
        // 不从同名表、视图、继承或分区推断覆盖。执行账号不得改写部署依据。
        let valid: bool = tx
            .query_one(
                "SELECT count(*) = cardinality($1::text[]) AND bool_and(
                c.relowner = n.nspowner AND c.relkind = 'r' AND c.relpersistence = 'p'
                AND NOT (c.relispartition OR c.relrowsecurity OR c.relhasrules)
                AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits
                                WHERE inhrelid = c.oid OR inhparent = c.oid)
                AND (c.relname <> '__nowui_build' OR (
                    NOT c.relhastriggers AND has_table_privilege($2::name,c.oid,'SELECT')
                    AND NOT has_table_privilege($2::name,c.oid,'DELETE,TRUNCATE,TRIGGER')
                    AND NOT has_any_column_privilege($2::name,c.oid,'INSERT,UPDATE'))))
             FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])",
                &[&tables, &api.target.user],
            )
            .await?
            .try_get(0)?;
        if !valid {
            return Err(Error::Protection);
        }
        let digest = api.target.observed()?.to_owned();
        let report = api.inspect_target(tx.client(), None, digest).await?;
        if api.target.changed() || !report.protection_complete() {
            return Err(Error::Protection);
        }
        Ok((tx, report))
    }
}

// 只忽略源码位置。类型、缺省、值域、字段身份和引用仍逐项相等。
fn same_column(before: &Field, after: &Field) -> bool {
    let mut expected = before.clone();
    expected.span = after.span.clone();
    for (a, b) in expected.enum_values.iter_mut().zip(&after.enum_values) {
        a.span = b.span.clone();
    }
    if let (Some(a), Some(b)) = (
        expected.decimal.as_mut().and_then(|d| d.currency.as_mut()),
        after.decimal.as_ref().and_then(|d| d.currency.as_ref()),
    ) {
        a.span = b.span.clone();
    }
    if before.column != after.column && before.kind == FieldKind::Text {
        expected.column = after.column.clone();
        expected.name = after.name.clone();
    }
    expected == *after
}

fn expected_objects(mut objects: Value, before: &[Model], after: &[Model]) -> Result<Value> {
    if before.len() != after.len() || !objects["__nowui_build"].is_object() {
        return Err(Error::Protection);
    }
    let mut renamed = false;
    for old in before {
        let new = after
            .iter()
            .find(|m| m.id == old.id && m.module_id == old.module_id)
            .ok_or(Error::Plan)?;
        if old.table != new.table
            || old.name != new.name
            || old.fields.len() != new.fields.len()
            || Keys::declared(old) != Keys::declared(new)
        {
            return Err(Error::Plan);
        }
        for field in &old.fields {
            let next = new
                .fields
                .iter()
                .find(|f| f.id == field.id)
                .ok_or(Error::Plan)?;
            if !same_column(field, next) {
                return Err(Error::Plan);
            }
            if next.column != field.column {
                if renamed {
                    return Err(Error::Plan);
                }
                renamed = true;
                let columns = objects[&old.table]["columns"]
                    .as_object_mut()
                    .ok_or(Error::Protection)?;
                let original = columns.remove(&field.column).ok_or(Error::Protection)?;
                if !original["position"].as_u64().is_some_and(|n| n > 0)
                    || columns.insert(next.column.clone(), original).is_some()
                {
                    return Err(Error::Protection);
                }
            }
        }
    }
    Ok(objects)
}

impl Api {
    /// 执行器已在原持锁事务内完成批准的改名或纯操作切换。只推进部署记录；
    /// 不执行 DDL，不代写迁移账本，任何错误均须由调用方回滚。
    pub async fn refresh_deployment(
        &self,
        tx: &Transaction<'_>,
        before: &Report,
        next_plan: &ApiPlan,
    ) -> Result<Report> {
        let (locked, next) = self.deployment_target(tx, before, next_plan, false).await?;
        let expected =
            expected_objects(locked.objects.clone(), &self.plan.models, &next.plan.models)?;
        if next.deployment_catalog(tx).await? != expected {
            return Err(Error::Protection);
        }
        next.publish(tx, before, locked, expected).await
    }

    async fn deployment_target<'a>(
        &self,
        tx: &Transaction<'_>,
        before: &'a Report,
        next_plan: &ApiPlan,
        adding_index: bool,
    ) -> Result<(&'a Locked, Api)> {
        let locked = before.locked.as_ref().ok_or(Error::Protection)?;
        if self.collection_version.is_some()
            || !self.delete_locks.is_empty()
            || before.build_id != self.plan.build_id
            || before.target_digest() != self.target.observed()?
            || before.index_cost_changed() != adding_index
            || self.plan.build_id == next_plan.build_id
            || self.plan.assembly.project.id != next_plan.assembly.project.id
            || self.plan.assembly.application.id != next_plan.assembly.application.id
        {
            return Err(Error::Protection);
        }
        let mut plan = next_plan.clone();
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        setup::validate(&plan, None)?;
        delete_lock::validate(&plan, &[])?;
        if setup::writer_grants(&self.plan, &self.target.user)?
            != setup::writer_grants(&plan, &self.target.user)?
        {
            return Err(Error::Plan);
        }
        self.target
            .verify_owner_target(tx.client(), &locked.owner, false)
            .await?;
        let same: bool = tx
            .query_one(
                "SELECT pg_backend_pid() = $1 AND pg_current_xact_id_if_assigned()::text = $2",
                &[&locked.pid, &locked.xid],
            )
            .await?
            .try_get(0)?;
        if !same {
            return Err(Error::Protection);
        }
        let next = Api::configured(plan, vec![], None, self.pool.clone(), self.target.clone())?;
        Ok((locked, next))
    }

    async fn deployment_catalog(&self, tx: &Transaction<'_>) -> Result<Value> {
        serde_json::to_value(self.catalog(tx.client(), true).await?).map_err(|_| Error::Protection)
    }

    async fn publish(
        &self,
        tx: &Transaction<'_>,
        before: &Report,
        locked: &Locked,
        expected: Value,
    ) -> Result<Report> {
        let updated = tx
            .execute(
                "UPDATE __nowui_build SET build_id=$1, objects=$2
             WHERE build_id=$3 AND target=$4 AND objects=$5",
                &[
                    &self.plan.build_id,
                    &expected,
                    &before.build_id,
                    &before.target_digest(),
                    &locked.objects,
                ],
            )
            .await?;
        if updated != 1 {
            return Err(Error::Protection);
        }
        let report = self
            .inspect_target(tx.client(), None, before.target_digest().to_owned())
            .await?;
        if self.target.changed() || !report.protection_complete() || report.index_cost_changed() {
            return Err(Error::Protection);
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rename_keeps_the_original_column_number_and_constraints() {
        let span = json!({"file":"type.ts","start":1,"end":2});
        let old: Model = serde_json::from_value(json!({
            "moduleId":"m","id":"t","name":"T","table":"t","span":span,
            "fields":[{"name":"a","id":"f","column":"a","kind":"text",
                      "maxLength":8,"nullable":false,"span":span}]
        }))
        .unwrap();
        let objects = json!({"__nowui_build":{}, "t":{
            "oid":12, "columns":{"a":{"position":2,"required":true}},
            "constraints":{"c":[[2,"expression"]]}}});
        let mut next = old.clone();
        let derive = |new: &Model| {
            expected_objects(
                objects.clone(),
                std::slice::from_ref(&old),
                std::slice::from_ref(new),
            )
        };
        next.fields[0].span.start = 0;
        assert_eq!(derive(&next).unwrap(), objects);
        next.fields[0].column = "b".into();
        let target = derive(&next).unwrap();
        assert_eq!(target["t"]["columns"]["b"], objects["t"]["columns"]["a"]);
        assert!(target["t"]["columns"].get("a").is_none());
        assert_eq!(target["t"]["constraints"], objects["t"]["constraints"]);
        next.fields[0].max_length = Some(9);
        assert_eq!(derive(&next), Err(Error::Plan));
        next.fields[0].max_length = Some(8);
        next.fields[0].id = "other".into();
        assert_eq!(derive(&next), Err(Error::Plan));
        next.fields[0].id = "f".into();
        next.module_id = "other".into();
        assert_eq!(derive(&next), Err(Error::Plan));
    }

    #[test]
    fn locks_are_qualified_and_ordered_without_implicit_descendants() {
        let tables = ["z", "__nowui_build", "a"];
        let sql = lock_sql("nu_schema", &tables, Purpose::Deployment);
        assert_eq!(
            sql,
            r#"LOCK TABLE ONLY "nu_schema"."__nowui_build", ONLY "nu_schema"."a", ONLY "nu_schema"."z" IN ACCESS EXCLUSIVE MODE"#
        );
        assert_eq!(
            lock_sql("nu_schema", &tables, Purpose::Backfill),
            r#"LOCK TABLE ONLY "nu_schema"."__nowui_build" IN ACCESS SHARE MODE; LOCK TABLE ONLY "nu_schema"."a", ONLY "nu_schema"."z" IN ROW EXCLUSIVE MODE"#
        );
    }
}
