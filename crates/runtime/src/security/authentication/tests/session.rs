use super::{policy, proof};
use crate::security::{
    Error, Result,
    authentication::{
        Approval, Authority, BoundAuthentication, VerifiedRequest,
        password::{Cost, Identity, Passwords},
        session::{Binding, LoginAuthority, Logins, Outcome, Purpose},
    },
};
use std::time::{Duration, SystemTime};
use uuid::Uuid;
use zeroize::Zeroizing;

struct Host(Approval, Identity);
impl Authority for Host {
    type Request = (Purpose, Binding);
    fn current(&self, _: Uuid) -> Result<Approval> {
        Ok(self.0.clone())
    }
    fn verify(&self, _: Self::Request) -> Result<VerifiedRequest> {
        Err(Error::Rejected)
    }
}

impl LoginAuthority for Host {
    fn verify_login(
        &self,
        (wanted, binding): Self::Request,
        purpose: Purpose,
    ) -> Result<(VerifiedRequest, Binding)> {
        if wanted != purpose {
            return Err(Error::Rejected);
        }
        Ok((proof(&self.0), binding))
    }
    fn current_binding(&self, _: &Binding, identity: Identity) -> bool {
        self.1 == identity
    }
}

const TTL: Duration = Duration::from_secs(20);

fn setup(capacity: u16) -> (Logins<Host>, Binding, Identity, Passwords) {
    let approval = policy();
    let account = Identity {
        scope: approval.scope,
        subject: Uuid::new_v4(),
    };
    let binding = Binding {
        attempt: Uuid::new_v4(),
        action: Uuid::new_v4(),
        device_generation: Uuid::new_v4(),
        proof_revision: Uuid::new_v4(),
        account_revision: Uuid::new_v4(),
    };
    let auth = BoundAuthentication {
        authority: Host(approval.clone(), account),
        approval,
    };
    let state = Logins::new(auth, binding.device_generation, capacity).unwrap();
    let passwords = Passwords::new(
        Cost {
            memory_kib: 19 * 1024,
            passes: 2,
        },
        None,
        1,
        19 * 1024,
        TTL,
    )
    .unwrap();
    (state, binding, account, passwords)
}

fn input() -> Zeroizing<[u8; 32]> {
    let mut value = Zeroizing::new([0; 32]);
    getrandom::fill(&mut *value).unwrap();
    value
}

#[tokio::test]
async fn one_successor_and_logout_includes_it() {
    let (mut state, binding, account, pool) = setup(3);
    let value = input();
    let mut entry = pool.create(account, value.to_vec()).await.unwrap();
    let work = state
        .start((Purpose::Start, binding), Some(&entry))
        .unwrap();
    let other = Binding {
        attempt: Uuid::new_v4(),
        ..binding
    };
    assert!(state.start((Purpose::Start, other), Some(&entry)).is_err());
    assert!(state.inspect((Purpose::Inspect, binding)) == Ok(Outcome::Pending));
    let verified = work.verify(&pool, value.to_vec()).await;
    let end = SystemTime::now() + TTL;
    assert!(
        state.decide(
            (Purpose::Decide, binding),
            verified,
            Some(&mut entry),
            TTL,
            end
        ) == Ok(Outcome::Committed)
    );
    for wrong in [
        Binding {
            proof_revision: Uuid::new_v4(),
            ..binding
        },
        Binding {
            device_generation: Uuid::new_v4(),
            ..binding
        },
        Binding {
            account_revision: Uuid::new_v4(),
            ..binding
        },
        other,
    ] {
        assert!(state.inspect((Purpose::Inspect, wrong)).is_err());
        assert!(state.adopt((Purpose::Adopt, wrong), &entry).is_err());
    }
    assert!(state.adopt((Purpose::Inspect, binding), &entry).is_err());
    assert!(state.inspect((Purpose::Inspect, binding)) == Ok(Outcome::Committed));
    let original = state.adopt((Purpose::Adopt, binding), &entry).unwrap();
    assert!(state.adopt((Purpose::Adopt, binding), &entry).is_err());
    let locked = std::sync::Mutex::new(state);
    let next = std::thread::scope(|s| {
        let renew = || locked.lock().unwrap().renew(&original, &entry, TTL);
        let a = s.spawn(renew);
        let b = s.spawn(renew);
        let results = [a.join().unwrap(), b.join().unwrap()];
        assert_eq!(results.iter().filter(|x| x.is_ok()).count(), 1);
        results.into_iter().find_map(|r| r.ok()).unwrap()
    });
    let mut state = locked.into_inner().unwrap();
    assert_eq!(next.expires_at, end);
    assert!(state.validate(&original, &entry).is_err());
    state.validate(&next, &entry).unwrap();
    state.logout(&original).unwrap();
    assert!(state.validate(&next, &entry).is_err());
    assert!(state.renew(&next, &entry, TTL).is_err());
    assert!(state.inspect((Purpose::Inspect, binding)).is_err());
}

#[tokio::test]
async fn changed_credential_during_verification_never_issues() {
    let (mut state, binding, account, pool) = setup(1);
    let value = input();
    let mut entry = pool.create(account, value.to_vec()).await.unwrap();
    let work = state
        .start((Purpose::Start, binding), Some(&entry))
        .unwrap();
    entry.disable();
    let decision = work.verify(&pool, value.to_vec()).await;
    assert!(
        state
            .decide(
                (Purpose::Decide, binding),
                decision,
                Some(&mut entry),
                TTL,
                SystemTime::now() + TTL
            )
            .is_err()
    );
    assert!(state.adopt((Purpose::Adopt, binding), &entry).is_err());
    assert_eq!(state.counts(), (1, 0));
}

#[tokio::test]
async fn interrupted_work_consumes_capacity_but_only_mismatch_counts_as_failure() {
    let (mut state, binding, _, pool) = setup(2);
    let start = |attempt, action| {
        (
            Purpose::Start,
            Binding {
                attempt,
                action,
                ..binding
            },
        )
    };
    drop(state.start((Purpose::Start, binding), None).unwrap());
    assert!(
        state
            .start(start(binding.attempt, Uuid::new_v4()), None)
            .is_err()
    );
    let second = start(Uuid::new_v4(), Uuid::new_v4());
    let work = state.start(second, None).unwrap();
    let decision = work.verify(&pool, input().to_vec()).await;
    assert!(
        state.decide(
            (Purpose::Decide, second.1),
            decision,
            None,
            TTL,
            SystemTime::now() + TTL
        ) == Ok(Outcome::Rejected)
    );
    assert!(state.inspect((Purpose::Inspect, second.1)) == Ok(Outcome::Rejected));
    assert!(
        state
            .start(start(Uuid::new_v4(), Uuid::new_v4()), None)
            .is_err()
    );
    assert_eq!(state.counts(), (2, 1));
}

#[tokio::test]
async fn late_negative_after_upgrade_is_not_a_failure() {
    let (mut host, b, who, old) = setup(1);
    let p = input();
    let mut row = old.create(who, p.to_vec()).await.unwrap();
    let v = row.record_version().unwrap();
    let pool = Passwords::new(
        Cost {
            memory_kib: 19 * 1024,
            passes: 3,
        },
        Some(v.cost),
        1,
        19 * 1024,
        TTL,
    )
    .unwrap();
    let worker = host.start((Purpose::Start, b), Some(&row)).unwrap();
    let negative = worker.verify(&pool, input().to_vec()).await;
    let success = pool
        .verify(who.scope, Some((&row, v.revision)), p.to_vec())
        .await
        .unwrap();
    row.confirm(success).unwrap();
    assert!(row.revision() == v.revision && row.material_generation() != Some(v.generation));
    let outcome = host.decide(
        (Purpose::Decide, b),
        negative,
        Some(&mut row),
        TTL,
        SystemTime::now() + TTL,
    );
    assert!(outcome == Err(Error::Rejected));
    assert_eq!(host.counts(), (1, 0));
    assert!(host.inspect((Purpose::Inspect, b)) == Ok(Outcome::Pending));
}

#[tokio::test]
async fn both_decisions_require_the_current_binding() {
    let (mut host, mut b, who, pool) = setup(2);
    let p = input();
    let mut row = pool
        .create(
            Identity {
                subject: Uuid::new_v4(),
                ..who
            },
            p.to_vec(),
        )
        .await
        .unwrap();
    for value in [input(), p] {
        let work = host.start((Purpose::Start, b), Some(&row)).unwrap();
        let decision = work.verify(&pool, value.to_vec()).await;
        assert!(
            host.decide(
                (Purpose::Decide, b),
                decision,
                Some(&mut row),
                TTL,
                SystemTime::now() + TTL
            ) == Err(Error::Rejected)
        );
        assert!(host.inspect((Purpose::Inspect, b)) == Ok(Outcome::Pending));
        b.attempt = Uuid::new_v4();
        b.action = Uuid::new_v4();
    }
    assert_eq!(host.counts(), (2, 0));
}

#[tokio::test]
async fn late_negative_after_reset_and_invalid_input_leave_attempts_pending() {
    let (mut host, mut b, who, pool) = setup(2);
    let mut row = pool.create(who, input().to_vec()).await.unwrap();
    for reset in [true, false] {
        let work = host.start((Purpose::Start, b), Some(&row)).unwrap();
        let decision = work
            .verify(&pool, if reset { input().to_vec() } else { Vec::new() })
            .await;
        let expected = if reset {
            row = pool.create(who, input().to_vec()).await.unwrap();
            Error::Rejected
        } else {
            Error::InvalidInput
        };
        assert!(
            host.decide(
                (Purpose::Decide, b),
                decision,
                Some(&mut row),
                TTL,
                SystemTime::now() + TTL
            ) == Err(expected)
        );
        assert!(host.inspect((Purpose::Inspect, b)) == Ok(Outcome::Pending));
        b.attempt = Uuid::new_v4();
        b.action = Uuid::new_v4();
    }
    assert_eq!(host.counts(), (2, 0));
}
