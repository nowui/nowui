use super::{Api, Error, Result};
use tokio_postgres::Transaction;

/// 由独立宿主核准。数量只是附加对照，不证明不存在恢复缺口或旧执行者。
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReceiptHistory {
    epoch: String,
    installation_id: String,
    terminal_count: i64,
    executors_stopped: bool,
    history_complete: bool,
}
impl ReceiptHistory {
    pub fn approved(&self, baseline: bool) -> bool {
        self.executors_stopped
            && self.history_complete
            && nowui_ir::uuid_v4(&self.epoch)
            && self.installation_id.len() == 64
            && self
                .installation_id
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            && self.terminal_count >= 0
            && (!baseline || self.terminal_count == 0)
    }
}

impl Api {
    /// 仅用于独立执行器。须在部署事务开始与提交前分别核对，不向核验报告写入历史内容。
    pub async fn check_receipt_history(
        &self,
        tx: &Transaction<'_>,
        history: &ReceiptHistory,
    ) -> Result<()> {
        if !history.approved(false)
            || self.receipt_installation(tx).await? != history.installation_id
        {
            return Err(Error::Protection);
        }
        let valid: bool = tx.query_one(
            "SELECT (SELECT count(*)=1 AND bool_and(epoch::text=$1
                AND relation='__nowui_receipts'::regclass AND storage=pg_relation_filenode(relation))
                FROM ONLY __nowui_receipt_origin)
              AND (SELECT count(*)=$2 AND count(*) FILTER(WHERE state IN ('committed','terminated'))=$2
                   FROM ONLY __nowui_receipts)
              AND NOT EXISTS (SELECT FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
                  AND relation IN ('__nowui_receipts'::regclass,'__nowui_receipt_origin'::regclass,'__nowui_build'::regclass)
                  AND pid IS DISTINCT FROM pg_backend_pid())
              AND (SELECT count(DISTINCT relation)=3 FROM pg_locks WHERE pid=pg_backend_pid()
                  AND granted AND mode='AccessExclusiveLock' AND relation IN
                  ('__nowui_receipts'::regclass,'__nowui_receipt_origin'::regclass,'__nowui_build'::regclass))",
            &[&history.epoch, &history.terminal_count],
        ).await?.try_get(0)?;
        if !valid {
            return Err(Error::Protection);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn independent_history_proof_is_required_even_for_empty_history() {
        let original = json!({
            "epoch":uuid::Uuid::new_v4().to_string(),"installationId":"a".repeat(64),
            "terminalCount":0,"executorsStopped":true,"historyComplete":true
        });
        let check =
            |v, empty| serde_json::from_value::<ReceiptHistory>(v).is_ok_and(|h| h.approved(empty));
        assert!(check(original.clone(), true));
        for (k, v) in [
            ("epoch", json!("")),
            ("installationId", json!("x".repeat(64))),
            ("terminalCount", json!(-1)),
            ("executorsStopped", json!(false)),
            ("historyComplete", json!(false)),
        ] {
            let mut bad = original.clone();
            bad[k] = v;
            assert!(!check(bad.clone(), false));
            bad.as_object_mut().unwrap().remove(k);
            assert!(!check(bad, false));
        }
        let mut present = original;
        present["terminalCount"] = json!(1);
        assert!(!check(present.clone(), true));
        assert!(check(present, false));
    }
}
