use super::{Error, Result, capacity::Deadline};

/// 持有至提交确认。未知或取消时，宿主须封住原提交范围，禁止按失败重发。
pub trait CommitPermit: Send {
    fn uncertain(&mut self);
}

struct Pending<P: CommitPermit>(Option<P>);
impl<P: CommitPermit> Pending<P> {
    async fn confirm<E>(
        mut self,
        response: impl Future<Output = std::result::Result<(), E>>,
    ) -> Result<()> {
        response.await.map_err(|_| Error::CommitUnknown)?;
        self.0.take();
        Ok(())
    }
}

impl<P: CommitPermit> Drop for Pending<P> {
    fn drop(&mut self) {
        if let Some(p) = &mut self.0 {
            p.uncertain()
        }
    }
}

impl Deadline {
    pub(super) async fn commit_with(
        &mut self,
        tx: deadpool_postgres::Transaction<'_>,
        permit: impl CommitPermit,
    ) -> Result<()> {
        self.dispatch()?;
        Pending(Some(permit)).confirm(tx.commit()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Permit<'a>(&'a AtomicBool);
    impl CommitPermit for Permit<'_> {
        fn uncertain(&mut self) {
            self.0.store(true, Ordering::Release)
        }
    }
    #[tokio::test]
    async fn cancelled_or_lost_confirmation_stops_the_original_authority() {
        use std::future::ready;
        let unknown = AtomicBool::new(false);
        let pending = || Pending(Some(Permit(&unknown)));
        pending().confirm(ready(Ok::<_, ()>(()))).await.unwrap();
        assert!(!unknown.load(Ordering::Acquire));
        assert_eq!(
            pending().confirm(ready(Err(()))).await,
            Err(Error::CommitUnknown)
        );
        assert!(unknown.swap(false, Ordering::AcqRel));
        drop(pending());
        assert!(unknown.load(Ordering::Acquire));
    }
}
