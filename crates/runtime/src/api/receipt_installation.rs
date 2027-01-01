use super::{Api, Error, Result};
use serde_json::Value;
use tokio_postgres::Transaction;

pub(super) const TABLES: [&str; 2] = ["__nowui_receipt_origin", "__nowui_receipts"];

impl Api {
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
