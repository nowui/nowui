use super::*;
use sha2::{Digest, Sha256};
use tokio_postgres::Transaction;

/// 申请只在取得可靠的渠道回执后才有此状态。到达设备也不等于用户已读。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Accepted,
    Delivered,
    Failed,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Delivered => "delivered",
            Self::Failed => "failed",
        }
    }

    pub(in crate::api) fn parse(value: &str) -> Result<Self> {
        match value {
            "accepted" => Ok(Self::Accepted),
            "delivered" => Ok(Self::Delivered),
            "failed" => Ok(Self::Failed),
            _ => Err(Error::Protection),
        }
    }

    fn advance(self, next: Self) -> Result<Self> {
        match (self, next) {
            (Self::Accepted, _) => Ok(next),
            (_, Self::Accepted) => Ok(self),
            _ if self == next => Ok(self),
            _ => Err(Error::Conflict),
        }
    }
}

/// 只接可靠事件号和可追溯到原投递的状态。目标、用途及接收范围由受信入口决定。
pub struct Event {
    pub id: Uuid,
    pub verification: Uuid,
    pub attempt: Uuid,
    pub status: Status,
}

pub trait ReceiptAuthority: SmsAuthority {
    /// 按固定路由验证原始字节、必要头部、时效与接收范围。逐请求记录核验结论，不保留原文。
    fn verify_receipt(
        &self,
        approval: &Approval,
        headers: &[u8],
        body: &[u8],
    ) -> security::Result<(Destination, SystemTime)>;
    fn decode_receipt(&self, source: Destination, body: &[u8]) -> security::Result<Event>;
    /// 重查该事件回到原绑定的资格。停用后可独立授权存量核对，不能借此发送。
    fn allows_receipt(&self, approval: &Approval, source: Destination, event: &Event) -> bool;
}

impl<A: ReceiptAuthority> Sms<A> {
    /// 提交成功才返回已核实的状态。回执只更新原申请，不能修改验证资格。
    pub async fn receipt(&self, headers: &[u8], body: &[u8]) -> Result<Status> {
        if headers.len() > 16 * 1024
            || body.is_empty()
            || body.len() > crate::api::MAX_REQUEST_BYTES
        {
            return Err(Error::Limit);
        }
        let _reservation =
            capacity::admit(&capacity::process().recovery, headers.len() + body.len())?;
        Deadline::run(async |deadline| self.apply_receipt(headers, body, deadline).await).await
    }

    async fn apply_receipt(
        &self,
        headers: &[u8],
        body: &[u8],
        deadline: &mut Deadline,
    ) -> Result<Status> {
        let auth = &self.auth.authority;
        let approval = &self.auth.approval;
        let (source, expires) = auth
            .verify_receipt(approval, headers, body)
            .map_err(|_| Error::Forbidden)?;
        if !source.valid()
            || !self.routes.values().any(|route| *route == source)
            || auth.current(approval.scope.application).as_ref().ok() != Some(approval)
            || expires.min(approval.expires_at) <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        let event = auth
            .decode_receipt(source, body)
            .map_err(|_| Error::Input)?;
        if event.id.is_nil() || event.attempt.is_nil() || event.verification.is_nil() {
            return Err(Error::Input);
        }
        let check = || {
            if self.target.changed()
                || !auth.allows_receipt(approval, source, &event)
                || auth.current(approval.scope.application).as_ref().ok() != Some(approval)
                || expires.min(approval.expires_at) <= SystemTime::now()
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        };
        check()?;
        let digest = Sha256::digest(body);
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let row = tx
            .query_opt(
                "SELECT status FROM login_delivery
                 WHERE verification=$1 AND delivery_attempt=$2
                 AND provider=$3 AND binding=$4 AND template=$5 FOR UPDATE",
                &[
                    &event.verification,
                    &event.attempt,
                    &source.provider,
                    &source.binding,
                    &source.template,
                ],
            )
            .await?
            .ok_or(Error::Forbidden)?;
        check()?;
        let previous = row
            .try_get::<_, Option<&str>>(0)?
            .map(Status::parse)
            .transpose()?;
        let status = match previous {
            Some(old) => old.advance(event.status)?,
            None => event.status,
        };
        record(&tx, source.provider, &event, digest.as_slice()).await?;
        if previous != Some(status) {
            let count = tx
                .execute(
                    "UPDATE login_delivery SET status=$2 WHERE delivery_attempt=$1",
                    &[&event.attempt, &status.name()],
                )
                .await?;
            if count != 1 {
                return Err(Error::Protection);
            }
        }
        check()?;
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        check()?;
        Ok(status)
    }
}

// 原事件重投必须匹配同一来源、原尝试、状态及原文。不同事件可指向同一次状态变化。
async fn record(tx: &Transaction<'_>, provider: Uuid, event: &Event, digest: &[u8]) -> Result<()> {
    let args: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        &provider,
        &event.id,
        &event.attempt,
        &digest,
        &event.status.name(),
    ];
    let added = tx
        .execute(
            "INSERT INTO login_delivery_event(provider,event,attempt,digest,status)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (provider,event) DO NOTHING",
            args,
        )
        .await?;
    if added == 0
        && tx
            .query_opt(
                "SELECT 1 FROM login_delivery_event
                 WHERE provider=$1 AND event=$2 AND attempt=$3 AND digest=$4 AND status=$5",
                args,
            )
            .await?
            .is_none()
    {
        return Err(Error::Conflict);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Status::*, *};

    #[test]
    fn later_acceptance_does_not_replace_the_final_result() {
        for terminal in [Delivered, Failed] {
            assert_eq!(Accepted.advance(terminal), Ok(terminal));
            assert_eq!(terminal.advance(Accepted), Ok(terminal));
            assert_eq!(terminal.advance(terminal), Ok(terminal));
        }
        assert_eq!(Delivered.advance(Failed), Err(Error::Conflict));
        assert_eq!(Failed.advance(Delivered), Err(Error::Conflict));
    }
}
