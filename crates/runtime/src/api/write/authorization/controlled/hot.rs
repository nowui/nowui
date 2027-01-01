//! 同一写库、同一进程的所有受控直接更新共用。本地占位不代替数据库行锁。
use super::{Error, Result, Target, Uuid};
use crate::api::{capacity, input::MAX_ITEMS};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

type Original = [Uuid; 6];
type Row = (Uuid, Uuid, Uuid);

#[derive(Default)]
struct State {
    rows: HashSet<Row>,
    active: HashMap<Original, Value>,
}

#[derive(Default)]
pub(super) struct Gate(Mutex<State>);

impl Gate {
    pub(super) fn reserve(
        &self,
        model: &nowui_ir::Model,
        targets: &[Target],
        binding: Option<(&[Uuid], &Value)>,
    ) -> Result<Permit<'_>> {
        let module = Uuid::parse_str(&model.module_id).map_err(|_| Error::Plan)?;
        let table = Uuid::parse_str(&model.id).map_err(|_| Error::Plan)?;
        let rows = targets.iter().map(|t| (module, table, t.key)).collect();
        let intent = match binding {
            None => None,
            Some((original, value)) => {
                Some((original.try_into().map_err(|_| Error::Plan)?, value.clone()))
            }
        };
        self.claim(rows, intent)
    }

    fn claim(&self, mut rows: Vec<Row>, intent: Option<(Original, Value)>) -> Result<Permit<'_>> {
        rows.sort_unstable();
        if rows.is_empty() || rows.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(Error::Input);
        }
        // 临界区只检查和更新本地集合。无论请求顺序如何，均不等待其他批次释放行。
        let mut state = self.0.lock().map_err(|_| Error::Protection)?;
        // 与持久受理使用同一原键与规范绑定。重复只能另行核对，不代交终态。
        if let Some((original, binding)) = &intent
            && let Some(held) = state.active.get(original)
        {
            return Err(if held == binding {
                Error::CommitUnknown
            } else {
                Error::Conflict
            });
        }
        if state.rows.len() + rows.len() > MAX_ITEMS * capacity::process().online.max_batches()
            || rows.iter().any(|row| state.rows.contains(row))
        {
            return Err(Error::Busy);
        }
        state.rows.extend(rows.iter().copied());
        let original = intent.map(|(key, value)| {
            state.active.insert(key, value);
            key
        });
        Ok(Permit {
            original,
            gate: self,
            rows,
            pending: false,
        })
    }
}

pub(super) struct Permit<'a> {
    gate: &'a Gate,
    original: Option<Original>,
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
            if let Some(key) = self.original {
                state.active.remove(&key);
            }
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
    fn another_path_or_version_cannot_split_the_same_row() {
        use super::super::super::tests::{context, fixture};
        let (mut model, _) = fixture(context(), None);
        model.module_id = Uuid::new_v4().to_string();
        model.id = Uuid::new_v4().to_string();
        let gate = Gate::default();
        let mut target = Target {
            index: 0,
            key: Uuid::new_v4(),
            version: 1,
            path: Uuid::new_v4(),
            mask: vec![0],
        };
        let _held = gate
            .reserve(&model, std::slice::from_ref(&target), None)
            .unwrap();
        target.version += 1;
        target.path = Uuid::new_v4();
        target.mask = vec![1];
        assert_eq!(
            gate.reserve(&model, &[target], None).err(),
            Some(Error::Busy)
        );
    }

    #[test]
    fn active_duplicate_only_allows_independent_lookup() {
        let g = Gate::default();
        let original = [Uuid::new_v4(); 6];
        let same = || Some((original, Value::from(1)));
        let mut p = g.claim(vec![row(1)], same()).unwrap();
        assert_eq!(
            g.claim(vec![row(1)], same()).err(),
            Some(Error::CommitUnknown)
        );
        assert_eq!(
            g.claim(vec![row(2)], Some((original, Value::from(2))))
                .err(),
            Some(Error::Conflict)
        );
        assert!(g.claim(vec![row(2)], None).is_ok());
        p.dispatch();
        p.confirmed();
        drop(p);
        let mut p = g.claim(vec![row(1)], same()).unwrap();
        p.dispatch();
        drop(p);
        assert_eq!(
            g.claim(vec![row(1)], same()).err(),
            Some(Error::CommitUnknown)
        );
        assert_eq!(g.claim(vec![row(1)], None).err(), Some(Error::Busy));
    }

    #[test]
    fn no_partial_reservation_or_cross_model_contention() {
        let gate = Gate::default();
        let mut held = gate.claim(vec![row(2)], None).unwrap();
        held.dispatch();
        assert_eq!(
            gate.claim(vec![row(1), row(2)], None).err(),
            Some(Error::Busy)
        );
        let mut other = row(2);
        other.1 = Uuid::new_v4();
        let mut foreign = row(2);
        foreign.0 = Uuid::new_v4();
        assert!(gate.claim(vec![row(1), other, foreign], None).is_ok());
        held.confirmed();
        drop(held);
        assert!(gate.claim(vec![row(2), row(1)], None).is_ok());
    }

    #[tokio::test]
    async fn cancellation_retains_only_dispatched_rows() {
        let gate = Gate::default();
        for sent in [false, true] {
            let mut work = Box::pin(async {
                let mut permit = gate.claim(vec![row(1), row(2)], None).unwrap();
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
                assert_eq!(gate.claim(vec![row(n)], None).is_err(), sent);
            }
            assert!(gate.claim(vec![row(3)], None).is_ok());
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
                let permit = g.claim(ids.into_iter().map(row).collect(), None);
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
