//! 非事务普通索引。独立执行器负责批准、持久登记尝试及重启后核对索引 OID。
use super::{
    Api, ApiPlan, Client, Error, Field, FieldKind, MigrationOwner, Model, Report, Result,
    Transaction, Value, quote,
};

pub(super) enum Step {
    Idle,
    Locked,
    Attempted,
}

// 两个 int 的会话锁，第一项固定为框架命名空间，第二项为实际模式 OID。
const NAMESPACE: i32 = 0x4e554949;

async fn check_lock(client: &Client) -> Result<()> {
    let held: bool = client
        .query_one(
            "SELECT EXISTS (SELECT FROM pg_catalog.pg_locks
         WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted
           AND mode='ExclusiveLock' AND objsubid=2 AND classid=$1::int::oid
           AND objid=current_schema()::regnamespace::oid)",
            &[&NAMESPACE],
        )
        .await?
        .try_get(0)?;
    if !held {
        return Err(Error::Protection);
    }
    Ok(())
}

impl MigrationOwner<'_> {
    /// 仅用专属所有者会话。锁跨过登记事务和非事务建索引，关闭连接时释放。
    pub async fn lock_index_step(&mut self) -> Result<()> {
        if !matches!(self.index_step, Step::Idle)
            || self.api.collection_version.is_some()
            || !self.api.delete_locks.is_empty()
        {
            return Err(Error::Protection);
        }
        self.api
            .target
            .verify_owner_target(&self.client, &self.owner, false)
            .await?;
        let acquired: bool = self
            .client
            .query_one(
                "SELECT pg_catalog.pg_try_advisory_lock(
                $1::int, current_schema()::regnamespace::oid::int)",
                &[&NAMESPACE],
            )
            .await?
            .try_get(0)?;
        if !acquired {
            return Err(Error::Busy);
        }
        self.index_step = Step::Locked;
        Ok(())
    }

    /// 调用前须已提交独立批准和尝试。错误或中断后按实际目录核对，不得再次发送。
    pub async fn create_index(&mut self, model_id: &str, field_id: &str, name: &str) -> Result<()> {
        if !matches!(self.index_step, Step::Locked) {
            return Err(Error::Protection);
        }
        let api = self.api;
        let (table, column) = source(&api.plan.models, model_id, field_id)?;
        let sql = index_sql(&api.target.schema, &table.table, &column.column, name)?;
        let (tx, report) = self.verify_batch().await?;
        check_lock(tx.client()).await?;
        if report.index_cost_changed() {
            return Err(Error::Protection);
        }
        let expected: Value = tx
            .query_one("SELECT objects FROM __nowui_build", &[])
            .await?
            .try_get(0)?;
        if api.deployment_catalog(&tx).await? != expected {
            return Err(Error::Protection);
        }
        tx.commit().await?;
        self.index_step = Step::Attempted;
        self.client.batch_execute(&sql).await?;
        Ok(())
    }
}

fn index_sql(schema: &str, table: &str, column: &str, name: &str) -> Result<String> {
    let suffix = name.strip_prefix("__nowui_i_").ok_or(Error::Plan)?;
    if suffix.len() != 48
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(Error::Plan);
    }
    Ok(format!(
        "CREATE INDEX CONCURRENTLY {} ON {}.{} USING btree ({})",
        quote(name),
        quote(schema),
        quote(table),
        quote(column)
    ))
}

fn source<'a>(
    models: &'a [Model],
    model_id: &str,
    field_id: &str,
) -> Result<(&'a Model, &'a Field)> {
    let model = models
        .iter()
        .find(|m| m.id == model_id)
        .ok_or(Error::Plan)?;
    let field = model
        .fields
        .iter()
        .find(|f| f.id == field_id)
        .ok_or(Error::Plan)?;
    if field.kind != FieldKind::Reference
        || field.nullable
        || field.references.is_none()
        || model.indexes.iter().chain(&model.unique).any(|g| {
            g.predicate.is_none()
                && g.fields
                    .first()
                    .is_some_and(|member| member.field_id == field_id)
        })
    {
        return Err(Error::Plan);
    }
    Ok((model, field))
}

impl Api {
    /// 独立执行器已在此独占事务内核准实际索引身份与持久尝试。只发布该索引的增量。
    pub async fn refresh_index(
        &self,
        tx: &Transaction<'_>,
        before: &Report,
        next_plan: &ApiPlan,
        model_id: &str,
        field_id: &str,
    ) -> Result<Report> {
        let (locked, next) = self.deployment_target(tx, before, next_plan, true).await?;
        check_lock(tx.client()).await?;
        let (model, field) = source(&self.plan.models, model_id, field_id)?;
        let mut retained = next.plan.models.clone();
        let table = retained
            .iter_mut()
            .find(|m| m.id == model_id)
            .ok_or(Error::Plan)?;
        let added = table.indexes.pop().ok_or(Error::Plan)?;
        if added.predicate.is_some()
            || added.fields.len() != 1
            || added.fields[0].field_id != field_id
            || retained != self.plan.models
            || next.plan.operations != self.plan.operations
        {
            return Err(Error::Plan);
        }
        let actual = next.deployment_catalog(tx).await?;
        check_delta(&locked.objects, &actual, &model.table, &field.column)?;
        next.publish(tx, before, locked, actual).await
    }
}

// 目录查询只将有效、可用、键序可核实的普通索引列入 indexKeys。
// 追加一项以外的差异（含 INCLUDE、重复和额外索引）都不能进入部署记录。
fn check_delta(old: &Value, new: &Value, table: &str, column: &str) -> Result<()> {
    let mut retained = new.clone();
    let keys = retained[table]["indexKeys"]
        .as_array_mut()
        .ok_or(Error::Protection)?;
    let added = serde_json::json!([column]);
    let position = keys
        .iter()
        .position(|k| k == &added)
        .ok_or(Error::Protection)?;
    keys.remove(position);
    if keys.contains(&added) || &retained != old {
        return Err(Error::Protection);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn one_qualified_statement_with_a_bounded_name() {
        let name = format!("__nowui_i_{}", "a1".repeat(24));
        assert_eq!(
            index_sql("s", "t", "k", &name).unwrap(),
            format!(r#"CREATE INDEX CONCURRENTLY "{name}" ON "s"."t" USING btree ("k")"#)
        );
        for bad in [
            name.to_uppercase(),
            name.replace('a', "g"),
            name[1..].into(),
            format!("{name}0"),
            name[..name.len() - 1].into(),
        ] {
            assert_eq!(index_sql("s", "t", "k", &bad), Err(Error::Plan));
        }
    }
    #[test]
    fn only_the_approved_key_can_be_added() {
        let old = json!({"t":{"indexKeys":[["b","c"]],"oid":1}});
        let new = json!({"t":{"indexKeys":[["a"],["b","c"]],"oid":1}});
        assert_eq!(check_delta(&old, &new, "t", "a"), Ok(()));
        for incorrect in [
            old.clone(),
            json!({"t":{"indexKeys":[["a"]],"oid":1}}),
            json!({"t":{"indexKeys":[["a"],["b","c"]],"oid":2}}),
            json!({"t":{"indexKeys":[["a"],["b","c"]],"oid":1,"extraIndex":true}}),
            json!({"t":{"indexKeys":[["a"],["a"],["b","c"]],"oid":1}}),
        ] {
            assert_eq!(
                check_delta(&old, &incorrect, "t", "a"),
                Err(Error::Protection)
            );
        }
    }
}
