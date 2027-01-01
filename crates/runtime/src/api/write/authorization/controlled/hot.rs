//! 同一写库、同一进程的所有受控直接更新共用。本地占位不代替数据库行锁。
use super::{Error, Result, Target, Uuid};
use crate::api::{db::CONNECTIONS, input::MAX_ITEMS};
use std::{collections::HashSet, sync::Mutex};

type Row = (Uuid, Uuid, Uuid);

#[derive(Default)]
struct State {
    rows: HashSet<Row>,
}

#[derive(Default)]
pub(super) struct Gate(Mutex<State>);

impl Gate {
    pub(super) fn reserve(
        &self,
        model: &nowui_ir::Model,
        targets: &[Target],
    ) -> Result<Permit<'_>> {
        let module = Uuid::parse_str(&model.module_id).map_err(|_| Error::Plan)?;
        let table = Uuid::parse_str(&model.id).map_err(|_| Error::Plan)?;
        let rows = targets.iter().map(|t| (module, table, t.key)).collect();
        self.claim(rows)
    }

    fn claim(&self, mut rows: Vec<Row>) -> Result<Permit<'_>> {
        rows.sort_unstable();
        if rows.is_empty() || rows.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(Error::Input);
        }
        // 临界区只检查和更新本地集合。无论请求顺序如何，均不等待其他批次释放行。
        let mut state = self.0.lock().map_err(|_| Error::Protection)?;
        if state.rows.len() + rows.len() > MAX_ITEMS * CONNECTIONS
            || rows.iter().any(|row| state.rows.contains(row))
        {
            return Err(Error::Busy);
        }
        state.rows.extend(rows.iter().copied());
        Ok(Permit {
            gate: self,
            rows,
            pending: false,
        })
    }
}

pub(super) struct Permit<'a> {
    gate: &'a Gate,
    rows: Vec<Row>,
    pending: bool,
}

impl Permit<'_> {
    pub(super) fn dispatch(&mut self) {
        self.pending = true;
    }

    pub(super) fn confirmed(&mut self) {
        self.pending = false;
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        // 派发后等待中断或确认丢失时保留整批。连接丢弃、换代及超时均不能证明回滚。
        if !self.pending
            && let Ok(mut state) = self.gate.0.lock()
        {
            for row in &self.rows {
                state.rows.remove(row);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::Barrier;

    fn row(n: u128) -> Row {
        (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(n))
    }

    #[test]
    fn no_partial_reservation_or_cross_model_contention() {
        let gate = Gate::default();
        let mut held = gate.claim(vec![row(2)]).unwrap();
        held.dispatch();
        assert_eq!(gate.claim(vec![row(1), row(2)]).err(), Some(Error::Busy));
        let mut other = row(2);
        other.1 = Uuid::new_v4();
        let mut foreign = row(2);
        foreign.0 = Uuid::new_v4();
        assert!(gate.claim(vec![row(1), other, foreign]).is_ok());
        held.confirmed();
        drop(held);
        assert!(gate.claim(vec![row(2), row(1)]).is_ok());
    }

    #[tokio::test]
    async fn cancellation_retains_only_dispatched_rows() {
        let gate = Gate::default();
        for sent in [false, true] {
            let mut work = Box::pin(async {
                let mut permit = gate.claim(vec![row(1), row(2)]).unwrap();
                if sent {
                    permit.dispatch();
                }
                std::future::pending::<()>().await;
                permit.confirmed();
            });
            std::future::poll_fn(|cx| {
                assert!(work.as_mut().poll(cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            drop(work);
            for n in 1..=2 {
                assert_eq!(gate.claim(vec![row(n)]).is_err(), sent);
            }
            assert!(gate.claim(vec![row(3)]).is_ok());
        }
    }

    #[tokio::test]
    async fn reversed_batches_have_one_winner_and_unrelated_batch_runs() {
        let gate = Arc::new(Gate::default());
        let meet = Arc::new(Barrier::new(3));
        let mut tasks = vec![];
        for ids in [[1, 2], [2, 1], [3, 4]] {
            let g = gate.clone();
            let wait = meet.clone();
            tasks.push(tokio::spawn(async move {
                let permit = g.claim(ids.into_iter().map(row).collect());
                wait.wait().await;
                permit.is_ok()
            }));
        }
        assert!(tasks.pop().unwrap().await.unwrap());
        assert_ne!(
            tasks.pop().unwrap().await.unwrap(),
            tasks.pop().unwrap().await.unwrap()
        );
        assert!(gate.0.lock().unwrap().rows.is_empty());
    }
}
