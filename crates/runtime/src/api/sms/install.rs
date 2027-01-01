use super::*;
use crate::api::db::Lease;
use nowui_ir::ApiPlan;
use tokio_postgres::Transaction;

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
    ) -> Result<Self>
    where
        A: delivery::Routing,
    {
        let auth = BoundAuthentication::bind(plan, scope, authority).map_err(|_| Error::Plan)?;
        auth.approval
            .roots
            .operation(Intent::LoginWithSms)
            .ok_or(Error::Plan)?;
        policy.validate()?;
        if bindings.is_empty()
            || bindings.len() > super::super::input::MAX_ITEMS
            || bindings.iter().any(|b| !b.valid())
        {
            return Err(Error::Input);
        }
        let mut routes = std::collections::BTreeMap::new();
        for &b in bindings {
            let route = auth
                .authority
                .destination(b)
                .map_err(|_| Error::Forbidden)?;
            if !route.valid() || routes.insert(b.revision, route).is_some() {
                return Err(Error::Plan);
            }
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
        let catalog = Issuer::Sms
            .fingerprint(&tx, &target, &auth.approval)
            .await?;
        for &b in bindings {
            let route = auth
                .authority
                .destination(b)
                .map_err(|_| Error::Forbidden)?;
            if !auth.authority.current_binding(b) || routes.get(&b.revision) != Some(&route) {
                return Err(Error::Forbidden);
            }
        }
        if auth.authority.current(scope.application).as_ref().ok() != Some(&auth.approval)
            || auth.approval.expires_at <= SystemTime::now()
            || target.changed()
        {
            return Err(Error::Forbidden);
        }
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        Ok(Self {
            auth,
            policy,
            routes,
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
        Issuer::Sms
            .check(tx, &self.target, &self.auth.approval, &self.catalog)
            .await
    }
}
