use super::*;

fn node(reference: u32, parent: Option<usize>) -> Node {
    Node {
        reference,
        parent,
        key: reference.into(),
        kind: 1,
        mount: 1,
        content: None,
        paint: Some(1),
        semantics: Some(1),
        action: None,
        hit: None,
        geometry: None,
        measure: Some(1),
        reads: Box::new([]),
    }
}
fn frame(revision: u64) -> Frame {
    Frame {
        window: 1,
        revision,
        base: (revision > 1).then_some(revision - 1),
        nodes: Box::new([node(1, None), node(2, Some(0)), node(3, Some(1))]),
        effects: Box::new([]),
    }
}
fn initialized() -> Window {
    let w = Window::new(1);
    w.apply(&frame(1), |p| {
        assert!(p.base.is_none() && p.updates.len() == 3);
        assert!(p.updates.iter().all(|u| u.previous.is_none()));
        true
    })
    .unwrap();
    w
}

#[test]
fn only_the_latest_pending_frame_can_restore_a_baseline() {
    let window = initialized();
    let (old, ()) = window
        .prepare(&frame(2), |p| assert_eq!(p.base, Some(1)))
        .unwrap();
    assert_eq!(window.affected(1), Err(Error::Resync));
    let mut next = frame(3);
    next.nodes[0].reads = Box::new([1]);
    let (current, ()) = window
        .prepare(&next, |p| assert!(p.base.is_none()))
        .unwrap();
    assert_eq!(window.confirm(old), Err(Error::Stale));
    assert_eq!(window.affected(1), Err(Error::Resync));
    window.confirm(current).unwrap();
    assert_eq!(window.affected(1), Ok((3, vec![0])));
}

#[test]
fn independent_properties_and_upward_measurement() {
    let w = initialized();
    let mut f = frame(2);
    f.nodes[2].paint = Some(2);
    let check = |f: &mut Frame, expected: Changes| {
        w.apply(f, |p| {
            assert_eq!(p.updates.len(), 1);
            assert_eq!(p.updates[0].index, 2);
            assert_eq!(p.updates[0].changes, expected);
            true
        })
        .unwrap();
        f.base = Some(f.revision);
        f.revision += 1;
    };
    check(
        &mut f,
        Changes {
            paint: true,
            ..Changes::default()
        },
    );
    f.nodes[2].semantics = None;
    check(
        &mut f,
        Changes {
            semantics: true,
            ..Changes::default()
        },
    );
    f.nodes[2].action = Some(1);
    f.nodes[2].hit = Some(2);
    check(
        &mut f,
        Changes {
            action: true,
            hit: true,
            ..Changes::default()
        },
    );
    f.nodes[2].paint = Some(3);
    check(
        &mut f,
        Changes {
            paint: true,
            ..Changes::default()
        },
    );
    f.nodes[2].measure = Some(2);
    w.apply(&f, |p| {
        assert_eq!(p.updates.len(), 3);
        assert!(p.updates.iter().all(|u| u.changes.measure));
        true
    })
    .unwrap();
}

#[test]
fn subscriptions_and_independent_occurrences_survive_equal_values() {
    let w = initialized();
    for (revision, source) in [(2, 10), (3, 11)] {
        let mut f = frame(revision);
        f.nodes[1].reads = Box::new([source]);
        f.effects = Box::new([4, 5, 4]);
        assert_eq!(w.apply(&f, |p| p.updates.is_empty()), Ok(&[4, 5, 4][..]));
        assert_eq!(w.affected(source), Ok((revision, vec![1])));
        assert_eq!(w.apply(&f, |_| panic!()), Err(Error::Stale));
    }
    assert_eq!(w.affected(10), Ok((3, vec![])));
    let mut f = frame(4);
    f.nodes = Box::new([node(1, None)]);
    w.apply(&f, |p| p.removed == [2, 1] && p.updates[0].changes.measure)
        .unwrap();
    assert_eq!(w.affected(11), Ok((4, vec![])));
}

#[test]
fn identity_follows_parent_key_kind_and_mount() {
    let w = Window::new(1);
    let mut f = frame(1);
    f.nodes = Box::new([
        node(1, None),
        node(2, None),
        node(1, Some(0)),
        node(1, Some(1)),
    ]);
    w.apply(&f, |_| true).unwrap();
    f.revision = 2;
    f.base = Some(1);
    f.nodes.swap(0, 1);
    f.nodes[2].parent = Some(1);
    f.nodes[3].parent = Some(0);
    w.apply(&f, |p| {
        assert!(p.removed.is_empty());
        assert_eq!(p.updates.len(), 2);
        assert_eq!(p.updates[0].previous, Some(1));
        assert!(p.updates.iter().all(|u| u.changes.moved));
        true
    })
    .unwrap();
    f.revision = 3;
    f.base = Some(2);
    f.nodes[0].mount += 1;
    f.nodes[1].kind += 1;
    w.apply(&f, |p| {
        p.removed == [3, 2, 1, 0]
            && p.updates.len() == 4
            && p.updates.iter().all(|u| u.previous.is_none())
    })
    .unwrap();
}

#[test]
fn invalid_batches_do_not_retire_the_current_baseline() {
    let w = initialized();
    let mut f = frame(2);
    f.nodes[2].parent = Some(0);
    f.nodes[2].key = 2;
    assert_eq!(
        w.apply(&f, |_| panic!()),
        Err(Error::Duplicate {
            first: 2,
            second: 3
        })
    );
    f.nodes[2].parent = Some(2);
    assert_eq!(
        w.apply(&f, |_| panic!()),
        Err(Error::Invalid { reference: 3 })
    );
    f.nodes[2].parent = Some(1);
    f.nodes[1].reads = vec![1; MAX_READS + 1].into();
    assert_eq!(w.apply(&f, |_| panic!()), Err(Error::Limit));
    f = frame(2);
    f.window = 2;
    assert_eq!(w.apply(&f, |_| panic!()), Err(Error::Stale));
    assert_eq!(w.affected(1), Ok((1, vec![])));
}

#[test]
fn interrupted_install_blocks_reentry_and_requires_full_sync() {
    let w = initialized();
    let mut f = frame(2);
    f.effects = Box::new([7]);
    assert_eq!(
        w.apply(&f, |_| {
            assert_eq!(w.apply(&frame(3), |_| panic!()), Err(Error::Busy));
            assert_eq!(w.affected(1), Err(Error::Busy));
            false
        }),
        Err(Error::Resync)
    );
    assert_eq!(w.affected(1), Err(Error::Resync));
    assert_eq!(w.apply(&f, |_| panic!()), Err(Error::Stale));
    w.apply(&frame(3), |p| p.base.is_none() && p.updates.len() == 3)
        .unwrap();
    let mut stale = frame(4);
    stale.base = Some(1);
    assert_eq!(w.apply(&stale, |_| panic!()), Err(Error::Stale));
    stale.base = None;
    w.apply(&stale, |p| p.base.is_none() && p.previous.is_empty())
        .unwrap();
}

#[test]
fn moving_to_another_parent_replaces_the_instance_and_remeasures_both_paths() {
    let w = initialized();
    let mut f = frame(2);
    f.nodes[2].parent = Some(0);
    w.apply(&f, |p| {
        assert_eq!(p.removed, [2]);
        assert!(p.updates[0].changes.measure && p.updates[1].changes.measure);
        assert!(p.updates[2].previous.is_none());
        true
    })
    .unwrap();
}
