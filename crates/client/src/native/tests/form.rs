use super::*;

fn text(reference: u32, value: &str) -> Text {
    Text {
        reference,
        value: value.into(),
    }
}

fn form(button: bool) -> TextForm {
    let extra = u32::from(button);
    TextForm {
        state: 3,
        initial: text(4, "v"),
        form: 5,
        name: text(6, "k"),
        value: text(7, "v"),
        event: 8,
        parameter: 9,
        update: 10,
        receiver: 11,
        argument: 12,
        item: 13 + extra,
        field: 14 + extra,
        label: text(15 + extra, "v"),
        input: 16 + extra,
        submitter: button.then(|| FormSubmitter {
            column: 13,
            button: 18,
            kind: 19,
            text: text(20, "v"),
        }),
        echo: 17 + 4 * extra,
    }
}

fn pack(form: TextForm) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::TextForm(form),
    })
}

fn reader() -> Host {
    let mut h = host();
    h.target = Target::MacOs;
    h.capabilities.state = true;
    h.capabilities.input = true;
    h.capabilities.text_form = true;
    h.capabilities.column = true;
    h
}

fn check(h: &Host, bytes: &[u8], refs: &[u32]) -> Result<Verified, Failure> {
    verify(
        h,
        h.target,
        &[Block {
            bytes,
            references: refs,
        }],
    )
}

#[test]
fn initial_values_are_independent_and_each_literal_is_charged() {
    for button in [false, true] {
        let mut h = reader();
        let bytes = pack(form(button)).unwrap();
        let end = if button { 21 } else { 17 };
        let refs: Vec<_> = (1..=end).collect();
        h.limits.text_bytes = if button { 5 } else { 4 };
        let (stats, Some(View::TextForm(s))) = codec::inspect(
            &h,
            h.target,
            &[Block {
                bytes: &bytes,
                references: &refs,
            }],
            Some(0),
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            (stats.nodes, stats.depth),
            (end as usize, if button { 6 } else { 5 })
        );
        assert_eq!(stats.scratch_bytes, 2 * size_of::<&str>());
        assert!(stats.required.text_form && stats.required.input && stats.required.text);
        assert_eq!(
            (stats.required.column, stats.required.button),
            (button, button)
        );
        assert_eq!(
            (s.initial.reference, s.value.reference, s.echo),
            (4, 7, end)
        );
        assert_eq!(s.submitter.map(|b| b.text.reference), button.then_some(20));
        h.limits.text_bytes -= 1;
        let e = check(&h, &bytes, &refs).unwrap_err();
        assert_eq!(
            (e.reason, e.reference),
            (Reason::Budget, Some(if button { 20 } else { 15 }))
        );
    }
}

#[test]
fn form_requires_its_own_capability_and_the_actual_controls() {
    let bytes = pack(form(true)).unwrap();
    let refs: Vec<_> = (1..=21).collect();
    for target in [
        Target::Windows,
        Target::Linux,
        Target::Ios,
        Target::Android,
        Target::HarmonyOs,
    ] {
        let h = Host { target, ..reader() };
        let e = check(&h, &bytes, &refs).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(5)));
    }
    for site in [5, 13, 17, 18, 21] {
        let mut h = reader();
        let c = &mut h.capabilities;
        match site {
            5 => c.text_form = false,
            13 => c.column = false,
            17 => c.input = false,
            18 => c.button = false,
            _ => c.text = false,
        }
        let e = check(&h, &bytes, &refs).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(site)));
    }
    assert!(
        serde_json::to_value(host().capabilities)
            .unwrap()
            .get("textForm")
            .is_none()
    );
}

#[test]
fn invalid_draft_and_malformed_button_are_rejected_at_their_own_sites() {
    let mut bad = form(false);
    bad.name.value = "__proto__".into();
    assert_eq!(pack(bad).unwrap_err().reference, Some(6));
    let mut bad = form(true);
    bad.value.value = "x\ny".into();
    assert_eq!(pack(bad).unwrap_err().reference, Some(7));
    let mut bad = form(true);
    bad.submitter.as_mut().unwrap().text.value = "\u{feff}".into();
    assert_eq!(pack(bad).unwrap_err().reference, Some(20));

    let bytes = pack(form(true)).unwrap();
    let refs: Vec<_> = (1..=21).collect();
    for (tag, site, offset) in [(12, 13, 5), (4, 18, 0), (50, 19, 0), (3, 20, 0)] {
        let mut bad = bytes.clone();
        let at = bad
            .windows(5)
            .position(|v| v == [tag, site, 0, 0, 0])
            .unwrap();
        bad[at + offset] = 0;
        let e = check(&reader(), &bad, &refs).unwrap_err();
        assert_eq!(
            (e.reason, e.reference),
            (Reason::Instruction, Some(site.into()))
        );
    }
}

#[test]
fn switch_form_keeps_both_results_and_requires_its_own_controls() {
    let bytes = encode(&Page {
        page: 1,
        content: 2,
        body: Body::SwitchForm(SwitchForm {
            state: 3,
            initial: text(4, "v"),
            form: 5,
            name: text(6, "k"),
            value: Flag {
                reference: 7,
                value: true,
            },
            event: 8,
            parameter: 9,
            update: 10,
            receiver: 11,
            argument: 12,
            when_true: text(13, ""),
            when_false: text(14, "\r"),
            item: 16,
            field: 17,
            label: text(18, "v"),
            input: 19,
            submitter: FormSubmitter {
                column: 15,
                button: 20,
                kind: 21,
                text: text(22, "v"),
            },
            echo: 23,
        }),
    })
    .unwrap();
    let refs: Vec<_> = (1..=23).collect();
    let mut h = reader();
    h.capabilities.switch_input = true;
    assert_eq!(check(&h, &bytes, &refs).unwrap_err().reference, Some(5));
    h.capabilities.switch_form = true;
    h.capabilities.input = false;
    h.capabilities.text_form = false;
    h.limits.text_bytes = 5;
    let (stats, Some(View::SwitchForm(s))) = codec::inspect(
        &h,
        h.target,
        &[Block {
            bytes: &bytes,
            references: &refs,
        }],
        Some(0),
    )
    .unwrap() else {
        panic!()
    };
    assert_eq!((stats.nodes, stats.depth), (23, 6));
    assert!(s.value.value && stats.required.switch_form && stats.required.switch_input);
    assert_eq!((s.when_true.value, s.when_false.value), ("", "\r"));
    assert_eq!((s.when_true.reference, s.when_false.reference), (13, 14));
    for site in [15, 19, 20, 23] {
        let mut h = Host { ..h };
        match site {
            15 => h.capabilities.column = false,
            19 => h.capabilities.switch_input = false,
            20 => h.capabilities.button = false,
            _ => h.capabilities.text = false,
        }
        let e = check(&h, &bytes, &refs).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(site)));
    }
    h.limits.text_bytes = 4;
    assert_eq!(check(&h, &bytes, &refs).unwrap_err().reference, Some(22));
    let mut invalid = bytes.clone();
    let flag = bytes
        .windows(5)
        .position(|s| s == [39, 7, 0, 0, 0])
        .unwrap();
    invalid[flag + 5] = 2;
    let e = check(&h, &invalid, &refs).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Options, Some(7)));
}
