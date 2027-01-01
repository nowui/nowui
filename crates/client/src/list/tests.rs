use super::*;

const LIMITS: Limits = Limits {
    loaded: 8,
    expanded: 3,
    entities: 4,
    prepare: 2,
};
const ONE_ROW: Limits = Limits {
    expanded: 1,
    entities: 1,
    ..LIMITS
};
fn row(key: u64) -> (Row, f64) {
    (
        Row {
            key,
            instance: 1,
            kind: 1,
            revision: 1,
        },
        10.,
    )
}
fn view(offset: f64) -> View {
    View {
        offset,
        height: 20.,
    }
}

#[test]
fn stable_range_and_preparation_do_not_create_bindings() {
    let mut w = Window::new(LIMITS).unwrap();
    let rows = [row(0), row(1), row(2), row(3), row(4)];
    let initial = w.replace(&rows, view(0.), &[]).unwrap();
    assert_eq!(initial.visible, 0..2);
    assert_eq!(initial.bind.len(), 2);
    assert_eq!(w.prepare(2..4).unwrap().len(), 2);
    assert_eq!(w.prepare(2..5), Err(Error::Limit));
    assert_eq!(w.prepare(1..2), Err(Error::Invalid));
    let next = w.show(view(0.25), &[]).unwrap();
    assert_eq!(next.visible, 0..3);
    assert_eq!(next.bind.len(), 1);
    let stable = w.show(view(5.), &[]).unwrap();
    assert!(stable.bind.is_empty() && stable.unbind.is_empty());
    assert_eq!(w.bounds(2), Some((20., 10.)));
    let back = w.show(view(0.), &[]).unwrap();
    assert_eq!(back.unbind.len(), 1);
    assert!(!w.current(&next.bind[0]));
}

#[test]
fn fractional_row_tops_are_exact_half_open_boundaries() {
    let rows = (0..8).map(|k| (row(k).0, 62. / 3.)).collect::<Vec<_>>();
    let mut w = Window::new(LIMITS).unwrap();
    w.replace(&rows, view(0.), &[]).unwrap();
    let top = w.bounds(3).unwrap().0;
    assert_eq!(top, 62.);
    assert_eq!(w.show(view(top.next_down()), &[]).unwrap().visible, 2..4);
    assert_eq!(w.show(view(top), &[]).unwrap().visible, 3..4);
    assert_eq!(w.show(view(top.next_up()), &[]).unwrap().visible, 3..4);
    let above = top - 20.;
    assert_eq!(w.show(view(above.next_down()), &[]).unwrap().visible, 2..3);
    assert_eq!(w.show(view(above), &[]).unwrap().visible, 2..3);
    assert_eq!(w.show(view(above.next_up()), &[]).unwrap().visible, 2..4);
}

#[test]
fn projected_bounds_fit_one_row_including_the_last() {
    let mut w = Window::new(ONE_ROW).unwrap();
    for heights in [&[62. / 3.; 8][..], &[20.3, 60.]] {
        let rows: Vec<_> = heights
            .iter()
            .enumerate()
            .map(|(i, &h)| (row(i as u64).0, h))
            .collect();
        w.replace(&rows, view(0.), &[]).unwrap();
        for i in 0..rows.len() {
            let (offset, height) = w.bounds(i).unwrap();
            let frame = w.show(View { offset, height }, &[]).unwrap();
            assert_eq!((frame.offset, frame.visible), (offset, i..i + 1));
            if i + 1 < rows.len() {
                let taller = View {
                    offset,
                    height: height.next_up(),
                };
                assert_eq!(w.show(taller, &[]).unwrap_err(), Error::Limit);
            }
        }
    }
}

#[test]
fn measurement_preserves_the_last_position_before_a_boundary() {
    let rows = (0..25).map(|k| (row(k).0, 23.1)).collect::<Vec<_>>();
    let mut w = Window::new(Limits {
        loaded: rows.len(),
        ..LIMITS
    })
    .unwrap();
    w.replace(&rows, view(0.), &[]).unwrap();
    let now = view(w.bounds(24).unwrap().0.next_down());
    let before = w.show(now, &[]).unwrap();
    let after = w
        .measure(&[(before.bind[0].clone(), 23.1)], now, &[])
        .unwrap();
    assert_eq!(after.offset, now.offset);
    assert_eq!(after.visible, 23..25);
    assert!(after.bind.is_empty() && after.unbind.is_empty());
}

#[test]
fn shrinking_the_anchor_to_the_next_boundary_needs_only_one_entity() {
    let h = 61. / 3.;
    let mut rows = (0..8).map(|k| (row(k).0, h)).collect::<Vec<_>>();
    rows[5].1 = 40.;
    let mut w = Window::new(ONE_ROW).unwrap();
    w.replace(&rows, view(0.), &[]).unwrap();
    let now = View {
        offset: w.bounds(5).unwrap().0 + 25.,
        height: 10.,
    };
    let old = w.show(now, &[]).unwrap();
    let next = w.measure(&[(old.bind[0].clone(), h)], now, &[]).unwrap();
    assert_eq!(next.offset, w.bounds(6).unwrap().0);
    assert_eq!(next.visible, 6..7);
    assert_eq!(next.unbind, old.bind);
    assert_eq!(w.show(view(next.offset), &[]).unwrap().visible, 6..7);
}

#[test]
fn application_uses_current_anchor_after_user_scroll() {
    let mut w = Window::new(LIMITS).unwrap();
    let mut rows = [row(1), row(2), row(3), row(4), row(5)];
    rows[1].1 = 50.;
    let old = w.replace(&rows, view(5.), &[]).unwrap();
    let before = &old.bind[0];
    let now = view(25.);
    let changed = w.measure(&[(before.clone(), 17.)], now, &[]).unwrap();
    assert_eq!(changed.offset, 32.);
    assert_eq!(changed.visible, 1..2);
    assert!(!w.current(before));
    assert_eq!(
        w.measure(&[(before.clone(), 10.)], now, &[]).unwrap_err(),
        Error::Stale
    );
    rows.swap(1, 2);
    let f = w.replace(&rows, view(32.), &[]).unwrap();
    assert_eq!(f.offset, 35.);
    assert_eq!(f.visible, 2..3);
    assert!(f.bind.is_empty() && f.unbind.is_empty());
    let tail = w.replace(&rows[..2], view(f.offset), &[]).unwrap();
    assert_eq!(tail.offset, 0.);
    assert_eq!(tail.visible, 0..2);
}

#[test]
fn range_failure_does_not_partially_change_heights_or_instances() {
    let mut w = Window::new(Limits {
        expanded: 2,
        ..LIMITS
    })
    .unwrap();
    let first = w.replace(&[row(1), row(2), row(3)], view(0.), &[]).unwrap();
    assert_eq!(
        w.measure(&[(first.bind[0].clone(), 5.)], view(0.), &[])
            .unwrap_err(),
        Error::Limit
    );
    assert_eq!(w.bounds(1), Some((10., 10.)));
    assert!(w.current(&first.bind[0]));
    assert_eq!(
        w.replace(&[row(1), row(1)], view(0.), &[]).unwrap_err(),
        Error::Duplicate(1)
    );
    assert_eq!(
        w.replace(&[row(1); 9], view(0.), &[]).unwrap_err(),
        Error::Limit
    );
    assert_eq!(w.rows().len(), 3);
}

#[test]
fn retained_bindings_cost_slots_and_must_be_handed_off_before_replacement() {
    let mut w = Window::new(Limits {
        entities: 3,
        ..LIMITS
    })
    .unwrap();
    let mut rows = [row(1), row(2), row(3), row(4)];
    let f = w.replace(&rows, view(0.), &[]).unwrap();
    assert_eq!(w.show(view(20.), &f.bind).unwrap_err(), Error::Limit);
    let h = w.show(view(20.), &f.bind[..1]).unwrap();
    assert_eq!((h.bind.len(), h.unbind.len()), (2, 1));
    assert!(w.current(&f.bind[0]));
    assert!(!w.visible(&f.bind[0]));
    assert!(w.visible(&h.bind[0]));
    rows[0].0.instance += 1;
    assert_eq!(
        w.replace(&rows, view(20.), &f.bind[..1]).unwrap_err(),
        Error::Retained
    );
    w.replace(&rows, view(20.), &[]).unwrap();
    w.show(view(0.), &[]).unwrap();
    assert!(!w.current(&f.bind[0]));
    assert!(!w.current(&f.bind[1]));
}

#[test]
fn late_measurements_do_not_cross_lists_or_rebinds() {
    let mut a = Window::new(LIMITS).unwrap();
    let mut b = Window::new(LIMITS).unwrap();
    let mut rows = [row(1), row(2), row(3), row(4)];
    let first = a.replace(&rows, view(0.), &[]).unwrap();
    b.replace(&rows, view(0.), &[]).unwrap();
    let original = &first.bind[0];
    assert!(!b.current(original));
    a.show(view(20.), &[]).unwrap();
    let back = a.show(view(0.), &[]).unwrap();
    assert_ne!(original, &back.bind[0]);
    assert!(!a.current(original));
    rows[0].0.revision += 1;
    let revised = a.replace(&rows, view(0.), &[]).unwrap();
    assert_eq!(revised.unbind, back.bind[..1]);
    assert!(!a.current(&back.bind[0]));
    assert!(a.current(&back.bind[1]));
}
