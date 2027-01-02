use super::*;
use crate::text::{Input, Metrics, Mode, Origin, Overflow};

const AREA: ContentArea = ContentArea {
    size: [40., 30.],
    environment: 1,
    rtl: false,
};
const STYLE: PairMetrics = PairMetrics {
    environment: 1,
    line_heights: [8., 6.],
    ink: [1., 14.],
    inset: 2.,
    gap: 2.,
    spacing: 1.,
};
const PAIR: TextPair<'_> = TextPair {
    reference: 1,
    leading: 2,
    title: Label {
        reference: 3,
        value: "a",
    },
    badge: Some((4, [3., 4.])),
    description: Label {
        reference: 5,
        value: "b",
    },
    indicator: (6, 4.),
};

struct Lines(Metrics);
impl Paragraph for Lines {
    fn metrics(&self) -> Metrics {
        self.0
    }
    fn bytes(&self) -> usize {
        1
    }
    fn visible_cluster(&self, _: [f64; 2]) -> Option<std::ops::Range<usize>> {
        unreachable!()
    }
}

fn measure(
    w: &mut Window<Lines>,
    label: Label<'_>,
    width: f64,
    lines: u32,
    rtl: bool,
    cut: bool,
) -> Ticket {
    let origin = Origin {
        page: 1,
        node: label.reference.into(),
        mount: 1,
        revision: 1,
    };
    let input = Input {
        engine: 1,
        environment: 1,
        raw: label.value.into(),
        rich: 0,
        font: 1,
        fallback: 1,
        scale: 1.,
        weight: 400,
        spacing: 0.,
        language: "und".into(),
        rtl,
        max_width: width,
        width,
        height: 30.,
        width_mode: Mode::Exact,
        height_mode: Mode::Max,
        lines,
        overflow: Overflow::Clip,
        inline: Box::new([]),
        sensitive: false,
        link: None,
    };
    let ticket = w.request(origin, input, Box::new([])).unwrap();
    let height = f64::from(lines) * if label.reference == 3 { 8. } else { 6. };
    let result = Metrics {
        width,
        height,
        first: 4.,
        last: if lines == 1 { 4. } else { height - 2. },
        lines,
        truncated: cut,
    };
    w.accept(&ticket, Lines(result), &|_, _| true).unwrap();
    ticket
}

#[test]
fn only_title_reserves_the_badge_and_extra_lines_keep_the_leading_square() {
    assert_eq!(PAIR.widths(AREA, &STYLE), Ok([11., 15.]));
    assert_eq!(
        TextPair {
            badge: None,
            ..PAIR
        }
        .widths(AREA, &STYLE),
        Ok([15., 15.])
    );
    for rtl in [false, true] {
        let mut w = Window::new(2, 128);
        let area = ContentArea { rtl, ..AREA };
        let a = measure(&mut w, PAIR.title, 11., 1, rtl, false);
        for count in [1, 3] {
            let b = measure(&mut w, PAIR.description, 15., count, rtl, false);
            let frames = PAIR
                .place(area, &STYLE, &w, [&a, &b], &|_, _| true)
                .unwrap();
            assert!(frames.iter().map(|f| f.reference).eq(1..=6));
            let h = 9. + f64::from(count) * 6.;
            assert_eq!(frames[0].size, [40., h]);
            assert_eq!(frames[1].size, [13.; 2]);
            for (f, (x, y)) in frames[1..].iter().zip([
                (2., 1.),
                (17., 0.),
                (29., 2.),
                (17., 9.),
                (34., (h - 4.) / 2.),
            ]) {
                assert_eq!(f.origin, [if rtl { 40. - x - f.size[0] } else { x }, y]);
            }
        }
    }
}

#[test]
fn no_partial_placement_after_resize_or_invalidation() {
    let mut w = Window::new(2, 128);
    let a = measure(&mut w, PAIR.title, 11., 1, false, false);
    let b = measure(&mut w, PAIR.description, 15., 1, false, false);
    let place = |size| {
        PAIR.place(
            ContentArea { size, ..AREA },
            &STYLE,
            &w,
            [&a, &b],
            &|_, _| true,
        )
    };
    assert!(matches!(
        place([29., 30.]),
        Err(Insufficient { axis: 0, .. })
    ));
    assert!(matches!(
        place([40., 14.]),
        Err(Insufficient { axis: 1, .. })
    ));
    assert_eq!(
        place([41., 30.]),
        Err(Remeasure {
            reference: 3,
            width: 12.
        })
    );
    assert_eq!(
        PAIR.widths(
            ContentArea {
                environment: 2,
                ..AREA
            },
            &STYLE
        ),
        Err(Stale(1))
    );
    assert_eq!(
        PAIR.place(AREA, &STYLE, &w, [&b, &a], &|_, _| true),
        Err(Stale(3))
    );
    let cut = measure(&mut w, PAIR.description, 15., 1, false, true);
    assert_eq!(
        PAIR.place(AREA, &STYLE, &w, [&a, &b], &|_, _| true),
        Err(Stale(5))
    );
    assert_eq!(
        PAIR.place(AREA, &STYLE, &w, [&a, &cut], &|_, _| true),
        Err(Invalid(5))
    );
}
