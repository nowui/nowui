use super::{Error, Result, db::Target, login_session::Issuer};
use crate::security::authentication::Approval;
use serde_json::Value;
use std::collections::BTreeMap;
use tokio_postgres::Transaction;

impl Issuer {
    fn tables(self) -> [&'static str; 4] {
        match self {
            Self::Password => [
                "password_device",
                "password_account",
                "password_attempt",
                "password_session",
            ],
            Self::Sms => [
                "login_binding",
                "login_delivery",
                "login_attempt",
                "login_session",
            ],
        }
    }

    pub(super) async fn check(
        self,
        tx: &Transaction<'_>,
        target: &Target,
        approval: &Approval,
        expected: &str,
    ) -> Result<()> {
        // 表名仅取自上面的固定清单。先锁同组四张表，再核查写节点及安装原件。
        tx.batch_execute(&format!(
            "LOCK TABLE {} IN ACCESS SHARE MODE",
            self.tables().join(",")
        ))
        .await?;
        target.verify(tx.client()).await?;
        if self.fingerprint(tx, target, approval).await? != expected || target.changed() {
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub(super) async fn fingerprint(
        self,
        tx: &Transaction<'_>,
        target: &Target,
        approval: &Approval,
    ) -> Result<String> {
        let tables = self.tables();
        let user = &target.user;
        let mut facts = BTreeMap::new();
        for row in tx
            .query(
                include_str!("catalog.sql"),
                &[&tables.as_slice(), user, &true],
            )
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
            // 表定义相同也不能接受同名替换或重写过的物理存储。
            let file: u32 = row.try_get(2)?;
            if file == 0 {
                return Err(Error::Protection);
            }
            facts.insert(name, (file, item));
        }
        if facts.len() != tables.len() {
            return Err(Error::Protection);
        }
        let scope = approval.scope;
        let [source] = approval.sources.as_slice() else {
            return Err(Error::Plan);
        };
        nowui_ir::digest(&(
            target.observed()?,
            &facts,
            scope.environment.as_bytes(),
            scope.application.as_bytes(),
            scope.domain.as_bytes(),
            approval.project.as_bytes(),
            approval.build_id.as_slice(),
            approval.origin.as_bytes(),
            source.id.as_bytes(),
        ))
        .map_err(|_| Error::Protection)
    }
}
