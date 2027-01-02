use super::*;

fn dialog() -> Dialog {
    let text = |reference| Text {
        reference,
        value: "同".into(),
    };
    let flag = |reference, value| Flag { reference, value };
    Dialog {
        open: 3,
        open_initial: flag(4, false),
        result: 5,
        initial: text(6),
        button: 7,
        caption: text(8),
        event: 9,
        show: 10,
        show_value: flag(11, true),
        read: 12,
        panel: 13,
        open_read: 14,
        title: text(15),
        body: text(16),
        confirm: 17,
        update: 18,
        value: text(19),
        finish: 20,
        finish_value: flag(21, false),
        cancel: 22,
        dismiss: 23,
        dismiss_value: flag(24, false),
    }
}

fn pack(d: Dialog) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::Dialog(d),
    })
}

fn reader() -> Host {
    Host {
        target: Target::MacOs,
        capabilities: Capabilities {
            content: true,
            state: true,
            button: true,
            text: true,
            dialog: true,
            ..Default::default()
        },
        limits: MAX,
    }
}

#[test]
fn equal_text_keeps_separate_decisions_and_requires_dialog() {
    let bytes = pack(dialog()).unwrap();
    let refs = (1..=24).collect::<Vec<_>>();
    let blocks = [Block {
        bytes: &bytes,
        references: &refs,
    }];
    let mut h = reader();
    h.limits.text_bytes = 15;
    let (stats, Some(View::Dialog(d))) = codec::inspect(&h, h.target, &blocks, Some(0)).unwrap()
    else {
        panic!()
    };
    assert_eq!(stats.required, h.capabilities);
    assert_eq!(
        (stats.nodes, stats.depth, stats.scratch_bytes),
        (24, 4, size_of::<&str>())
    );
    assert_eq!((d.read, d.open_read), (12, 14));
    assert_eq!((d.event, d.confirm, d.cancel), (9, 17, 22));
    assert_eq!((d.show, d.update, d.finish, d.dismiss), (10, 18, 20, 23));
    assert_eq!(
        [
            d.initial.reference,
            d.caption.reference,
            d.title.reference,
            d.body.reference,
            d.value.reference
        ],
        [6, 8, 15, 16, 19]
    );
    let mut old = reader();
    old.capabilities.dialog = false;
    old.capabilities.switch_input = true;
    for other in [
        old,
        Host {
            target: Target::Ios,
            ..reader()
        },
    ] {
        let e = verify(&other, other.target, &blocks).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(13)));
    }
    h.limits.text_bytes -= 1;
    let e = verify(&h, h.target, &blocks).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Budget, Some(19)));
}

#[test]
fn dialog_opens_only_from_the_trigger_and_both_decisions_close() {
    let h = reader();
    let refs = (1..=24).collect::<Vec<_>>();
    for site in [4, 11, 21, 24] {
        let mut d = dialog();
        let flag = match site {
            4 => &mut d.open_initial,
            11 => &mut d.show_value,
            21 => &mut d.finish_value,
            _ => &mut d.dismiss_value,
        };
        flag.value = !flag.value;
        let e = pack(d).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Options, Some(site)));
        let mut bytes = pack(dialog()).unwrap();
        let tag = if site == 4 { 39 } else { 63 };
        let offset = bytes
            .windows(5)
            .position(|s| s == [tag, site as u8, 0, 0, 0])
            .unwrap()
            + 5;
        bytes[offset] ^= 1;
        let e = verify(
            &h,
            h.target,
            &[Block {
                bytes: &bytes,
                references: &refs,
            }],
        )
        .unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Options, Some(site)));
    }
}
