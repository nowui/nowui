//! 只处理已选登录渠道的一次投递。号码、正文和发送材料由受信提供方保管。
use super::*;
use crate::api::capacity::{Deadline, WORK_LIMIT};
use crate::security::authentication::Approval;

mod receipt;
pub use receipt::{Event, ReceiptAuthority, Status};

/// 不可复用的绑定修订固定环境、协议、模板版本和凭据引用。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Destination {
    pub provider: Uuid,
    pub binding: Uuid,
    pub template: Uuid,
}

impl Destination {
    pub(in crate::api) fn valid(self) -> bool {
        !self.provider.is_nil() && !self.binding.is_nil() && !self.template.is_nil()
    }
}

/// 交给受信渠道的一次引用。不得复制为另一任务或用新目的方再次外发。
pub struct Dispatch {
    pub destination: Destination,
    pub verification: Uuid,
    pub attempt: Uuid,
    pub binding: Binding,
    pub material: Uuid,
    pub expires_at: SystemTime,
}

pub trait Routing: SmsAuthority {
    /// 独立核实当前环境、域、登录用途和目标的有效合同。
    fn destination(&self, binding: Binding) -> security::Result<Destination>;
}

/// 两种结果都已占用原尝试。核对回执前不能从渠道调用的返回值推断已送达。
#[derive(Debug, PartialEq, Eq)]
pub enum Handoff {
    Withheld,
    AwaitingReceipt,
}

pub trait Sender: Routing {
    /// 须在占用尝试前确认本次渠道仍可用，额度可用且只发往原有效目标。
    fn available(&self, item: &Dispatch) -> bool;
    /// 实发前原子核销额度并复查有效申请、受众、用途和截止。所有层合计至多一次。
    /// 外部结果只按原尝试经独立凭据核对，函数返回不证明对端接收。
    fn send(&self, item: Dispatch) -> impl Future<Output = ()> + Send;
}

impl<A: Routing> Sms<A> {
    pub(super) fn destination(&self, b: Binding) -> Result<Destination> {
        self.auth
            .authority
            .destination(b)
            .ok()
            .filter(|d| self.routes.get(&b.revision) == Some(d))
            .ok_or(Error::Forbidden)
    }
}

impl<A: Sender> Sms<A> {
    fn eligible(&self, proof: &VerifiedRequest, item: &Dispatch) -> Result<()> {
        self.validate(self.auth.approval.roots.send_code, proof)?;
        if !self.auth.authority.current_binding(item.binding)
            || self.destination(item.binding)? != item.destination
            || !self.auth.authority.available(item)
            || self.target.changed()
            || item.expires_at <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    /// 登记提交确认并归还连接后才调用渠道。只报告是否交给渠道。
    /// 超时、失联或撤权均不能释放已登记的尝试。重启后只核对原记录。
    pub async fn deliver(&self, request: A::Request) -> Result<Handoff> {
        let _permit = capacity::admit(&capacity::process().background, 0)?;
        let stop = tokio::time::Instant::now() + WORK_LIMIT;
        let end = SystemTime::now() + WORK_LIMIT;
        let (proof, id) = self
            .auth
            .authority
            .pending(request)
            .map_err(|_| Error::Forbidden)?;
        let root = self.auth.approval.roots.send_code;
        self.validate(root, &proof)?;
        let item = Deadline::run_until(Some(stop), async |deadline| {
            self.reserve(id, &proof, end, deadline).await
        })
        .await?;
        if self.eligible(&proof, &item).is_err() {
            return Ok(Handoff::Withheld);
        }
        let left = item
            .expires_at
            .duration_since(SystemTime::now())
            .unwrap_or_default();
        let remaining = left.min(stop.saturating_duration_since(tokio::time::Instant::now()));
        if remaining.is_zero() {
            return Ok(Handoff::Withheld);
        }
        let _ = tokio::time::timeout(remaining, self.auth.authority.send(item)).await;
        Ok(Handoff::AwaitingReceipt)
    }

    async fn reserve(
        &self,
        id: Uuid,
        proof: &VerifiedRequest,
        end: SystemTime,
        deadline: &mut Deadline,
    ) -> Result<Dispatch> {
        let mut lease = self.acquire().await?;
        let tx = lease.client().transaction().await?;
        self.check(&tx).await?;
        let (binding, material, expires) = self.active(&tx, id).await?;
        let destination = self.destination(binding)?;
        let attempt = Uuid::new_v4();
        let item = Dispatch {
            destination,
            verification: id,
            attempt,
            binding,
            material,
            expires_at: expires
                .min(end)
                .min(proof.expires_at)
                .min(self.auth.approval.expires_at),
        };
        self.eligible(proof, &item)?;
        let changed = tx
            .execute(
                "UPDATE login_delivery SET delivery_attempt=$2,reserved_at=clock_timestamp()
                 WHERE verification=$1 AND delivery_attempt IS NULL AND expires_at>clock_timestamp()
                   AND provider=$3 AND binding=$4 AND template=$5",
                &[
                    &id,
                    &attempt,
                    &destination.provider,
                    &destination.binding,
                    &destination.template,
                ],
            )
            .await?;
        if changed != 1 {
            return Err(Error::Conflict);
        }
        self.eligible(proof, &item)?;
        deadline.dispatch()?;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        lease.release();
        Ok(item)
    }
}
