use super::*;
use nowui_ir::ApiPlan;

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
        auth.approval
            .roots
            .operation(Intent::LoginWithPassword)
            .ok_or(Error::Plan)?;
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
        let catalog = Issuer::Password
            .fingerprint(&tx, &target, &auth.approval)
            .await?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        Ok(Self {
            auth,
            policy,
            pool,
            target,
            catalog,
        })
    }

    /// 仅在初始化提交已确认后，由可信宿主与独立历史代次一起保存。
    pub fn installation_id(&self) -> &str {
        &self.catalog
    }

    pub(super) async fn check(&self, tx: &Transaction<'_>) -> Result<()> {
        Issuer::Password
            .check(tx, &self.target, &self.auth.approval, &self.catalog)
            .await
    }
}
