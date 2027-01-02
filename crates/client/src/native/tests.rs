use super::*;
const HOME: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8];
const TARGET: &[u32] = &[9, 10, 11, 12];
fn host() -> Host {
    Host {
        target: Target::Linux,
        capabilities: Capabilities {
            content: true,
            text: true,
            button: true,
            disabled: true,
            loading: true,
            navigate: true,
            parameter: true,
            ..Default::default()
        },
        limits: MAX,
    }
}
fn page() -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::Button(Button {
            reference: 3,
            value: "A".into(),
            options: vec![
                Setting {
                    reference: 4,
                    property: Property::Disabled,
                    value: true,
                },
                Setting {
                    reference: 5,
                    property: Property::Loading,
                    value: true,
                },
                Setting {
                    reference: 6,
                    property: Property::Disabled,
                    value: false,
                },
            ],
            disabled: false,
            loading: true,
            navigation: 7,
            target: 9,
            argument: 8,
            name: "v".into(),
            argument_value: "".into(),
        }),
    }
}
fn target(name: &str) -> Vec<u8> {
    encode(&Page {
        page: 9,
        content: 10,
        body: Body::Parameter {
            reference: 11,
            parameter: 12,
            name: name.into(),
        },
    })
    .unwrap()
}
fn check(host: &Host, first: &[u8], second: &[u8]) -> Result<Verified, Failure> {
    verify(
        host,
        host.target,
        &[
            Block {
                bytes: first,
                references: HOME,
            },
            Block {
                bytes: second,
                references: TARGET,
            },
        ],
    )
}
#[test]
fn every_target_needs_all_used_capabilities() {
    let (a, b) = (encode(&page()).unwrap(), target("v"));
    let mut h = host();
    for t in [
        Target::Linux,
        Target::Windows,
        Target::MacOs,
        Target::Ios,
        Target::Android,
        Target::HarmonyOs,
    ] {
        h.target = t;
        let s = check(&h, &a, &b).unwrap();
        assert_eq!(
            (s.pages, s.nodes, s.depth, s.bytes),
            (2, 12, 4, a.len() + b.len())
        );
    }
    assert_eq!(
        verify(&h, Target::Linux, &[]).unwrap_err().reason,
        Reason::Target
    );
    for (i, r) in [2, 11, 3, 4, 5, 7, 8].into_iter().enumerate() {
        let mut h = host();
        let c = &mut h.capabilities;
        *[
            &mut c.content,
            &mut c.text,
            &mut c.button,
            &mut c.disabled,
            &mut c.loading,
            &mut c.navigate,
            &mut c.parameter,
        ][i] = false;
        assert_eq!(
            check(&h, &a, &b).unwrap_err(),
            Failure {
                reason: Reason::Capability,
                page: usize::from(r >= 9),
                reference: Some(r)
            }
        );
    }
}
#[test]
fn second_page_is_checked_and_only_manifest_sites_are_reported() {
    let (a, mut b) = (encode(&page()).unwrap(), target("v"));
    let h = host();
    let site = b.len() - 12;
    b[site] = 255;
    assert_eq!(
        check(&h, &a, &b).unwrap_err(),
        Failure {
            reason: Reason::Instruction,
            page: 1,
            reference: Some(11)
        }
    );
    b[site + 1] = 99;
    assert_eq!(
        check(&h, &a, &b).unwrap_err(),
        Failure {
            reason: Reason::Reference,
            page: 1,
            reference: Some(11)
        }
    );
    assert_eq!(
        check(&h, &a, &target("w")).unwrap_err().reason,
        Reason::Navigation
    );
    assert_eq!(
        verify(
            &h,
            h.target,
            &[Block {
                bytes: &a,
                references: HOME
            }]
        )
        .unwrap_err()
        .reason,
        Reason::Instruction
    );
    let mut wrong = a.clone();
    let mut i = wrong.len() - 13;
    wrong[i] = 1;
    assert_eq!(
        check(&h, &wrong, &target("v")).unwrap_err().reason,
        Reason::Navigation
    );
    i -= 6;
    wrong = a.clone();
    wrong[i] = 0;
    assert_eq!(
        check(&h, &wrong, &target("v")).unwrap_err().reason,
        Reason::Options
    );
}
#[test]
fn malformed_blocks_and_partial_reads_do_not_succeed() {
    let (a, b) = (encode(&page()).unwrap(), target("v"));
    let h = host();
    for i in 0..a.len() {
        assert!(check(&h, &a[..i], &b).is_err());
    }
    for i in 0..b.len() {
        assert!(check(&h, &a, &b[..i]).is_err());
    }
    for (i, v) in [
        (0, 2),
        (2, 255),
        (3, 255),
        (4, 255),
        (6, 255),
        (b.len() - 1, 255),
    ] {
        let mut broken = b.clone();
        broken[i] = v;
        assert!(check(&h, &a, &broken).is_err());
    }
    let mut trailing = b.clone();
    trailing.push(1);
    assert!(check(&h, &a, &trailing).is_err());
    let mut p = page();
    let Body::Button(btn) = &mut p.body else {
        unreachable!()
    };
    btn.disabled = true;
    assert_eq!(encode(&p).unwrap_err().reason, Reason::Options);
}
#[test]
fn limits_apply_before_acceptance() {
    let (a, b) = (encode(&page()).unwrap(), target("v"));
    let mut h = host();
    let exact = Limits {
        page_bytes: a.len(),
        total_bytes: a.len() + b.len(),
        strings: 3,
        text_bytes: 2,
        nodes: 12,
        depth: 4,
        scratch_bytes: 3 * size_of::<&str>(),
    };
    h.limits = exact;
    assert!(check(&h, &a, &b).is_ok());
    for i in 0..7 {
        let mut l = exact;
        *[
            &mut l.page_bytes,
            &mut l.total_bytes,
            &mut l.strings,
            &mut l.text_bytes,
            &mut l.nodes,
            &mut l.depth,
            &mut l.scratch_bytes,
        ][i] -= 1;
        h.limits = l;
        assert!(check(&h, &a, &b).is_err());
    }
}
#[test]
fn repeated_strings_retain_text_order_and_distinct_references() {
    let p = Page {
        page: 1,
        content: 2,
        body: Body::Texts(vec![
            Text {
                reference: 3,
                value: "甲".into(),
            },
            Text {
                reference: 4,
                value: "乙".into(),
            },
            Text {
                reference: 5,
                value: "甲".into(),
            },
        ]),
    };
    let bytes = encode(&p).unwrap();
    assert_eq!(&bytes[2..4], &[2, 0]);
    let h = host();
    let valid = |refs: &[u32]| {
        verify(
            &h,
            h.target,
            &[Block {
                bytes: &bytes,
                references: refs,
            }],
        )
    };
    assert!(valid(&[1, 2, 3, 4, 5]).is_ok());
    for bad in [[1, 2, 3, 5, 4], [1, 2, 3, 4, 3], [1, 2, 0, 4, 5]] {
        assert_eq!(valid(&bad).unwrap_err().reason, Reason::Reference);
    }
}

#[test]
fn only_the_approved_version_can_open_a_page() {
    use sha2::{Digest, Sha256};

    let first = encode(&page()).unwrap();
    let second = target("v");
    let pages = [first.as_slice(), second.as_slice()];
    let h = Host {
        target: Target::MacOs,
        ..host()
    };
    let id = "a".repeat(64);
    let mut manifest = Manifest {
        version: VERSION,
        target: h.target,
        build_id: id.clone(),
        sdk_abi: id.clone(),
        theme: id.clone(),
        entry: 1,
        required: h.capabilities,
        pages: vec![
            PageEntry::new(
                "/",
                Block {
                    bytes: &first,
                    references: HOME,
                },
            ),
            PageEntry::new(
                "/b",
                Block {
                    bytes: &second,
                    references: TARGET,
                },
            ),
        ],
    };
    let raw = manifest.encode().unwrap();
    let installation = Installation {
        generation: 1.try_into().unwrap(),
        manifest_sha256: Sha256::digest(&raw).into(),
        build_id: &id,
        sdk_abi: &id,
        theme: &id,
        host: &h,
        images: None,
    };
    let active = admit(&installation, &raw, &pages).unwrap();
    #[cfg(target_os = "macos")]
    read_navigation(&installation, &raw, pages, |button, detail| {
        assert!(matches!(
            button,
            View::Button {
                disabled: false,
                loading: true,
                navigation: 7,
                target: 9,
                argument: 8,
                value: "",
                ..
            }
        ));
        assert!(matches!(
            detail,
            View::Parameter {
                reference: 11,
                parameter: 12,
                name: "v"
            }
        ));
    })
    .unwrap();
    let View::Button {
        target,
        disabled,
        loading,
        value,
        ..
    } = active.open(&installation, 1).unwrap()
    else {
        panic!()
    };
    assert_eq!((target, disabled, loading, value), (9, false, true, ""));
    let changed = Installation {
        generation: 2.try_into().unwrap(),
        ..installation
    };
    assert!(active.open(&changed, target).is_err());
    let mut damaged = second.clone();
    let pos = damaged.len() - 12;
    damaged[pos] = 255;
    let bad = [first.as_slice(), damaged.as_slice()];
    assert_eq!(
        admit(&installation, &raw, &bad).err().unwrap().reason,
        Reason::Digest
    );
    manifest.pages[1] = PageEntry::new(
        "/b",
        Block {
            bytes: &damaged,
            references: TARGET,
        },
    );
    let replacement = manifest.encode().unwrap();
    let candidate = Installation {
        manifest_sha256: Sha256::digest(&replacement).into(),
        ..changed
    };
    #[cfg(target_os = "macos")]
    assert!(
        read_navigation(&candidate, &replacement, bad, |_, _| {
            panic!("次页指令损坏时不得交付任一页")
        })
        .is_err()
    );
    assert_eq!(
        admit(&candidate, &replacement, &bad).err().unwrap(),
        Failure {
            page: 1,
            reference: Some(11),
            reason: Reason::Instruction
        }
    );
    assert!(matches!(
        active.open(&installation, target),
        Ok(View::Parameter {
            reference: 11,
            name: "v",
            ..
        })
    ));
}

#[test]
fn layout_preserves_structure_and_charges_each_text_occurrence() {
    let label = |reference| {
        Layout::Text(Text {
            reference,
            value: "界".into(),
        })
    };
    let page = Page {
        page: 1,
        content: 2,
        body: Body::Layout(Layout::Row(Container {
            reference: 3,
            children: vec![
                label(4),
                Layout::Expanded(Container {
                    reference: 5,
                    children: vec![label(6)],
                }),
            ],
        })),
    };
    let bytes = encode(&page).unwrap();
    let block = Block {
        bytes: &bytes,
        references: &[1, 2, 3, 4, 5, 6],
    };
    let mut h = host();
    h.capabilities.row = true;
    h.capabilities.expanded = true;
    let blocks = [block];
    let (stats, view) = codec::inspect(&h, h.target, &blocks, Some(0)).unwrap();
    assert_eq!((stats.nodes, stats.depth), (6, 4));
    let Some(View::Layout(Layout::Row(row))) = view else {
        panic!()
    };
    let [Layout::Text(a), Layout::Expanded(child)] = row.children.as_slice() else {
        panic!()
    };
    let [Layout::Text(b)] = child.children.as_slice() else {
        panic!()
    };
    assert!(std::ptr::eq(a.value, b.value));
    assert_eq!((a.reference, b.reference), (4, 6));
    h.limits.text_bytes = 5;
    assert_eq!(
        verify(&h, h.target, &blocks).unwrap_err(),
        Failure {
            reason: Reason::Budget,
            page: 0,
            reference: Some(6)
        }
    );
    h.limits = MAX;
    h.capabilities.expanded = false;
    assert_eq!(
        verify(&h, h.target, &blocks).unwrap_err(),
        Failure {
            reason: Reason::Capability,
            page: 0,
            reference: Some(5)
        }
    );
}

#[test]
fn wrap_needs_its_own_capability_and_counts_repeated_text() {
    let bytes = encode(&Page {
        page: 1,
        content: 2,
        body: Body::Layout(Layout::Wrap(Container {
            reference: 3,
            children: (4..=5)
                .map(|reference| {
                    Layout::Text(Text {
                        reference,
                        value: "X".into(),
                    })
                })
                .collect(),
        })),
    })
    .unwrap();
    let blocks = [Block {
        bytes: &bytes,
        references: &[1, 2, 3, 4, 5],
    }];
    let mut h = host();
    h.capabilities.row = true;
    let old = serde_json::to_string(&h.capabilities).unwrap();
    assert!(!old.contains("wrap"));
    assert_eq!(
        serde_json::from_str::<Capabilities>(&old).unwrap(),
        h.capabilities
    );
    let error = verify(&h, h.target, &blocks).unwrap_err();
    assert_eq!(
        (error.reason, error.reference),
        (Reason::Capability, Some(3))
    );
    h.capabilities.wrap = true;
    let (stats, view) = codec::inspect(&h, h.target, &blocks, Some(0)).unwrap();
    assert_eq!(
        (stats.nodes, stats.depth, stats.scratch_bytes),
        (5, 3, size_of::<&str>())
    );
    assert_eq!(
        stats.required,
        Capabilities {
            content: true,
            wrap: true,
            text: true,
            ..Default::default()
        }
    );
    let Some(View::Layout(Layout::Wrap(root))) = view else {
        panic!()
    };
    let [Layout::Text(a), Layout::Text(b)] = root.children.as_slice() else {
        panic!()
    };
    assert_eq!((root.reference, a.reference, b.reference), (3, 4, 5));
    assert!(std::ptr::eq(a.value, b.value));
    h.limits.text_bytes = 1;
    let error = verify(&h, h.target, &blocks).unwrap_err();
    assert_eq!((error.reason, error.reference), (Reason::Budget, Some(5)));
}

#[test]
fn wrap_rejects_empty_and_nested_layouts_on_both_paths() {
    let page = |body| Page {
        page: 1,
        content: 2,
        body: Body::Layout(body),
    };
    let empty = Layout::Wrap(Container {
        reference: 3,
        children: vec![],
    });
    assert_eq!(
        encode(&page(empty)).unwrap_err().reason,
        Reason::Instruction
    );
    let nested = |outer: fn(Container) -> Layout, inner: fn(Container) -> Layout| {
        let label = Layout::Text(Text {
            reference: 5,
            value: "X".into(),
        });
        let child = inner(Container {
            reference: 4,
            children: vec![label],
        });
        page(outer(Container {
            reference: 3,
            children: vec![child],
        }))
    };
    let mut h = host();
    h.capabilities.row = true;
    h.capabilities.wrap = true;
    let rows = encode(&nested(Layout::Row, Layout::Row)).unwrap();
    // 最后三条指令依次为外行、内行和正文，各占七字节。
    for (layout, from_end) in [
        (nested(Layout::Wrap, Layout::Row), 3),
        (nested(Layout::Row, Layout::Wrap), 2),
    ] {
        assert_eq!(encode(&layout).unwrap_err().reason, Reason::Instruction);
        let mut bytes = rows.clone();
        bytes[rows.len() - from_end * 7] = 37;
        let blocks = [Block {
            bytes: &bytes,
            references: &[1, 2, 3, 4, 5],
        }];
        assert_eq!(
            verify(&h, h.target, &blocks).unwrap_err().reason,
            Reason::Instruction
        );
    }
}

const STATE_REFS: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

fn state_page(initial: &str, label: &str, value: &str) -> Page {
    let text = |reference, value: &str| Text {
        reference,
        value: value.into(),
    };
    Page {
        page: 1,
        content: 2,
        body: Body::State(State {
            state: 3,
            initial: text(4, initial),
            read: 5,
            button: 6,
            label: text(7, label),
            event: 8,
            update: 9,
            value: text(10, value),
        }),
    }
}

fn state_block(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: STATE_REFS,
    }
}

#[test]
fn state_has_distinct_sites_and_requires_each_capability() {
    let bytes = encode(&state_page("", "界", " \n")).unwrap();
    let mut h = host();
    h.capabilities.state = true;
    let (stats, view) = codec::inspect(&h, h.target, &[state_block(&bytes)], Some(0)).unwrap();
    assert_eq!((stats.nodes, stats.depth, stats.pages), (10, 4, 1));
    assert_eq!(
        stats.required,
        Capabilities {
            content: true,
            state: true,
            text: true,
            button: true,
            ..Default::default()
        }
    );
    let Some(View::State(s)) = view else { panic!() };
    assert_eq!(
        [
            s.state,
            s.initial.reference,
            s.read,
            s.button,
            s.label.reference,
            s.event,
            s.update,
            s.value.reference
        ],
        STATE_REFS[2..]
    );
    assert_eq!(
        (s.initial.value, s.label.value, s.value.value),
        ("", "界", " \n")
    );
    for (i, reference) in [3, 5, 6].into_iter().enumerate() {
        let mut h = host();
        let c = &mut h.capabilities;
        c.state = true;
        *[&mut c.state, &mut c.text, &mut c.button][i] = false;
        assert_eq!(
            verify(&h, h.target, &[state_block(&bytes)]).unwrap_err(),
            Failure {
                reason: Reason::Capability,
                page: 0,
                reference: Some(reference)
            }
        );
    }
}

#[test]
fn state_checks_each_literal_and_rejects_mixed_instructions() {
    let mut h = host();
    h.capabilities.state = true;
    let mut bytes = encode(&state_page("界", "界", "界")).unwrap();
    let check = |h: &Host, b: &[u8]| verify(h, h.target, &[state_block(b)]);
    h.limits.text_bytes = 9;
    assert!(check(&h, &bytes).is_ok());
    h.limits.text_bytes = 8;
    assert_eq!(
        check(&h, &bytes).unwrap_err(),
        Failure {
            reason: Reason::Budget,
            page: 0,
            reference: Some(10)
        }
    );
    let long = "x".repeat(MAX.text_bytes / 2);
    assert_eq!(
        encode(&state_page(&long, "x", &long)).unwrap_err().reason,
        Reason::Budget
    );
    assert_eq!(
        encode(&state_page("", " ", "")).unwrap_err().reason,
        Reason::Encoding
    );
    assert_eq!(
        encode(&state_page("", "x", "\0")).unwrap_err().reference,
        Some(10)
    );
    h.limits = MAX;
    for cut in 0..bytes.len() {
        assert!(check(&h, &bytes[..cut]).is_err());
    }
    // 从字符串表之后核标签，逐个替换为导航指令。
    let mut pos = 4 + 2 + "界".len();
    for (i, tag) in [1, 2, 14, 15, 16, 4, 3, 17, 18, 19].into_iter().enumerate() {
        assert_eq!(bytes[pos], tag);
        bytes[pos] = 7;
        let failure = check(&h, &bytes).unwrap_err();
        assert_eq!(failure.reason, Reason::Instruction);
        assert_eq!(failure.reference, Some(STATE_REFS[i]));
        bytes[pos] = tag;
        pos += if matches!(tag, 2 | 15 | 3 | 19) { 7 } else { 5 };
    }
    assert_eq!(pos, bytes.len());
}

mod choice;
mod dialog;
mod fixed_tree;
mod form;
mod image;
mod index_list;
mod input;
mod instance;
mod list;
mod route;
mod table;
