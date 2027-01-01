use super::{Api, Error, Result};
use serde_json::Value;
use tokio_postgres::Transaction;

pub(super) const TABLES: [&str; 2] = ["__nowui_receipt_origin", "__nowui_receipts"];

impl Api {
    #[cfg(any(feature = "security-openssl", feature = "migration"))]
    pub(super) fn receipt_sql(&self, epoch: uuid::Uuid) -> String {
        use nowui_ir::quote_identifier as quote;
        include_str!("write/authorization/receipt/install.sql")
            .replace("@schema", &quote(&self.target.schema))
            .replace("@epoch", &epoch.to_string())
            .replace("@writer", &quote(&self.target.user))
    }

    // 同版函数须具备创建键保存和更新强制审计能力，不能沿用只接受旧提交动作的函数。
    #[cfg(any(feature = "security-openssl", feature = "migration"))]
    pub(super) async fn check_receipt_storage(
        &self,
        tx: &Transaction<'_>,
        epoch: uuid::Uuid,
    ) -> Result<()> {
        let ddl = self.receipt_sql(epoch);
        let body = ddl.split("$receipt$").nth(1).ok_or(Error::Plan)?;
        let valid: bool = tx.query_one(
            "SELECT (SELECT count(*)=4 FROM pg_attribute WHERE attrelid='__nowui_receipts'::regclass
                    AND NOT attisdropped AND attgenerated=''
                    AND ((attname='created_keys' AND atttypid='jsonb'::regtype)
                      OR (attname IN ('audit_trace','audit_revision') AND atttypid='uuid'::regtype)
                      OR (attname='audit_paths' AND atttypid='uuid[]'::regtype)))
             AND EXISTS (SELECT FROM pg_proc WHERE pronamespace=current_schema()::regnamespace
                    AND proname='__nowui_receipt' AND prosrc=$1)",
            &[&body],
        ).await?.try_get(0)?;
        if !valid {
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub(super) async fn receipt_installation(&self, tx: &Transaction<'_>) -> Result<String> {
        let meta: Value = tx
            .query_one(
                include_str!("receipt_installation.sql"),
                &[&self.target.user],
            )
            .await?
            .try_get(0)?;
        let mut catalog = std::collections::BTreeMap::new();
        for row in tx
            .query(
                include_str!("catalog.sql"),
                &[&&TABLES[..], &self.target.user, &true],
            )
            .await?
        {
            catalog.insert(row.try_get::<_, String>(0)?, row.try_get::<_, Value>(1)?);
        }
        if catalog.len() != TABLES.len() {
            return Err(Error::Protection);
        }
        nowui_ir::digest(&(meta, catalog)).map_err(|_| Error::Protection)
    }
}
