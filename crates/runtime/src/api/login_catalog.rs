use super::{Error, Result};
use serde_json::Value;
use std::collections::BTreeMap;
use tokio_postgres::Transaction;

pub(super) async fn fingerprint(
    tables: &[&str],
    tx: &Transaction<'_>,
    user: &str,
) -> Result<String> {
    let mut facts = BTreeMap::new();
    for row in tx
        .query(include_str!("catalog.sql"), &[&tables, &user, &true])
        .await?
    {
        let name: String = row.try_get(0)?;
        let item: Value = row.try_get(1)?;
        if item["kind"] != "r"
            || item["persistence"] != "p"
            || item["partition"] != false
            || item["policies"] != false
            || item["permissions"][1] != true
            || item["validated"] != true
            || !item["triggers"].is_null()
        {
            return Err(Error::Protection);
        }
        facts.insert(name, item);
    }
    if facts.len() != tables.len() {
        return Err(Error::Protection);
    }
    nowui_ir::digest(&facts).map_err(|_| Error::Protection)
}
