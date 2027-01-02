use super::*;

fn group(keys: &[&str], selected: &[&str], disabled: Option<bool>) -> ChoiceInput {
    ChoiceInput {
        state: 3,
        initial: 4,
        selected: selected.iter().map(|s| s.to_string()).collect(),
        input: 5,
        kind: ChoiceKind::Checkbox,
        read: 6,
        label: Text {
            reference: 7,
            value: "L".into(),
        },
        event: 8,
        disabled: disabled.map(|value| Flag {
            reference: 9,
            value,
        }),
        options: keys
            .iter()
            .enumerate()
            .map(|(i, key)| ChoiceOption {
                reference: 9 + u32::from(disabled.is_some()) + i as u32,
                key: key.to_string(),
                label: "L".into(),
            })
            .collect(),
    }
}

fn pack(group: ChoiceInput) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::ChoiceInput(group),
    })
}

fn reader() -> Host {
    let mut h = host();
    h.capabilities.state = true;
    h.capabilities.choice_input = true;
    h
}

fn check(h: &Host, bytes: &[u8], n: u32) -> Result<Verified, Failure> {
    let refs: Vec<_> = (1..=n).collect();
    verify(
        h,
        h.target,
        &[Block {
            bytes,
            references: &refs,
        }],
    )
}

#[test]
fn selection_keeps_exact_keys_and_initial_order_with_equal_labels() {
    let bytes = pack(group(
        &["e\u{301}", "é", " "],
        &["é", "e\u{301}"],
        Some(false),
    ))
    .unwrap();
    let h = reader();
    let refs: Vec<_> = (1..=12).collect();
    let (stats, view) = codec::inspect(
        &h,
        h.target,
        &[Block {
            bytes: &bytes,
            references: &refs,
        }],
        Some(0),
    )
    .unwrap();
    assert_eq!((stats.nodes, stats.depth), (12, 4));
    assert_eq!(
        stats.required,
        Capabilities {
            content: true,
            state: true,
            choice_input: true,
            disabled: true,
            ..Default::default()
        }
    );
    let Some(View::ChoiceInput(value)) = view else {
        panic!()
    };
    assert_eq!(value.selected, ["é", "e\u{301}"]);
    assert_eq!(
        value.disabled,
        Some(Flag {
            reference: 9,
            value: false
        })
    );
    assert_eq!(
        value
            .options
            .iter()
            .map(|v| (v.reference, v.key, v.label))
            .collect::<Vec<_>>(),
        [(10, "e\u{301}", "L"), (11, "é", "L"), (12, " ", "L")]
    );
    assert!(std::ptr::eq(value.selected[0], value.options[1].key));
    let mut limited = h;
    limited.capabilities.disabled = false;
    assert_eq!(check(&limited, &bytes, 12).unwrap_err().reference, Some(9));
    limited.capabilities.choice_input = false;
    limited.capabilities.switch_input = true;
    assert_eq!(check(&limited, &bytes, 12).unwrap_err().reference, Some(5));
    assert!(
        serde_json::to_value(limited.capabilities)
            .unwrap()
            .get("choiceInput")
            .is_none()
    );
}

#[test]
fn selection_requires_a_complete_subset_and_distinct_ranks() {
    let h = reader();
    let empty = pack(group(&[], &[], None)).unwrap();
    assert!(!check(&h, &empty, 8).unwrap().required.disabled);
    let mut single = group(&["a"], &[], None);
    single.kind = ChoiceKind::Radio;
    assert_eq!(pack(single).unwrap_err().reference, Some(4));
    for keys in [&["a", "a"], &["b", "x"]] {
        assert_eq!(
            pack(group(&["a", "b"], keys, None)).unwrap_err().reference,
            Some(4)
        );
    }
    for key in ["", "a"] {
        assert_eq!(
            pack(group(&["a", key], &[], None)).unwrap_err().reference,
            Some(10)
        );
    }
    let mut bytes = pack(group(&["a", "b"], &["b", "a"], None)).unwrap();
    let last = bytes.len() - 2;
    for (rank, at) in [(0u16, 4), (2, 10), (3, 10), (u16::MAX, 10)] {
        bytes[last..].copy_from_slice(&rank.to_le_bytes());
        let e = check(&h, &bytes, 10).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Options, Some(at)));
    }
}

#[test]
fn selection_charges_reused_keys_and_checks_space_before_reserving() {
    let mut h = reader();
    let names = (0..MAX.nodes - 8)
        .map(|i| i.to_string())
        .collect::<Vec<_>>();
    let keys = names.iter().map(String::as_str).collect::<Vec<_>>();
    let bytes = pack(group(&keys, &keys, None)).unwrap();
    let stats = check(&h, &bytes, MAX.nodes as u32).unwrap();
    h.limits.scratch_bytes = stats.scratch_bytes - 1;
    assert_eq!(
        check(&h, &bytes, MAX.nodes as u32).unwrap_err().reason,
        Reason::Budget
    );
    let err = pack(group(&keys, &[], Some(false))).unwrap_err();
    assert_eq!((err.reason, err.reference), (Reason::Budget, Some(513)));
    let mut h = reader();
    let bytes = pack(group(&["a"], &["a"], None)).unwrap();
    h.limits.text_bytes = 4;
    check(&h, &bytes, 9).unwrap();
    h.limits.text_bytes -= 1;
    assert_eq!(check(&h, &bytes, 9).unwrap_err().reason, Reason::Budget);
}
