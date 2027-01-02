use super::*;
use sha2::{Digest, Sha256};
use std::num::NonZeroU64;

const REFS: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

fn input(initial: &str, label: &str) -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::Input(Input {
            state: 3,
            initial: Text {
                reference: 4,
                value: initial.into(),
            },
            input: 5,
            read: 6,
            label: Text {
                reference: 7,
                value: label.into(),
            },
            event: 8,
            parameter: 9,
            update: 10,
            argument: 11,
            echo: 12,
        }),
    }
}

fn block(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: REFS,
    }
}

#[test]
fn input_requires_declared_and_current_support() {
    let bytes = encode(&input("", "名")).unwrap();
    let mut h = host();
    h.capabilities.state = true;
    let old = &h;
    let supported = Host {
        capabilities: Capabilities {
            content: true,
            state: true,
            text: true,
            input: true,
            ..Default::default()
        },
        ..h
    };
    let stats = verify(&supported, h.target, &[block(&bytes)]).unwrap();
    assert_eq!(stats.required, supported.capabilities);
    assert_eq!((stats.nodes, stats.depth), (12, 4));
    for (state, text, site) in [(false, true, 3), (true, false, 12)] {
        let limited = Host {
            capabilities: Capabilities {
                state,
                text,
                ..supported.capabilities
            },
            ..supported
        };
        let error = verify(&limited, h.target, &[block(&bytes)]).unwrap_err();
        assert_eq!(
            (error.reason, error.reference),
            (Reason::Capability, Some(site))
        );
    }
    let id = "1".repeat(64);
    let mut manifest = Manifest {
        version: VERSION,
        target: h.target,
        build_id: id.clone(),
        sdk_abi: id.clone(),
        theme: id.clone(),
        entry: 1,
        required: stats.required,
        pages: vec![PageEntry::new("/", block(&bytes))],
    };
    let raw = manifest.encode().unwrap();
    let mut current = Installation {
        generation: NonZeroU64::MIN,
        manifest_sha256: Sha256::digest(&raw).into(),
        build_id: &id,
        sdk_abi: &id,
        theme: &id,
        host: old,
        images: None,
    };
    let missing = Failure {
        reason: Reason::Capability,
        page: 0,
        reference: Some(5),
    };
    assert_eq!(admit(&current, &raw, &[&bytes]).err().unwrap(), missing);
    current.host = &supported;
    let plan = admit(&current, &raw, &[&bytes]).unwrap();
    let View::Input(i) = plan.open(&current, 1).unwrap() else {
        panic!()
    };
    assert_eq!((i.initial.value, i.label.value), ("", "名"));
    assert_eq!(
        [
            i.state,
            i.initial.reference,
            i.input,
            i.read,
            i.label.reference,
            i.event,
            i.parameter,
            i.update,
            i.argument,
            i.echo
        ],
        REFS[2..]
    );
    current.host = old;
    assert_eq!(plan.open(&current, 1).err().unwrap(), missing);
    current.host = &supported;
    current.generation = NonZeroU64::new(2).unwrap();
    assert_eq!(
        plan.open(&current, 1).err().unwrap().reason,
        Reason::Installation
    );
    manifest.required.input = false;
    let hidden = manifest.encode().unwrap();
    assert!(!std::str::from_utf8(&hidden).unwrap().contains("\"input\""));
    current.manifest_sha256 = Sha256::digest(&hidden).into();
    assert_eq!(
        admit(&current, &hidden, &[&bytes]).err().unwrap().reason,
        Reason::Capability
    );
}

#[test]
fn input_rejects_wrong_literals_and_swapped_sites() {
    for (value, label) in [("x", "L"), ("", ""), ("", " \u{feff}"), ("", "L\0")] {
        assert!(encode(&input(value, label)).is_err());
    }
    let mut h = host();
    h.capabilities.input = true;
    h.capabilities.state = true;
    let mut bytes = encode(&input("", "L")).unwrap();
    let limited = Host {
        limits: Limits {
            text_bytes: 0,
            ..MAX
        },
        ..h
    };
    assert_eq!(
        verify(&limited, h.target, &[block(&bytes)])
            .unwrap_err()
            .reason,
        Reason::Budget
    );
    let check = |raw: &[u8]| verify(&h, h.target, &[block(raw)]);
    for cut in 0..bytes.len() {
        assert!(check(&bytes[..cut]).is_err());
    }
    // 两个表项（空、L），随后固定的页、根、绑定及两个字面量索引。
    bytes[8] = b' ';
    assert_eq!(check(&bytes).unwrap_err().reference, Some(7));
    bytes[8] = b'L';
    let mut nonempty = bytes.clone();
    nonempty[4] = 1;
    nonempty.insert(6, b'x');
    assert_eq!(check(&nonempty).unwrap_err().reference, Some(4));
    let mut pos = 9;
    for (&site, tag) in REFS
        .iter()
        .zip([1, 2, 14, 15, 30, 16, 28, 17, 31, 18, 32, 16])
    {
        assert_eq!(bytes[pos], tag);
        bytes[pos] = 19; // 按钮的常量不能替代输入事件参数。
        assert_eq!(check(&bytes).unwrap_err().reference, Some(site));
        bytes[pos] = tag;
        pos += if matches!(tag, 2 | 15 | 28) { 7 } else { 5 };
    }
    assert_eq!(pos, bytes.len());
    bytes[pos - 4] = 6;
    assert_eq!(
        check(&bytes).unwrap_err(),
        Failure {
            reason: Reason::Reference,
            page: 0,
            reference: Some(12)
        }
    );
}

#[test]
fn number_input_is_a_separate_android_binding() {
    let bytes = encode(&Page {
        page: 1,
        content: 2,
        body: Body::NumberInput(NumberInput {
            state: 3,
            initial: 4,
            input: 5,
            read: 6,
            label: Text {
                reference: 7,
                value: "N".into(),
            },
            event: 8,
        }),
    })
    .unwrap();
    let pages = &[Block {
        bytes: &bytes,
        references: HOME,
    }];
    let mut host = Host {
        target: Target::Android,
        ..host()
    };
    host.capabilities = Capabilities {
        content: true,
        state: true,
        number_input: true,
        ..Default::default()
    };
    let (stats, view) = codec::inspect(&host, host.target, pages, Some(0)).unwrap();
    assert_eq!((stats.nodes, stats.depth), (8, 4));
    assert_eq!(stats.required, host.capabilities);
    let Some(View::NumberInput(n)) = view else {
        panic!()
    };
    assert_eq!(
        [
            n.state,
            n.initial,
            n.input,
            n.read,
            n.label.reference,
            n.event
        ],
        HOME[2..]
    );
    assert_eq!(n.label.value, "N");
    let denied = |h: &Host, pages: &[Block<'_>]| {
        let e = verify(h, h.target, pages).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(5)));
    };
    denied(&host, &[block(&encode(&input("", "N")).unwrap())]);
    for target in [
        Target::Ios,
        Target::MacOs,
        Target::Windows,
        Target::Linux,
        Target::HarmonyOs,
    ] {
        denied(&Host { target, ..host }, pages);
    }
    host.capabilities.number_input = false;
    host.capabilities.input = true;
    host.capabilities.text = true;
    denied(&host, pages);
    let raw = serde_json::to_value(host.capabilities).unwrap();
    assert!(raw.get("numberInput").is_none());
}

#[test]
fn picker_binds_a_canonical_value_and_an_independent_label() {
    let picker = |kind, value: &str| {
        encode(&Page {
            page: 1,
            content: 2,
            body: Body::PickerInput(PickerInput {
                state: 3,
                initial: Text {
                    reference: 4,
                    value: value.into(),
                },
                kind,
                input: 5,
                read: 6,
                label: Text {
                    reference: 7,
                    value: value.into(),
                },
                event: 8,
            }),
        })
    };
    let mut h = Host {
        target: Target::MacOs,
        capabilities: Capabilities {
            content: true,
            state: true,
            picker_input: true,
            ..Default::default()
        },
        limits: MAX,
    };
    for (kind, canonical, invalid) in [
        (PickerType::DateOnly, "2000-02-29", "1900-02-29"),
        (PickerType::TimeOnly, "12:30:01.025001", "12:30:01.025"),
    ] {
        let e = picker(kind, invalid).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Encoding, Some(4)));
        let bytes = picker(kind, canonical).unwrap();
        let pages = [Block {
            bytes: &bytes,
            references: HOME,
        }];
        h.limits.text_bytes = 2 * canonical.len();
        let (stats, view) = codec::inspect(&h, h.target, &pages, Some(0)).unwrap();
        assert_eq!(stats.required, h.capabilities);
        let Some(View::PickerInput(p)) = view else {
            panic!()
        };
        assert_eq!(
            (p.kind, p.initial.value, p.label.value),
            (kind, canonical, canonical)
        );
        assert_eq!((p.initial.reference, p.label.reference), (4, 7));
        let mut old = Host { ..h };
        old.capabilities.picker_input = false;
        for unsupported in [
            old,
            Host {
                target: Target::Ios,
                ..h
            },
        ] {
            let e = verify(&unsupported, unsupported.target, &pages).unwrap_err();
            assert_eq!((e.reason, e.reference), (Reason::Capability, Some(5)));
        }
        h.limits.text_bytes -= 1;
        let e = verify(&h, h.target, &pages).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Budget, Some(7)));
        let mut other = bytes;
        // 只换控件域，保留原初值和全部引用。
        let input = other.len() - (5 + 5 + 7 + 5);
        other[input] = if kind == PickerType::DateOnly { 61 } else { 60 };
        let e = verify(
            &h,
            h.target,
            &[Block {
                bytes: &other,
                references: HOME,
            }],
        )
        .unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Encoding, Some(4)));
    }
}

fn switch(initial: bool, disabled: Option<bool>) -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::SwitchInput(SwitchInput {
            state: 3,
            initial: Flag {
                reference: 4,
                value: initial,
            },
            input: 5,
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
        }),
    }
}

#[test]
fn switch_preserves_boolean_sites_including_explicit_false() {
    for (initial, disabled) in [(false, None), (true, Some(false)), (false, Some(true))] {
        let bytes = encode(&switch(initial, disabled)).unwrap();
        let count = if disabled.is_some() { 9 } else { 8 };
        let pages = &[Block {
            bytes: &bytes,
            references: &REFS[..count],
        }];
        let mut h = host();
        h.capabilities = Capabilities {
            content: true,
            state: true,
            switch_input: true,
            disabled: disabled.is_some(),
            ..Default::default()
        };
        let (stats, view) = codec::inspect(&h, h.target, pages, Some(0)).unwrap();
        assert_eq!((stats.nodes, stats.depth), (count, 4));
        assert_eq!(stats.required, h.capabilities);
        let Some(View::SwitchInput(s)) = view else {
            panic!()
        };
        assert_eq!(
            [
                s.state,
                s.initial.reference,
                s.input,
                s.read,
                s.label.reference,
                s.event
            ],
            HOME[2..]
        );
        assert_eq!((s.initial.value, s.label.value), (initial, "L"));
        assert_eq!(
            s.disabled,
            disabled.map(|value| Flag {
                reference: 9,
                value
            })
        );
        if disabled.is_some() {
            h.capabilities.disabled = false;
            assert_eq!(verify(&h, h.target, pages).unwrap_err().reference, Some(9));
        }
        h.capabilities.input = true;
        h.capabilities.switch_input = false;
        let e = verify(&h, h.target, pages).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(5)));
        assert!(
            serde_json::to_value(h.capabilities)
                .unwrap()
                .get("switchInput")
                .is_none()
        );
    }
}

#[test]
fn switch_rejects_invalid_flags_and_substituted_instructions() {
    let mut h = host();
    h.capabilities.state = true;
    h.capabilities.switch_input = true;
    let bytes = encode(&switch(false, Some(true))).unwrap();
    let check = |raw: &[u8]| {
        verify(
            &h,
            h.target,
            &[Block {
                bytes: raw,
                references: &REFS[..9],
            }],
        )
    };
    // 一项单字节名称。初值和禁用值各占一个布尔字节。
    assert_eq!(&bytes[..7], &[1, 0, 1, 0, 1, 0, b'L']);
    let mut pos = 7;
    for (&site, tag) in REFS.iter().zip([1, 2, 14, 39, 40, 16, 28, 17, 5]) {
        assert_eq!(bytes[pos], tag);
        let mut bad = bytes.clone();
        bad[pos] = 6; // loading 不能替代开关的任何来源。
        assert_eq!(check(&bad).unwrap_err().reference, Some(site));
        pos += 5;
        if matches!(tag, 39 | 5) {
            let mut bad = bytes.clone();
            bad[pos] = 2;
            let err = check(&bad).unwrap_err();
            assert_eq!((err.reason, err.reference), (Reason::Options, Some(site)));
            pos += 1;
        } else if matches!(tag, 2 | 28) {
            pos += 2;
        }
    }
    assert_eq!(pos, bytes.len());
}
