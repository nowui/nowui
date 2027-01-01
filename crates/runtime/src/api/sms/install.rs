use super::*;
use crate::api::db::Lease;
use crate::api::login_catalog::fingerprint;
use nowui_ir::ApiPlan;
use tokio_postgres::Transaction;

const TABLES: [&str; 4] = [
    "login_binding",
    "login_delivery",
    "login_attempt",
    "login_session",
];

impl<A: SmsAuthority> Sms<A> {
    /// 只初始化独立空模式。绑定来自已核准的 IAM 快照，不接受号码和验证材料。
    pub async fn initialize(
        plan: &mut ApiPlan,
        scope: Scope,
        authority: A,
        policy: Policy,
        bindings: &[Binding],
        database: Database,
        owner: Database,
    ) -> Result<Self> {
        let auth = BoundAuthentication::bind(plan, scope, authority).map_err(|_| Error::Plan)?;
        policy.validate()?;
        if bindings.is_empty()
            || bindings.len() > super::super::input::MAX_ITEMS
            || bindings.iter().any(|b| !b.valid())
        {
            return Err(Error::Input);
        }
        let (pool, target) = database.pool()?;
        let check = Lease::acquire(&pool).await?;
        target.verify(check.shared()).await?;
        check.release();

        let mut client = owner.owner(&target).await?;
        let tx = client.transaction().await?;
        target.verify_owner(tx.client(), owner.user()).await?;
        let role = nowui_ir::quote_identifier(&target.user);
        tx.batch_execute(&include_str!("tables.sql").replace("{role}", &role))
            .await?;
        let keys: Vec<_> = bindings.iter().map(|b| b.target).collect();
        let subjects: Vec<_> = bindings.iter().map(|b| b.subject).collect();
        let revisions: Vec<_> = bindings.iter().map(|b| b.revision).collect();
        let count = tx
            .execute(
                "INSERT INTO login_binding (target,subject,revision)
                SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::uuid[])",
                &[&keys, &subjects, &revisions],
            )
            .await?;
        if count != bindings.len() as u64 {
            return Err(Error::Database);
        }
        let catalog = fingerprint(&TABLES, &tx, &target.user).await?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        Ok(Self {
            auth,
            policy,
            pool,
            target,
            catalog,
        })
    }

    pub(super) async fn check(&self, tx: &Transaction<'_>) -> Result<()> {
        tx.batch_execute("LOCK TABLE login_binding, login_delivery, login_attempt, login_session IN ACCESS SHARE MODE").await?;
        self.target.verify(tx.client()).await?;
        if fingerprint(&TABLES, tx, &self.target.user).await? != self.catalog {
            return Err(Error::Protection);
        }
        Ok(())
    }
}
