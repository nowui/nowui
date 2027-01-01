use super::*;
use crate::native::Target;

const SCOPE: Scope = Scope {
    namespace: [1; 32],
    target: Target::Linux,
};
const BASE: Release = Release {
    serial: NonZeroU64::MAX,
    manifest_sha256: [2; 32],
};
const BOOT: Launch = Launch {
    scope: SCOPE,
    release: BASE,
    generation: NonZeroU64::MIN,
    window: NonZeroU64::MAX,
};

struct Missing;
impl Authority for Missing {
    fn check(&self, _: &State, _: Check) -> Result<(), Refusal> {
        Err(Refusal::Unknown)
    }
    fn load(
        &self,
        _: Scope,
        _: Release,
        _: NonZeroU64,
    ) -> Result<(Installation<'_>, Admitted<'_>), Refusal> {
        panic!("unapproved read")
    }
}

fn probe() -> State {
    let mut state = State::initial(SCOPE, BASE).advance().unwrap();
    state.record.active = Some(BOOT);
    state.record.phase = Phase::Waiting(Signal::RootMounted);
    state
}

#[test]
fn no_implicit_start_or_confirmation() {
    let blocked = Err(Error::Denied(Refusal::Unknown));
    assert_eq!(State::bundled(SCOPE, BASE, BOOT.window, &Missing), blocked);
    let state = probe();
    assert_eq!(state.accept(BASE, &Missing), blocked);
    assert_eq!(
        state.recover(BOOT, Fault::Interrupted, BOOT.window, &Missing),
        blocked
    );
    assert_eq!(state.health(BOOT, Signal::RootMounted, &Missing), blocked);
    assert_eq!(
        state.health(BOOT, Signal::AfterFrame, &Missing),
        Err(Error::Phase)
    );
    let peer = Launch {
        window: NonZeroU64::MIN,
        ..BOOT
    };
    assert_eq!(
        state.health(peer, Signal::RootMounted, &Missing),
        Err(Error::Stale)
    );
    assert_eq!(
        state.recover(peer, Fault::Corrupt, peer.window, &Missing),
        Err(Error::Stale)
    );
}

#[test]
fn reopen_requires_exact_record_scope_and_revision() {
    let mut state = probe();
    let mut bytes = state.encode().unwrap();
    assert_eq!(State::restore(SCOPE, 1, &bytes).unwrap(), state);
    let other = Scope {
        target: Target::Android,
        ..SCOPE
    };
    for (scope, revision) in [(SCOPE, 0), (SCOPE, 2), (other, 1)] {
        assert_eq!(
            State::restore(scope, revision, &bytes),
            Err(Error::InvalidRecord)
        );
    }
    bytes.push(b' ');
    assert_eq!(State::restore(SCOPE, 1, &bytes), Err(Error::InvalidRecord));
    state.record.phase = Phase::Healthy;
    assert_eq!(
        State::restore(SCOPE, 1, &state.encode().unwrap()),
        Err(Error::InvalidRecord)
    );
    state.record.phase = Phase::Waiting(Signal::RootMounted);
    state.record.rollback = Some(BASE);
    assert_eq!(
        State::restore(SCOPE, 1, &state.encode().unwrap()),
        Err(Error::InvalidRecord)
    );
}

#[test]
fn history_cannot_reassign_a_window_or_an_intermediate_serial() {
    let earlier = Release {
        serial: NonZeroU64::MIN,
        manifest_sha256: [3; 32],
    };
    let failed = Launch {
        release: Release {
            serial: NonZeroU64::new(2).unwrap(),
            manifest_sha256: [4; 32],
        },
        generation: NonZeroU64::new(7).unwrap(),
        ..BOOT
    };
    let mut state = State::initial(SCOPE, earlier);
    for _ in 0..9 {
        state = state.advance().unwrap();
    }
    state.record.highest = BASE;
    state.isolate(failed, Fault::Interrupted).unwrap();
    assert_eq!(
        State::restore(SCOPE, 9, &state.encode().unwrap()).unwrap(),
        state
    );
    state.record.phase = Phase::Waiting(Signal::RootMounted);
    state.record.active = Some(Launch {
        generation: NonZeroU64::new(9).unwrap(),
        ..BOOT
    });
    assert_eq!(
        State::restore(SCOPE, 9, &state.encode().unwrap()),
        Err(Error::InvalidRecord)
    );
    state.record.active = Some(Launch {
        generation: NonZeroU64::new(9).unwrap(),
        window: NonZeroU64::MIN,
        release: Release {
            manifest_sha256: [5; 32],
            ..failed.release
        },
        ..BOOT
    });
    assert_eq!(
        State::restore(SCOPE, 9, &state.encode().unwrap()),
        Err(Error::InvalidRecord)
    );
}

#[test]
fn restart_requires_health_and_fresh_evidence() {
    let mut state = probe();
    assert_eq!(state.restart(NonZeroU64::MIN, &Missing), Err(Error::Phase));
    state.record.phase = Phase::Restarting(Signal::RootMounted);
    assert_eq!(
        State::restore(SCOPE, 1, &state.encode().unwrap()),
        Err(Error::InvalidRecord)
    );
    state.record.phase = Phase::Healthy;
    for _ in 0..3 {
        state = state.advance().unwrap();
    }
    assert_eq!(
        state.restart(NonZeroU64::MIN, &Missing),
        Err(Error::Denied(Refusal::Unknown))
    );
    assert_eq!(
        state.recover(BOOT, Fault::Interrupted, NonZeroU64::MIN, &Missing),
        Err(Error::Phase)
    );
    assert!(state.quarantine().is_empty());
}
