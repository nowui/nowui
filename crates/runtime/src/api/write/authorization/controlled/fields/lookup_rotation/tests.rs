use super::*;
use LookupSlot::{Primary, Secondary};

fn seed(id: u128) -> Seed<'static> {
    Seed {
        key: Uuid::from_u128(id),
        unique: "",
        nullable: None,
    }
}

#[test]
fn rotation_requires_distinct_fixed_objects() {
    assert!(!LookupState::new(false, &[seed(1)]).unwrap().rotatable());
    for rows in [vec![], vec![seed(0)], vec![seed(1), seed(1)]] {
        assert!(LookupState::new(true, &rows).is_err());
    }
    let state = LookupState::new(true, &[seed(2), seed(1)]).unwrap();
    let row = LookupRow {
        key: seed(1).key,
        version: 2,
        revisions: [1, 2],
    };
    let second = LookupRow {
        key: seed(2).key,
        ..row
    };
    assert!(
        state
            .batch(&[second, row])
            .unwrap()
            .values()
            .copied()
            .eq([row, second])
    );
    assert!(matches!(
        state.batch(&[LookupRow {
            key: seed(3).key,
            ..row
        }]),
        Err(Error::Forbidden)
    ));
    assert!(matches!(state.batch(&[row; 101]), Err(Error::Limit)));
    for rows in [
        vec![],
        vec![row, row],
        vec![LookupRow { version: 1, ..row }],
        vec![LookupRow {
            revisions: [0, 1],
            ..row
        }],
    ] {
        assert!(matches!(state.batch(&rows), Err(Error::Input)));
    }
}

#[test]
fn fallback_keeps_dual_writes_and_blocks_retirement() {
    let mut state = LookupState::new(true, &[seed(1)]).unwrap();
    let old = Uuid::from_u128(10);
    let next = Uuid::from_u128(20);
    assert!(state.check_coverage(true, false).is_ok());
    assert!(state.check_coverage(true, true).is_err());
    for slot in [Primary, Secondary, Primary, Secondary] {
        state.pending = Some((next, slot));
        assert!(state.check_coverage(true, true).is_ok());
        assert!(state.check_coverage(true, false).is_err());
        assert!(state.check_coverage(false, true).is_err());
        assert!(state.require(old, old).is_err());
        assert!(state.require(old, Uuid::from_u128(30)).is_err());
        assert!(state.dual() == Some(next));
        let selected = slot == Secondary;
        assert!(state.read(old) == (slot, if selected { next } else { old }));
        assert_eq!(state.require_selected(old, next).is_ok(), selected);
    }
    state.promote_selected();
    assert!(state.read(next) == (Secondary, next));
    assert!(state.require(next, old).is_err());
    assert!(state.check_coverage(true, true).is_err());
}
