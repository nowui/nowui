use super::*;
use tokio::sync::oneshot;

const CURRENT: Cost = Cost {
    memory_kib: 19 * 1024,
    passes: 3,
};
const PRIOR: Cost = Cost {
    memory_kib: 19 * 1024,
    passes: 2,
};

fn passwords(cost: Cost, old: Option<Cost>) -> Passwords {
    Passwords::new(cost, old, 2, CURRENT.memory_kib, Duration::from_secs(60)).unwrap()
}

fn identity() -> Identity {
    Identity {
        subject: Uuid::new_v4(),
        scope: Scope {
            environment: Uuid::new_v4(),
            application: Uuid::new_v4(),
            domain: Uuid::new_v4(),
        },
    }
}

#[test]
fn reject_unapproved_work_before_allocating() {
    for cost in [
        Cost {
            memory_kib: u32::MAX,
            ..CURRENT
        },
        Cost {
            memory_kib: 1024,
            ..CURRENT
        },
        Cost {
            passes: u32::MAX,
            ..CURRENT
        },
    ] {
        assert!(cost.params().is_err());
    }
    assert!(
        Passwords::new(
            PRIOR,
            Some(CURRENT),
            1,
            CURRENT.memory_kib,
            Duration::from_secs(1)
        )
        .is_err()
    );
    assert!(Passwords::new(PRIOR, None, 1, PRIOR.memory_kib - 1, Duration::from_secs(1)).is_err());
}

#[tokio::test]
async fn upgrade_is_bound_to_the_verified_material_and_revision() {
    let account = identity();
    let input = Zeroizing::new(salt().unwrap());
    let old = passwords(PRIOR, None);
    let mut entry = old.create(account, input.to_vec()).await.unwrap();
    let version = entry.revision();
    let pool = passwords(CURRENT, Some(PRIOR));
    let proof = pool
        .verify(account.scope, Some((&entry, version)), input.to_vec())
        .await
        .unwrap();
    let old_salt = entry.material.as_ref().unwrap().salt;
    entry.confirm(proof).unwrap();
    assert!(entry.revision() == version);
    let stored = entry.material.as_ref().unwrap();
    assert!(old_salt != stored.salt && stored.cost == CURRENT);
    let usage = pool.usage();
    assert_eq!(usage.verify.calls, 1);
    assert_eq!(usage.upgrade.calls, 1);
    assert_eq!(usage.peak_kib, CURRENT.memory_kib as u64);
    assert_eq!(usage.working_kib, 0);
    assert_eq!(old.usage().create.calls, 1);
    for counts in [usage.verify, usage.upgrade, old.usage().create] {
        assert_eq!(counts.peak_active, 1);
        assert_eq!(counts.active, 0);
        assert_eq!(counts.unmeasured_cpu, u64::from(counts.cpu_time.is_zero()));
    }
    let fresh = passwords(CURRENT, None);
    let proof = fresh
        .verify(account.scope, Some((&entry, version)), input.to_vec())
        .await
        .unwrap();
    entry.disable();
    assert!(entry.confirm(proof).is_err());
    assert!(entry.revision() != version);
}

#[tokio::test]
async fn missing_stale_and_wrong_all_consume_verification() {
    let pool = passwords(PRIOR, None);
    let account = identity();
    let input = Zeroizing::new(salt().unwrap());
    let entry = pool.create(account, input.to_vec()).await.unwrap();
    for (stored, supplied) in [
        (None, input.to_vec()),
        (Some((&entry, Uuid::new_v4())), input.to_vec()),
        (Some((&entry, entry.revision())), salt().unwrap().to_vec()),
    ] {
        assert!(matches!(
            pool.verify(account.scope, stored, supplied).await,
            Err(Error::Rejected)
        ));
    }
    let usage = pool.usage();
    assert_eq!(usage.verify.calls, 3);
    assert_eq!(
        usage.verify.kib_passes,
        3 * u64::from(PRIOR.memory_kib * PRIOR.passes)
    );
    assert_eq!(usage.upgrade.calls, 0);
}

#[tokio::test]
async fn cancelling_a_waiter_does_not_release_a_running_worker() {
    let pool = Arc::new(passwords(CURRENT, None));
    let (ready, wait) = oneshot::channel();
    let (done, block) = std::sync::mpsc::channel();
    let worker = pool.clone();
    let task = tokio::spawn(async move {
        worker
            .work(move |_| {
                ready.send(()).unwrap();
                block.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(())
            })
            .await
    });
    wait.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(pool.work(|_| Ok(())).await, Err(Error::Unavailable));
    assert_eq!(pool.usage().busy, 1);
    done.send(()).unwrap();
    let slot = tokio::time::timeout(Duration::from_secs(5), pool.slots.acquire())
        .await
        .unwrap()
        .unwrap();
    drop(slot);
    pool.work(|_| Ok(())).await.unwrap();
}

#[tokio::test]
async fn expired_work_never_returns_a_proof() {
    let pool = Passwords::new(
        CURRENT,
        None,
        1,
        CURRENT.memory_kib,
        Duration::from_nanos(1),
    )
    .unwrap();
    assert_eq!(pool.work(|_| Ok(())).await, Err(Error::Unavailable));
    assert_eq!(pool.usage().timed_out, 1);
}

// 模拟两个宿主各自从受信行装载。仅复制合成验证材料，不共享内存身份。
fn reload(row: &Credential) -> Credential {
    Credential {
        identity: row.identity,
        revision: row.revision,
        material: row.material.as_deref().cloned().map(Arc::new),
    }
}

#[tokio::test]
async fn reloaded_row_accepts_one_upgrade_and_rejects_late_writers() {
    let account = identity();
    let input = Zeroizing::new(salt().unwrap());
    let old = passwords(PRIOR, None);
    let entry = old.create(account, input.to_vec()).await.unwrap();
    let revision = entry.revision();
    let generation = entry.material_generation().unwrap();
    let pool = passwords(CURRENT, Some(PRIOR));
    let verify = || pool.verify(account.scope, Some((&entry, revision)), input.to_vec());
    let first = verify().await.unwrap();
    let late = verify().await.unwrap();
    let before_reset = verify().await.unwrap();

    let mut row = reload(&entry);
    assert!(!Arc::ptr_eq(
        row.material.as_ref().unwrap(),
        &first.original
    ));
    row.confirm(first).unwrap();
    let upgraded = row.material_generation().unwrap();
    assert!(upgraded != generation && row.revision() == revision);
    let mut latest = reload(&row);
    assert!(matches!(latest.confirm(late), Err(Error::Rejected)));
    assert!(latest.material_generation() == Some(upgraded));

    // 即使重置为相同输入，也不得让旧验证覆盖新修订。
    let mut reset = pool.create(account, input.to_vec()).await.unwrap();
    let reset_generation = reset.material_generation();
    assert!(matches!(reset.confirm(before_reset), Err(Error::Rejected)));
    assert!(reset.revision() != revision && reset.material_generation() == reset_generation);
    let usage = pool.usage();
    assert_eq!(
        (usage.verify.calls, usage.upgrade.calls, usage.create.calls),
        (3, 3, 1)
    );
    assert_eq!(usage.working_kib, 0);
}

#[tokio::test]
async fn reload_requires_current_purpose_cost_generation_and_material() {
    let account = identity();
    let input = Zeroizing::new(salt().unwrap());
    let pool = passwords(PRIOR, None);
    let original = pool.create(account, input.to_vec()).await.unwrap();
    let current = original.material.as_ref().unwrap();
    for change in [
        |m: &mut Material| m.purpose_version += 1,
        |m: &mut Material| m.generation = Uuid::new_v4(),
        |m: &mut Material| m.cost = CURRENT,
        |m: &mut Material| m.salt[0] ^= 1,
        |m: &mut Material| m.tag[0] ^= 1,
    ] {
        let mut row = reload(&original);
        let material = Arc::get_mut(row.material.as_mut().unwrap()).unwrap();
        change(material);
        assert!(!material.unchanged(current));
    }
    let mut row = reload(&original);
    Arc::get_mut(row.material.as_mut().unwrap())
        .unwrap()
        .purpose_version += 1;
    assert!(matches!(
        pool.verify(account.scope, Some((&row, row.revision())), input.to_vec())
            .await,
        Err(Error::Rejected)
    ));
    assert_eq!(pool.usage().verify.calls, 1);
    assert!(row.active_identity().is_none());
}
