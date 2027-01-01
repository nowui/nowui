//! 仅供独立执行器核验既有部署。锁和快照限于返回的事务，不证明所有外部写者已隔离。
use super::{Api, Database, Error, Report, Result, collection, db::Lease};
use nowui_ir::quote_identifier as quote;
use tokio_postgres::{Client, IsolationLevel, Transaction};

pub struct MigrationOwner<'a> {
    api: &'a Api,
    client: Client,
    owner: String,
}

fn lock_sql(schema: &str, tables: &[&str]) -> String {
    let schema = quote(schema);
    let mut names: Vec<_> = tables
        .iter()
        .map(|name| format!("ONLY {schema}.{}", quote(name)))
        .collect();
    names.sort();
    format!("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE", names.join(", "))
}

impl Api {
    /// 普通连接先证明实际写入环境。所有者只用于其独立事务，不借用在线准入。
    pub async fn migration_owner(
        &self,
        owner: &Database,
        expected_target: &str,
    ) -> Result<MigrationOwner<'_>> {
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
        })
    }
}

impl MigrationOwner<'_> {
    /// 先锁后取快照。上层需要在同一事务继续核对批准、迁移账本并决定提交或回滚。
    pub async fn verify_locked(&mut self) -> Result<(Transaction<'_>, Report)> {
        let api = self.api;
        let mut tables = vec!["__nowui_build"];
        tables.extend(api.plan.models.iter().map(|m| m.table.as_str()));
        if api.collection_version.is_some() {
            tables.push(collection::TABLE);
        }
        let tx = self
            .client
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .start()
            .await?;
        tx.batch_execute(&lock_sql(&api.target.schema, &tables))
            .await?;
        api.target
            .verify_owner_target(tx.client(), &self.owner, false)
            .await?;
        // 不从同名表、视图、继承或分区推断覆盖。执行账号不得改写部署依据。
        let valid: bool = tx
            .query_one(
                "SELECT count(*) = cardinality($1::text[]) AND bool_and(
                c.relowner = n.nspowner AND c.relkind = 'r' AND c.relpersistence = 'p'
                AND NOT (c.relispartition OR c.relhassubclass OR c.relrowsecurity OR c.relhasrules)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locks_are_qualified_and_ordered_without_implicit_descendants() {
        let sql = lock_sql("nu_schema", &["z", "__nowui_build", "a"]);
        assert_eq!(
            sql,
            r#"LOCK TABLE ONLY "nu_schema"."__nowui_build", ONLY "nu_schema"."a", ONLY "nu_schema"."z" IN ACCESS EXCLUSIVE MODE"#
        );
    }
}
