use super::*;
use crate::api::capacity;
use crate::security::authentication::session::Outcome;
use tokio_postgres::Transaction;

/// 一次受理只创建一份处理权。提供方验证在归还连接后进行。
pub struct Work {
    target: Arc<Target>,
    login: Login,
    owner: Uuid,
    binding: Binding,
    material: Uuid,
    expires_at: SystemTime,
}

impl Work {
    pub fn login(&self) -> Login {
        self.login
    }
    pub fn binding(&self) -> Binding {
        self.binding
    }
    pub fn material(&self) -> Uuid {
        self.material
    }
    pub fn expires_at(&self) -> SystemTime {
        self.expires_at
    }
}

impl<A: SmsAuthority> BoundAuthentication<A> {
    pub(in crate::api) fn check_sms(
        &self,
        request: A::Request,
        purpose: Purpose,
    ) -> Result<(VerifiedRequest, Login)> {
        let (proof, login) = self
            .authority
            .login(request, purpose)
            .map_err(|_| Error::Forbidden)?;
        self.validate(Intent::LoginWithSms, &proof)
            .map_err(|_| Error::Forbidden)?;
        if [
            login.verification,
            login.action,
            login.attempt,
            login.device,
            login.proof,
        ]
        .iter()
        .any(Uuid::is_nil)
        {
            return Err(Error::Forbidden);
        }
        Ok((proof, login))
    }
}

impl<A: SmsAuthority> Sms<A> {
    // 先按固定目标锁定绑定，再重取当前时间与修订。重发、停用和并发消费共用这把锁。
    pub(super) async fn active(
        &self,
        tx: &Transaction<'_>,
        verification: Uuid,
    ) -> Result<(Binding, Uuid, SystemTime)> {
        tx.query_opt(
            "SELECT 1 FROM login_binding WHERE target=
            (SELECT target FROM login_delivery WHERE verification=$1) FOR UPDATE",
            &[&verification],
        )
        .await?
        .ok_or(Error::Forbidden)?;
        let row = tx
            .query_opt(
                "SELECT b.target, b.subject, b.revision, d.material, d.expires_at
            FROM login_binding b JOIN login_delivery d USING(target,subject,revision)
            WHERE d.verification=$1 AND b.active=d.verification
              AND b.failures<$2 AND d.expires_at>clock_timestamp()",
                &[&verification, &i32::from(self.policy.failures)],
            )
            .await?
            .ok_or(Error::Forbidden)?;
        let binding = Binding {
            target: row.try_get(0)?,
            subject: row.try_get(1)?,
            revision: row.try_get(2)?,
        };
        if !self.auth.authority.current_binding(binding) {
            return Err(Error::Forbidden);
        }
        Ok((binding, row.try_get(3)?, row.try_get(4)?))
    }
}

impl<A: super::delivery::Routing> Sms<A> {
    /// 只核当前申请是否仍待发，不交付引用，不确认发送。实际投递前仍须核验。
    pub async fn pending(&self, request: A::Request) -> Result<()> {
        let _permit = capacity::admit(&capacity::process().recovery, 0)?;
        capacity::read(self.pending_once(request)).await
    }

    async fn pending_once(&self, request: A::Request) -> Result<()> {
        let (proof, id) = self
            .auth
            .authority
            .pending(request)
            .map_err(|_| Error::Forbidden)?;
        self.validate(Intent::SendLoginCode, &proof)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let (binding, _, end) = self.active(&tx, id).await?;
        let route = self.destination(binding)?;
        if tx
            .query_opt(
                "SELECT 1 FROM login_delivery WHERE verification=$1 AND delivery_attempt IS NULL
                 AND provider=$2 AND binding=$3 AND template=$4",
                &[&id, &route.provider, &route.binding, &route.template],
            )
            .await?
            .is_none()
        {
            return Err(Error::Conflict);
        }
        tx.commit().await?;
        lease.release();
        if self.destination(binding)? != route
            || !self.auth.authority.current_binding(binding)
            || end <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        self.validate(Intent::SendLoginCode, &proof)
    }
}

impl<A: SmsAuthority> Sms<A> {
    pub async fn start(&self, request: A::Request) -> Result<Work> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| self.start_once(request, deadline).await).await
    }

    async fn start_once(
        &self,
        request: A::Request,
        deadline: &mut capacity::Deadline,
    ) -> Result<Work> {
        let (proof, login) = self.auth.check_sms(request, Purpose::Start)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let (binding, material, end) = self.active(&tx, login.verification).await?;
        let expires_at = end.min(proof.expires_at).min(self.auth.approval.expires_at);
        let changed = tx
            .execute(
                "UPDATE login_binding SET admitted=admitted+1
            WHERE target=$1 AND admitted<$2",
                &[&binding.target, &i32::from(self.policy.attempts)],
            )
            .await?;
        if changed != 1 {
            return Err(Error::Forbidden);
        }
        let owner = Uuid::new_v4();
        let n = tx
            .execute(
                "INSERT INTO login_attempt
            (attempt,action,verification,device,proof,owner,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
                &[
                    &login.attempt,
                    &login.action,
                    &login.verification,
                    &login.device,
                    &login.proof,
                    &owner,
                    &expires_at,
                ],
            )
            .await?;
        if n != 1 {
            return Err(Error::Forbidden);
        }
        let current = || {
            self.validate(Intent::LoginWithSms, &proof)?;
            if !self.auth.authority.current_binding(binding)
                || expires_at <= SystemTime::now()
                || self.target.changed()
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        };
        current()?;
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        // 保留受理事实。交接前失效时不向提供方交付材料引用。
        current()?;
        Ok(Work {
            target: self.target.clone(),
            login,
            owner,
            binding,
            material,
            expires_at,
        })
    }

    /// 只有受信提供方确认的错误才累计失败。成功消费与本次内部会话、尝试终态在同一事务。
    pub async fn decide(
        &self,
        request: A::Request,
        work: Work,
        decision: A::Decision,
        session_end: SystemTime,
    ) -> Result<Outcome> {
        let _permit = capacity::admit(&capacity::process().online, 0)?;
        capacity::Deadline::run(async |deadline| {
            self.decide_once(request, work, decision, session_end, deadline)
                .await
        })
        .await
    }

    async fn decide_once(
        &self,
        request: A::Request,
        work: Work,
        decision: A::Decision,
        session_end: SystemTime,
        deadline: &mut capacity::Deadline,
    ) -> Result<Outcome> {
        let (proof, login) = self.auth.check_sms(request, Purpose::Decide)?;
        if !Arc::ptr_eq(&self.target, &work.target)
            || login != work.login
            || work.expires_at <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        let matched = self
            .auth
            .authority
            .confirm(&work, decision)
            .map_err(|_| Error::Protection)?;
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let (binding, material, _) = self.active(&tx, login.verification).await?;
        if work.binding != binding || work.material != material {
            return Err(Error::Forbidden);
        }
        let changed = tx
            .execute(
                "UPDATE login_attempt SET decided_at=clock_timestamp(),matched=$1
            WHERE attempt=$2 AND owner=$3 AND matched IS NULL AND expires_at>clock_timestamp()",
                &[&matched, &login.attempt, &work.owner],
            )
            .await?;
        if changed != 1 {
            return Err(Error::Forbidden);
        }
        let end = session_end.min(self.auth.approval.expires_at);
        let outcome = if matched {
            let count = tx
                .execute(
                    "UPDATE login_binding SET active=NULL WHERE target=$1 AND active=$2",
                    &[&binding.target, &login.verification],
                )
                .await?;
            if count != 1 {
                return Err(Error::Forbidden);
            }
            let family = Uuid::new_v4();
            let generation = Uuid::new_v4();
            let sql = "INSERT INTO login_session
                    (verification,attempt,family,generation,expires_at)
                    SELECT $1,$2,$3,$4,$5::timestamptz WHERE $5>clock_timestamp()";
            let issued = tx
                .execute(
                    sql,
                    &[
                        &login.verification,
                        &login.attempt,
                        &family,
                        &generation,
                        &end,
                    ],
                )
                .await?;
            if issued != 1 {
                return Err(Error::Forbidden);
            }
            Outcome::Committed
        } else {
            tx.execute(
                "UPDATE login_binding SET failures=failures+1 WHERE target=$1",
                &[&binding.target],
            )
            .await?;
            Outcome::Rejected
        };
        self.validate(Intent::LoginWithSms, &proof)?;
        if work.expires_at <= SystemTime::now()
            || !self.auth.authority.current_binding(binding)
            || matched && end <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        Ok(outcome)
    }

    /// 只核原尝试的提交事实。缺记录为未知，查到提交也不代表设备完成接管。
    pub async fn inspect(&self, request: A::Request) -> Result<Option<Outcome>> {
        let _permit = capacity::admit(&capacity::process().recovery, 0)?;
        capacity::read(self.inspect_once(request)).await
    }

    async fn inspect_once(&self, request: A::Request) -> Result<Option<Outcome>> {
        let (proof, l) = self.auth.check_sms(request, Purpose::Inspect)?;
        let mut lease = self.acquire().await?;
        let tx = lease
            .client()
            .build_transaction()
            .read_only(true)
            .start()
            .await?;
        self.check(&tx).await?;
        let outcome = lookup(&tx, &l).await?;
        tx.commit().await?;
        lease.release();
        self.validate(Intent::LoginWithSms, &proof)?;
        Ok(outcome)
    }
}

pub(in crate::api) async fn lookup(tx: &Transaction<'_>, l: &Login) -> Result<Option<Outcome>> {
    let row = tx
        .query_opt(
            "SELECT a.matched, s.attempt IS NOT NULL
         FROM login_attempt a LEFT JOIN login_session s USING(attempt,verification)
         WHERE a.attempt=$1 AND a.action=$2 AND a.device=$3 AND a.proof=$4 AND a.verification=$5",
            &[&l.attempt, &l.action, &l.device, &l.proof, &l.verification],
        )
        .await?;
    let Some(row) = row else { return Ok(None) };
    match (
        row.try_get::<_, Option<bool>>(0)?,
        row.try_get::<_, bool>(1)?,
    ) {
        (None, false) => Ok(Some(Outcome::Pending)),
        (Some(false), false) => Ok(Some(Outcome::Rejected)),
        (Some(true), true) => Ok(Some(Outcome::Committed)),
        _ => Err(Error::Protection),
    }
}
