use super::*;
use serde_json::json;
use std::{num::NonZeroUsize, time::Duration};

fn partition(cap: usize, bytes: usize, negative: bool) -> Partition {
    let entries = NonZeroUsize::new(cap).unwrap();
    let budget = Budget::new(entries, NonZeroUsize::new(bytes).unwrap()).unwrap();
    let policy = Policy {
        entries,
        scope: Uuid::new_v4(),
        expires: Instant::now() + Duration::from_secs(60),
        max_age: Duration::from_secs(20),
        negative_age: negative.then_some(Duration::from_secs(5)),
    };
    Partition::new(budget, policy).unwrap()
}

fn value(id: Uuid, n: u32) -> BTreeMap<Uuid, Value> {
    BTreeMap::from([(id, json!({"n":n}))])
}

#[tokio::test]
async fn only_verified_absence_is_reused_and_a_new_generation_sees_first_insert() {
    let id = Uuid::from_u128(1);
    let p = partition(2, 128, true);
    let mut stats = Counts::default();
    let read = p
        .read(
            1,
            &[id],
            &mut stats,
            async |_| Ok(BTreeMap::new()),
            || Ok(()),
        )
        .await
        .unwrap();
    assert!(read.0.is_empty());
    let mut warm = Counts::default();
    assert!(
        p.read(1, &[id], &mut warm, async |_| panic!(), || Ok(()))
            .await
            .unwrap()
            .0
            .is_empty()
    );
    assert_eq!((warm.hits, warm.negative_hits), (1, 1));
    p.advance(2).unwrap();
    let fresh = p
        .read(
            2,
            &[id],
            &mut Counts::default(),
            async |_| Ok(value(id, 2)),
            || Ok(()),
        )
        .await
        .unwrap();
    assert_eq!(fresh.0, [json!({"n":2})]);
    assert!(matches!(
        p.plan(1, &[id], &mut stats),
        Err(Error::Protection)
    ));
    let separate = partition(1, 64, false);
    for _ in 0..2 {
        let mut c = Counts::default();
        separate
            .read(1, &[id], &mut c, async |_| Ok(BTreeMap::new()), || Ok(()))
            .await
            .unwrap();
        assert_eq!((c.loaded, c.filled), (1, 0));
    }
}

#[tokio::test]
async fn overlapping_batches_load_their_own_keys_before_waiting() {
    let p = partition(8, 128, true);
    let [a, b, c] = [1, 2, 3].map(Uuid::from_u128);
    let mut left = Counts::default();
    let mut right = Counts::default();
    let (send, wait) = tokio::sync::oneshot::channel();
    let first = [a, b];
    let second = [b, c];
    let (left_rows, right_rows) = futures_util::future::join(
        p.read(
            1,
            &first,
            &mut left,
            async |ids| {
                assert_eq!(ids, [a, b]);
                wait.await.unwrap();
                Ok(value(b, 2))
            },
            || Ok(()),
        ),
        p.read(
            1,
            &second,
            &mut right,
            async |ids| {
                assert_eq!(ids, [c]);
                send.send(()).unwrap();
                Ok(value(c, 3))
            },
            || Ok(()),
        ),
    )
    .await;
    assert_eq!(left_rows.unwrap().0, [json!({"n":2})]);
    assert_eq!(right_rows.unwrap().0, [json!({"n":2}), json!({"n":3})]);
    assert_eq!((left.loaded, right.loaded, right.shared), (2, 1, 1));
}

#[tokio::test]
async fn stale_loader_cannot_evict_new_value_or_clear_another_registration() {
    let p = partition(2, 7, true);
    let key = Uuid::from_u128(1);
    let mut counts = Counts::default();
    let obsolete = p.plan(7, &[key], &mut counts).unwrap();
    let waiting = p.plan(7, &[key], &mut counts).unwrap();
    let mut fresh = p.plan(8, &[key], &mut counts).unwrap();
    let entries = fresh.encode(value(key, 8)).unwrap();
    fresh.publish(entries, &mut counts).unwrap();
    assert!(matches!(
        obsolete.encode(value(key, 7)),
        Err(Error::Protection)
    ));
    drop(obsolete);
    assert_eq!(waiting.finish().await.unwrap_err(), Error::Busy);
    assert_eq!(
        p.read(
            8,
            &[key],
            &mut Counts::default(),
            async |_| panic!(),
            || Ok(())
        )
        .await
        .unwrap()
        .0,
        [json!({"n":8})]
    );
}

#[tokio::test]
async fn failed_or_revoked_loads_do_not_become_absence() {
    let p = partition(2, 15, true);
    let key = Uuid::from_u128(2);
    let mut counts = Counts::default();
    let valid = std::cell::Cell::new(true);
    let revoked = p
        .read(
            1,
            &[key],
            &mut counts,
            async |_| {
                valid.set(false);
                Ok(BTreeMap::new())
            },
            || valid.get().then_some(()).ok_or(Error::Forbidden),
        )
        .await;
    assert_eq!(revoked.unwrap_err(), Error::Forbidden);
    assert_eq!(
        p.read(
            1,
            &[key],
            &mut counts,
            async |_| Err(Error::Database),
            || Ok(())
        )
        .await
        .unwrap_err(),
        Error::Database
    );
    let rows = p
        .read(
            1,
            &[key],
            &mut counts,
            async |_| Ok(value(key, 1)),
            || Ok(()),
        )
        .await
        .unwrap();
    assert_eq!(rows.0, [json!({"n":1})]);
    assert_eq!((counts.filled, counts.hits), (1, 0));
}

#[tokio::test]
async fn evicted_payload_counts_until_last_waiter_releases_it() {
    let p = partition(1, 7, true);
    let [a, b] = [1, 2].map(Uuid::from_u128);
    let mut stats = Counts::default();
    let mut first = p.plan(1, &[a], &mut stats).unwrap();
    let waiting = p.plan(1, &[a], &mut stats).unwrap();
    let rows = first.encode(value(a, 1)).unwrap();
    first.publish(rows, &mut stats).unwrap();
    drop(first);
    let second = p.plan(1, &[b], &mut stats).unwrap();
    assert!(matches!(second.encode(value(b, 2)), Err(Error::Busy)));
    drop(waiting);
    assert!(second.encode(value(b, 2)).is_ok());
}
