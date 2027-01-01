use super::*;

const TARGET: Target = Target {
    window: 1,
    display: 1,
    node: 2,
    instance: 3,
    interaction: 4,
};
const CURRENT: Observed = Observed {
    target: TARGET,
    allowed: true,
    expanded: true,
    mount: Some(5),
    focused: true,
};

fn rect(top: f64, bottom: f64) -> Rect {
    Rect {
        left: 0.,
        right: 100.,
        top,
        bottom,
    }
}
fn scroll(owner: u64, offset: f64, max_offset: f64) -> Scroll {
    Scroll {
        owner,
        mount: 1,
        viewport: rect(0., 100.),
        offset,
        max_offset,
    }
}
fn view<'a>(target: Rect, scrolls: &'a [Scroll], covers: &'a [Rect]) -> View<'a> {
    View {
        visible: rect(0., 100.),
        target,
        scrolls,
        covers,
    }
}

#[test]
fn require_each_actual_step_then_place_once() {
    let mut w = Window::default();
    let t = w.request(TARGET);
    let mut now = Observed {
        expanded: false,
        mount: None,
        focused: false,
        ..CURRENT
    };
    for step in [Step::Expand, Step::Wait] {
        assert_eq!(w.next(&t, now, None), Ok(step));
    }
    now.expanded = true;
    assert_eq!(w.next(&t, now, None), Ok(Step::Mount));
    now.mount = Some(5);
    assert_eq!(w.next(&t, now, None), Ok(Step::Focus));
    assert_eq!(w.next(&t, now, None), Ok(Step::Wait));
    assert_eq!(w.next(&t, CURRENT, None), Ok(Step::Wait));
    assert_eq!(
        w.next(&t, CURRENT, Some(view(rect(1., 2.), &[], &[]))),
        Ok(Step::Place(vec![]))
    );
    assert_eq!(w.next(&t, CURRENT, None), Err(Error::Stale));
}

#[test]
fn takeover_transfer_and_remount_invalidate_late_geometry() {
    let mut w = Window::default();
    let t = w.request(TARGET);
    w.take_over();
    assert_eq!(w.next(&t, CURRENT, None), Err(Error::Stale));
    for late in [
        Observed {
            target: Target {
                window: 2,
                ..TARGET
            },
            ..CURRENT
        },
        Observed {
            target: Target {
                interaction: 5,
                ..TARGET
            },
            ..CURRENT
        },
        Observed {
            target: Target {
                instance: 9,
                ..TARGET
            },
            ..CURRENT
        },
        Observed {
            allowed: false,
            ..CURRENT
        },
        Observed {
            focused: false,
            ..CURRENT
        },
        Observed {
            mount: Some(6),
            ..CURRENT
        },
    ] {
        let active = w.request(TARGET);
        assert_eq!(w.next(&t, CURRENT, None), Err(Error::Stale));
        assert_eq!(w.next(&active, CURRENT, None), Ok(Step::Wait));
        assert_eq!(
            w.next(&active, late, Some(view(rect(1., 2.), &[], &[]))),
            Err(Error::Stale)
        );
        assert_eq!(w.next(&active, CURRENT, None), Err(Error::Stale));
    }
}

#[test]
fn nearest_first_and_docked_inset_is_not_subtracted_twice() {
    let chain = [scroll(1, 3., 8.), scroll(2, 0., 50.)];
    let docked = rect(75., 100.);
    let mut v = view(rect(80., 90.5), &chain, std::slice::from_ref(&docked));
    v.visible.bottom = 75.;
    assert_eq!(
        v.place(),
        Ok(vec![
            Move {
                owner: 1,
                mount: 1,
                offset: 8.
            },
            Move {
                owner: 2,
                mount: 1,
                offset: 10.5
            }
        ])
    );
    let inner = Scroll {
        viewport: rect(20., 60.),
        ..chain[0]
    };
    assert_eq!(
        view(rect(60., 70.), &[inner, chain[1]], &[]).place(),
        Err(Error::Obstructed)
    );
}

#[test]
fn floating_keyboard_and_overlaps_only_exclude_actual_intersections() {
    let chain = [scroll(1, 30., 60.)];
    let field = Rect {
        right: 20.,
        ..rect(50., 60.)
    };
    let side = Rect {
        left: 20.,
        ..rect(40., 65.)
    };
    assert_eq!(view(field, &chain, &[side]).place(), Ok(vec![]));
    let keyboard = rect(40., 65.);
    assert_eq!(
        view(field, &chain, &[keyboard]).place(),
        Ok(vec![Move {
            owner: 1,
            mount: 1,
            offset: 15.
        }])
    );
    let strip = rect(63., 78.);
    for covers in [[keyboard, strip], [strip, keyboard]] {
        assert_eq!(
            view(field, &chain, &covers).place(),
            Ok(vec![Move {
                owner: 1,
                mount: 1,
                offset: 50.
            }])
        );
    }
    assert_eq!(
        view(field, &[], &[keyboard]).place(),
        Err(Error::Obstructed)
    );
}

#[test]
fn invalid_or_duplicate_scroll_owners_and_oversized_inputs_stop() {
    let s = scroll(1, 0., 1.);
    assert_eq!(
        view(rect(1., 2.), &[s, s], &[]).place(),
        Err(Error::Invalid)
    );
    assert_eq!(
        view(rect(1., 2.), &[scroll(1, 2., 1.)], &[]).place(),
        Err(Error::Invalid)
    );
    assert_eq!(
        view(rect(f64::NAN, 2.), &[], &[]).place(),
        Err(Error::Invalid)
    );
    assert_eq!(
        view(rect(1., 2.), &[], &[rect(4., 5.); 33]).place(),
        Err(Error::Limit)
    );
}

#[test]
fn equal_distance_prefers_the_inner_owner() {
    let chain = [scroll(1, 0., 20.), scroll(2, 20., 20.)];
    assert_eq!(
        view(rect(45., 55.), &chain, &[rect(40., 60.)]).place(),
        Ok(vec![Move {
            owner: 1,
            mount: 1,
            offset: 15.
        }])
    );
}
