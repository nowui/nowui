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

    let stamp = entry.record_version().unwrap();
    let load = |pool: &Passwords, accepted: RecordVersion| {
        let m = entry.material.as_ref().unwrap();
        pool.load(
            accepted,
            entry.record_version().unwrap(),
            m.salt,
            m.tag.clone(),
        )
    };
    assert!(matches!(
        load(&passwords(CURRENT, None), stamp),
        Err(Error::Rejected)
    ));
    let mut row = load(&pool, stamp).unwrap();
    assert!(!Arc::ptr_eq(
        row.material.as_ref().unwrap(),
        &first.original
    ));
    row.confirm(first).unwrap();
    let upgraded = row.material_generation().unwrap();
    assert!(upgraded != generation && row.revision() == revision);
    let m = row.material.as_ref().unwrap();
    let next = row.record_version().unwrap();
    assert!(matches!(
        pool.load(stamp, next, m.salt, m.tag.clone()),
        Err(Error::Rejected)
    ));
    let mut latest = pool.load(next, next, m.salt, m.tag.clone()).unwrap();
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

#[test]
fn storage_versions_must_match_the_attempt_and_approved_costs_before_work() {
    let pool = passwords(CURRENT, Some(PRIOR));
    let accepted = RecordVersion {
        identity: identity(),
        revision: Uuid::new_v4(),
        generation: Uuid::new_v4(),
        purpose_version: PASSWORD_ARGON2ID_V1,
        cost: PRIOR,
    };
    let load = |expected, row| pool.load(expected, row, [0; 16], Zeroizing::new([0; 32]));
    let mut other = accepted;
    other.identity.scope.domain = Uuid::new_v4();
    for changed in [
        other,
        RecordVersion {
            identity: identity(),
            ..accepted
        },
        RecordVersion {
            revision: Uuid::new_v4(),
            ..accepted
        },
        RecordVersion {
            generation: Uuid::new_v4(),
            ..accepted
        },
        RecordVersion {
            cost: CURRENT,
            ..accepted
        },
    ] {
        assert!(matches!(load(accepted, changed), Err(Error::Rejected)));
    }
    for invalid in [
        RecordVersion {
            revision: Uuid::nil(),
            ..accepted
        },
        RecordVersion {
            generation: Uuid::nil(),
            ..accepted
        },
        RecordVersion {
            purpose_version: 0,
            ..accepted
        },
        RecordVersion {
            cost: Cost {
                memory_kib: u32::MAX,
                ..PRIOR
            },
            ..accepted
        },
        RecordVersion {
            cost: Cost { passes: 4, ..PRIOR },
            ..accepted
        },
    ] {
        assert!(matches!(load(invalid, invalid), Err(Error::Rejected)));
    }
    assert!(load(accepted, accepted).unwrap().record_version() == Some(accepted));
    assert_eq!(pool.usage().peak_kib, 0);
}

fn migration_pool() -> Passwords {
    Passwords::new(
        CURRENT,
        Some(PRIOR),
        2,
        CURRENT.memory_kib * 2,
        Duration::from_secs(60),
    )
    .unwrap()
    .with_migration(1, 5, 80)
    .unwrap()
}

#[tokio::test]
async fn batch_resolves_references_once_and_verifies_in_original_order() {
    let pool = migration_pool();
    let old = passwords(PRIOR, None);
    let x = identity();
    let y = Identity {
        subject: Uuid::new_v4(),
        ..x
    };
    let a = Zeroizing::new(salt().unwrap());
    let b = Zeroizing::new(salt().unwrap());
    let first = old.create(x, a.to_vec()).await.unwrap();
    let second = pool.create(y, b.to_vec()).await.unwrap();
    let third = pool.create(x, b.to_vec()).await.unwrap();
    let [i, j, k] = [&first, &second, &third].map(|r| r.record_version().unwrap());
    let missing = RecordVersion {
        generation: Uuid::new_v4(),
        ..j
    };
    let checks = [(i, &a), (j, &b), (i, &b), (missing, &a), (k, &b)]
        .into_iter()
        .map(|(v, value)| BatchCheck::new(v, value.to_vec()).unwrap())
        .collect();
    let results = pool
        .verify_batch(x.scope, checks, async |refs| {
            if refs == [i] {
                Ok(vec![reload(&first)])
            } else {
                assert!(refs == [j, missing, k]);
                Ok(vec![reload(&third), reload(&second)])
            }
        })
        .await
        .unwrap();
    assert_eq!(results.len(), 5);
    for (result, row) in
        results
            .into_iter()
            .zip([Some(&first), Some(&second), None, None, Some(&third)])
    {
        match row {
            Some(r) => reload(r).confirm(result.unwrap()).unwrap(),
            None => assert!(matches!(result, Err(Error::Rejected))),
        }
    }
    let u = pool.usage();
    assert_eq!((u.resolution_calls, u.requested_records), (2, 4));
    assert_eq!((u.verify.calls, u.upgrade.calls, u.working_kib), (9, 1, 0));
}

#[tokio::test]
async fn reject_unbound_or_excess_work_before_computing() {
    let pool = migration_pool();
    let who = identity();
    let row = pool.create(who, salt().unwrap().to_vec()).await.unwrap();
    let v = row.record_version().unwrap();
    let check = || BatchCheck::new(v, vec![1]).unwrap();
    let unused = async |_: &[RecordVersion]| -> Result<Vec<Credential>> { panic!() };
    for items in [
        (0..6).map(|_| check()).collect(),
        vec![BatchCheck::new(v, vec![1; 81]).unwrap()],
    ] {
        assert!(matches!(
            pool.verify_batch(who.scope, items, unused).await,
            Err(Error::InvalidInput)
        ));
    }
    assert!(matches!(
        pool.verify_batch(identity().scope, vec![check()], unused)
            .await,
        Err(Error::Rejected)
    ));
    let other = RecordVersion {
        revision: Uuid::new_v4(),
        ..v
    };
    assert!(matches!(
        pool.verify_batch(
            who.scope,
            vec![check(), BatchCheck::new(other, vec![1]).unwrap()],
            unused
        )
        .await,
        Err(Error::Rejected)
    ));
    assert_eq!(pool.usage().resolution_calls, 0);
    assert!(matches!(
        pool.verify_batch(who.scope, vec![check()], async |_| Ok(vec![
            reload(&row),
            reload(&row)
        ]))
        .await,
        Err(Error::Rejected)
    ));
    assert_eq!(pool.usage().verify.calls, 0);
}

#[tokio::test]
async fn background_cancellation_preserves_online_capacity_until_worker_exit() {
    let pool = Arc::new(migration_pool());
    let who = identity();
    let local = pool.clone();
    let (ready, wait) = oneshot::channel();
    let (done, block) = std::sync::mpsc::channel();
    let task = tokio::spawn(async move {
        let permit = local.migration_permit()?;
        local
            .work_with_permit(Some(permit), move |_| {
                ready.send(()).unwrap();
                block.recv_timeout(Duration::from_secs(10)).unwrap();
                Ok(())
            })
            .await
    });
    wait.await.unwrap();
    task.abort();
    assert!(task.await.is_err());
    let unused = async |_: &[RecordVersion]| -> Result<Vec<Credential>> { panic!() };
    assert!(matches!(
        pool.verify_batch(who.scope, vec![], unused).await,
        Err(Error::Unavailable)
    ));
    assert_eq!(pool.usage().migration_busy, 1);
    assert_eq!(pool.slots.available_permits(), 1);
    pool.create(who, salt().unwrap().to_vec()).await.unwrap();
    done.send(()).unwrap();
    let slots = tokio::time::timeout(Duration::from_secs(10), pool.slots.acquire_many(2))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pool.usage().working_kib, 0);
    drop(slots);
    assert!(
        pool.verify_batch(who.scope, vec![], unused)
            .await
            .unwrap()
            .is_empty()
    );
}
