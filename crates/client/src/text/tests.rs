use super::*;

fn origin(page: u64, node: u64) -> Origin {
    Origin {
        page,
        node,
        mount: 1,
        revision: 1,
    }
}
fn current(_: Origin, _: &Input) -> bool {
    true
}
fn input() -> Input {
    Input {
        engine: 1,
        environment: 1,
        raw: "x😀".into(),
        rich: 1,
        font: 1,
        fallback: 2,
        scale: 1.,
        weight: 400,
        spacing: 0.,
        language: "und".into(),
        rtl: false,
        max_width: 9.,
        width: 8.,
        height: 6.,
        width_mode: Mode::Exact,
        height_mode: Mode::Max,
        lines: 1,
        overflow: Overflow::Clip,
        inline: Box::new([]),
        sensitive: false,
        link: Some(1..5),
    }
}

#[derive(Clone, Copy)]
struct Fake {
    width: f64,
    cost: usize,
}
const HOST: Fake = Fake { width: 8., cost: 4 };
impl Paragraph for Fake {
    fn metrics(&self) -> Metrics {
        Metrics {
            width: self.width,
            height: 4.,
            first: 2.,
            last: 2.,
            lines: 1,
            truncated: false,
        }
    }
    fn bytes(&self) -> usize {
        self.cost
    }
    fn visible_cluster(&self, [x, _]: [f64; 2]) -> Option<Range<usize>> {
        Some(if x < 1. {
            0..1
        } else if x < 2. {
            1..3
        } else {
            1..5
        })
    }
}

#[test]
fn page_and_authority_boundaries() {
    let mut w = Window::<Fake>::new(5, 128);
    for (page, node, sensitive) in [
        (1, 1, false),
        (2, 1, false),
        (1, 2, true),
        (1, 3, true),
        (2, 2, true),
    ] {
        w.request(
            origin(page, node),
            Input {
                sensitive,
                ..input()
            },
            Box::new([]),
        )
        .unwrap();
    }
    let counts: Vec<_> = w
        .batches(&current)
        .iter()
        .map(|b| (b.sensitive_page, b.tickets.len()))
        .collect();
    assert_eq!(counts, [(None, 2), (Some(1), 2), (Some(2), 1)]);
    let allowed = |o: Origin, _: &Input| o.page == 1;
    assert_eq!(w.batches(&allowed).len(), 2);
    let denied = w.batches(&current)[2].tickets[0].clone();
    assert_eq!(w.accept(&denied, HOST, &allowed), Err(Error::Stale));
}

#[test]
fn original_ticket_and_visible_cluster_only() {
    let mut w = Window::new(1, 12);
    let ask = |w: &mut Window<Fake>| w.request(origin(1, 1), input(), Box::new([])).unwrap();
    let a = ask(&mut w);
    let b = ask(&mut w);
    assert_eq!(w.accept(&a, HOST, &current), Err(Error::Stale));
    assert_eq!(
        w.accept(&b, Fake { cost: 5, ..HOST }, &current),
        Err(Error::Limit)
    );
    assert_eq!(
        w.accept(&b, Fake { width: 7.9, ..HOST }, &current),
        Err(Error::Invalid)
    );
    w.accept(&b, HOST, &current).unwrap();
    assert_eq!(w.accept(&b, HOST, &current), Err(Error::Stale));
    assert!(w.hit(&b, [2., 0.], &current));
    for p in [[0., 0.], [1., 0.], [8., 0.], [3., 4.], [f64::NAN, 0.]] {
        assert!(!w.hit(&b, p, &current));
    }
    assert!(!w.hit(&b, [2., 0.], &|_, _| false));
    assert!(w.get(&b, &|_, _| false).is_none());
    w.remove(&a);
    assert!(w.get(&b, &current).is_some());
    w.remove(&b);
    assert!(w.get(&b, &current).is_none());
    let c = ask(&mut w);
    w.accept(&c, HOST, &current).unwrap();
}

#[test]
fn losing_authority_during_measurement_or_hit_prevents_delivery() {
    fn once() -> impl Fn(Origin, &Input) -> bool {
        let fresh = std::cell::Cell::new(true);
        move |_, _| fresh.replace(false)
    }
    let mut w = Window::new(1, 12);
    let t = w.request(origin(1, 1), input(), Box::new([])).unwrap();
    assert_eq!(w.accept(&t, HOST, &once()), Err(Error::Stale));
    assert!(w.get(&t, &current).is_none());
    w.accept(&t, HOST, &current).unwrap();
    assert!(!w.hit(&t, [2., 0.], &once()));
}

#[test]
fn invalidate_only_actual_dependencies() {
    let mut w = Window::new(2, 128);
    let a = w
        .request(origin(1, 1), input(), Box::new([Dependency::Image(1)]))
        .unwrap();
    let b = w
        .request(origin(1, 2), input(), Box::new([Dependency::Font(1)]))
        .unwrap();
    w.accept(&a, HOST, &current).unwrap();
    assert_eq!(w.invalidate(Dependency::Font(1)), [origin(1, 2)]);
    assert_eq!(w.accept(&b, HOST, &current), Err(Error::Stale));
    assert!(w.get(&a, &current).is_some());
    assert_eq!(w.invalidate(Dependency::Image(1)), [origin(1, 1)]);
    assert!(w.get(&a, &current).is_none());
}

#[test]
fn surrogate_interiors_are_not_offsets() {
    assert_eq!(byte_range("x😀", 1..3), Some(1..5));
    for span in [0..2, 2..3, 1..4] {
        assert_eq!(byte_range("x😀", span), None);
    }
}

#[test]
fn windows_do_not_accept_each_others_results_and_a_failed_change_retires_the_old_ticket() {
    let mut a = Window::new(1, 12);
    let mut b = Window::new(1, 12);
    let node = origin(1, 1);
    let ticket = a.request(node, input(), Box::new([])).unwrap();
    b.request(node, input(), Box::new([])).unwrap();
    assert_eq!(b.accept(&ticket, HOST, &current), Err(Error::Stale));
    a.accept(&ticket, HOST, &current).unwrap();
    let changed = Input {
        width: f64::NAN,
        ..input()
    };
    assert!(matches!(
        a.request(node, changed, Box::new([])),
        Err(Error::Invalid)
    ));
    assert!(a.get(&ticket, &current).is_none());
}
