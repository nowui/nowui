use super::*;
use crate::api::login_catalog::fingerprint;
use nowui_ir::ApiPlan;

const TABLES: [&str; 4] = [
    "password_device",
    "password_account",
    "password_attempt",
    "password_session",
];

impl<A: LoginAuthority> PasswordLogin<A> {
    /// 仅由独立所有者在新空模式内初始化。凭据来自同一批准域的受信快照。
    pub async fn initialize(
        plan: &mut ApiPlan,
        scope: Scope,
        authority: A,
        policy: Policy,
        seeds: &[Seed],
        database: Database,
        owner: Database,
    ) -> Result<Self> {
        let auth = BoundAuthentication::bind(plan, scope, authority).map_err(|_| Error::Plan)?;
        if policy.failures == 0
            || policy.failures > policy.attempts
            || seeds.is_empty()
            || seeds.len() > crate::api::input::MAX_ITEMS
            || seeds.iter().any(|s| {
                s.account_revision.is_nil()
                    || s.credential.record_version().is_none_or(|v| {
                        v.identity.scope != scope || !policy.passwords.accepts_record(v)
                    })
            })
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
        storage::insert(&tx, seeds).await?;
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
        tx.batch_execute("LOCK TABLE password_device,password_account,password_attempt,password_session IN ACCESS SHARE MODE").await?;
        self.target.verify(tx.client()).await?;
        if fingerprint(&TABLES, tx, &self.target.user).await? != self.catalog {
            return Err(Error::Protection);
        }
        Ok(())
    }
}
