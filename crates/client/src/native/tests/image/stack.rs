use super::*;

pub(super) fn picture<S: From<&'static str>>() -> Image<S> {
    let mut i = image();
    i.reference = 4;
    i.source.reference = 5;
    i.fallback.as_mut().unwrap().reference = 6;
    i.width.reference = 7;
    i.height.reference = 8;
    i.access = ImageAccess::Decorative { reference: 9 };
    i
}

pub(super) fn page() -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::Stack {
            reference: 3,
            image: Box::new(picture()),
            text: Text {
                reference: 10,
                value: "a".into(),
            },
        },
    }
}

pub(super) fn stack_host() -> Host {
    let mut h = setup();
    h.capabilities.stack = true;
    h.capabilities.text = true;
    h
}

pub(super) fn entry(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    }
}

#[test]
fn only_the_fixed_pair_is_accepted_at_its_own_sites() {
    let bytes = encode(&page()).unwrap();
    let mut h = stack_host();
    let stats = verify(&h, h.target, &[entry(&bytes)]).unwrap();
    assert_eq!(
        (stats.nodes, stats.depth, stats.required),
        (10, 4, h.capabilities)
    );
    for site in [3, 4, 10] {
        h.capabilities = stack_host().capabilities;
        match site {
            3 => h.capabilities.stack = false,
            4 => h.capabilities.image = false,
            _ => h.capabilities.text = false,
        }
        let err = verify(&h, h.target, &[entry(&bytes)]).unwrap_err();
        assert_eq!(
            (err.reason, err.reference),
            (Reason::Capability, Some(site))
        );
    }
    let h = stack_host();
    let start = bytes
        .windows(5)
        .position(|w| w == [38, 3, 0, 0, 0])
        .unwrap();
    for (offset, bad, site) in [
        (start + 5, 1, 3),
        (start + 7, 3, 4),
        (bytes.len() - 7, 22, 10),
    ] {
        let mut changed = bytes.clone();
        changed[offset] = bad;
        let err = verify(&h, h.target, &[entry(&changed)]).unwrap_err();
        assert_eq!(
            (err.reason, err.reference),
            (Reason::Instruction, Some(site))
        );
    }
    let mut named = page();
    let Body::Stack { image, .. } = &mut named.body else {
        unreachable!()
    };
    image.access = ImageAccess::Label {
        reference: 9,
        value: "x".into(),
    };
    assert_eq!(encode(&named).unwrap_err().reference, Some(9));
}

#[test]
fn text_reusing_a_member_name_still_counts_against_the_same_budget() {
    let mut h = stack_host();
    let bytes = encode(&page()).unwrap();
    h.limits.text_bytes = 2 * "src/resources/a.svg".len() + 3;
    verify(&h, h.target, &[entry(&bytes)]).unwrap();
    h.limits.text_bytes -= 1;
    let err = verify(&h, h.target, &[entry(&bytes)]).unwrap_err();
    assert_eq!((err.reason, err.reference), (Reason::Budget, Some(10)));
}

#[test]
fn complete_paragraph_and_picture_share_the_origin_but_keep_their_sizes() {
    use crate::layout::{ContentArea, PlacementError::*, place_stack};
    use crate::text::{self, Metrics, Mode, Origin, Overflow, Paragraph, Window};

    struct Lines(bool);
    impl Paragraph for Lines {
        fn metrics(&self) -> Metrics {
            Metrics {
                width: 5.,
                height: 6.,
                first: 2.,
                last: 5.,
                lines: 2,
                truncated: self.0,
            }
        }
        fn bytes(&self) -> usize {
            1
        }
        fn visible_cluster(&self, _: [f64; 2]) -> Option<std::ops::Range<usize>> {
            unreachable!()
        }
    }
    let view = View::Stack {
        reference: 3,
        image: Box::new(picture()),
        text: Label {
            reference: 10,
            value: "ab",
        },
    };
    let area = ContentArea {
        size: [5., 6.],
        rtl: true,
        environment: 1,
    };
    let current = |_: Origin, _: &text::Input| true;
    let input = text::Input {
        engine: 1,
        environment: 1,
        raw: "ab".into(),
        rich: 0,
        font: 1,
        fallback: 1,
        scale: 1.,
        weight: 400,
        spacing: 0.,
        language: "und".into(),
        rtl: true,
        max_width: 5.,
        width: 5.,
        height: 6.,
        width_mode: Mode::Max,
        height_mode: Mode::Max,
        lines: 2,
        overflow: Overflow::Clip,
        inline: Box::new([]),
        sensitive: false,
        link: None,
    };
    let origin = Origin {
        page: 1,
        node: 10,
        mount: 2,
        revision: 3,
    };
    let mut w = Window::new(1, 128);
    let ticket = w.request(origin, input.clone(), Box::new([])).unwrap();
    w.accept(&ticket, Lines(false), &current).unwrap();
    let place = |a| place_stack(&view, a, &w, &ticket, &current);
    let [root, image, text] = place(area).unwrap();
    assert_eq!(
        (root.reference, image.reference, text.reference),
        (3, 4, 10)
    );
    assert_eq!(root.size, [5., 6.]);
    assert_eq!((image.origin, image.size), ([1., 0.], [4., 5.]));
    assert_eq!((text.origin, text.size), ([0., 0.], [5., 6.]));
    assert_eq!(
        place(ContentArea {
            size: [5., 5.],
            ..area
        }),
        Err(Insufficient {
            reference: 10,
            axis: 1,
            available: 5.,
            required: 6.
        })
    );
    assert_eq!(
        place(ContentArea {
            size: [6., 6.],
            ..area
        }),
        Err(Remeasure {
            reference: 10,
            width: 6.
        })
    );
    assert_eq!(place(ContentArea { rtl: false, ..area }), Err(Stale(10)));
    assert_eq!(
        place_stack(&view, area, &w, &ticket, &|_, _| false),
        Err(Stale(10))
    );
    let cut = w.request(origin, input, Box::new([])).unwrap();
    w.accept(&cut, Lines(true), &current).unwrap();
    assert_eq!(
        place_stack(&view, area, &w, &ticket, &current),
        Err(Stale(10))
    );
    assert_eq!(
        place_stack(&view, area, &w, &cut, &current),
        Err(Invalid(10))
    );
}
