use super::*;
use sha2::{Digest, Sha256};
use std::num::NonZeroU64;

fn ios() -> Host {
    let mut h = host();
    h.target = Target::Ios;
    h.capabilities.list = true;
    h.capabilities.index_list = true;
    h
}

fn page(parts: &[(&str, &[&str])]) -> Page {
    let mut id = 3;
    let mut next = || {
        id += 1;
        id
    };
    Page {
        page: 1,
        content: 2,
        body: Body::IndexList(IndexList {
            reference: 3,
            sections: parts
                .iter()
                .map(|&(value, keys)| IndexSection {
                    reference: next(),
                    value: value.into(),
                    label: "X".into(),
                    list: List {
                        reference: next(),
                        rows: keys
                            .iter()
                            .map(|key| ListRow {
                                reference: next(),
                                key: (*key).into(),
                                text: String::new(),
                            })
                            .collect(),
                    },
                })
                .collect(),
        }),
    }
}

#[test]
fn empty_section_retains_its_heading_and_keys_are_local() {
    let bytes = encode(&page(&[("a", &["k"]), ("b", &[]), ("c", &["k"])])).unwrap();
    let refs: Vec<_> = (1..=11).collect();
    let block = Block {
        bytes: &bytes,
        references: &refs,
    };
    let h = ios();
    let stats = verify(&h, h.target, std::slice::from_ref(&block)).unwrap();
    assert_eq!(
        (stats.nodes, stats.depth, stats.scratch_bytes),
        (11, 5, 4 * size_of::<&str>())
    );
    assert_eq!(
        stats.required,
        Capabilities {
            content: true,
            text: true,
            list: true,
            index_list: true,
            ..Default::default()
        }
    );
    let id = "1".repeat(64);
    let mut manifest = Manifest {
        version: VERSION,
        target: h.target,
        build_id: id.clone(),
        sdk_abi: id.clone(),
        theme: id.clone(),
        entry: 1,
        required: stats.required,
        pages: vec![PageEntry::new("/", block)],
    };
    let raw = manifest.encode().unwrap();
    let mut current = Installation {
        generation: NonZeroU64::MIN,
        manifest_sha256: Sha256::digest(&raw).into(),
        build_id: &id,
        sdk_abi: &id,
        theme: &id,
        host: &h,
        images: None,
    };
    let admitted = admit(&current, &raw, &[&bytes]).unwrap();
    let View::IndexList(index) = admitted.open(&current, 1).unwrap() else {
        panic!()
    };
    let [a, b, c] = index.sections.as_slice() else {
        panic!()
    };
    assert_eq!(
        (index.reference, a.reference, b.reference, c.reference),
        (3, 4, 7, 9)
    );
    assert_eq!(
        (b.value, b.label, b.list.reference, b.list.rows.len()),
        ("b", "X", 8, 0)
    );
    assert_eq!(
        (a.list.rows[0].reference, c.list.rows[0].reference),
        (6, 11)
    );
    assert_eq!(
        (a.list.rows[0].key, c.list.rows[0].key, c.list.rows[0].text),
        ("k", "k", "")
    );
    let mut old = ios();
    old.capabilities.index_list = false;
    current.host = &old;
    assert!(admit(&current, &raw, &[&bytes]).is_err());
    assert!(admitted.open(&current, 1).is_err());
    current.host = &h;
    current.generation = NonZeroU64::new(2).unwrap();
    assert!(admitted.open(&current, 1).is_err());
    manifest.required.index_list = false;
    let undeclared = manifest.encode().unwrap();
    assert!(
        !std::str::from_utf8(&undeclared)
            .unwrap()
            .contains("indexList")
    );
    current.manifest_sha256 = Sha256::digest(&undeclared).into();
    assert!(admit(&current, &undeclared, &[&bytes]).is_err());
}

#[test]
fn index_checks_every_section_and_all_rows_before_open() {
    for invalid in [
        page(&[]),
        page(&[("a", &[]), ("a", &[])]),
        page(&[("a", &["x", "x"])]),
        page(&[("a", &[""])]),
        page(&[(" \u{feff}", &[])]),
    ] {
        assert!(encode(&invalid).is_err());
    }
    let bytes = encode(&page(&[("a", &[]), ("b", &[])])).unwrap();
    let check = |h: &Host, bytes: &[u8]| {
        verify(
            h,
            h.target,
            &[Block {
                bytes,
                references: &[1, 2, 3, 4, 5, 6, 7],
            }],
        )
    };
    let mut h = ios();
    assert!(check(&h, &bytes).is_ok());
    for target in [
        Target::MacOs,
        Target::Linux,
        Target::Windows,
        Target::HarmonyOs,
        Target::Android,
    ] {
        h.target = target;
        assert_eq!(check(&h, &bytes).unwrap_err().reason, Reason::Capability);
    }
    h = ios();
    h.capabilities.text = false;
    assert_eq!(check(&h, &bytes).unwrap_err().reference, Some(4));
    h = ios();
    h.capabilities.list = false;
    assert_eq!(check(&h, &bytes).unwrap_err().reference, Some(5));
    h = ios();
    for cut in 0..bytes.len() {
        assert!(check(&h, &bytes[..cut]).is_err());
    }
    let pos = bytes.iter().rposition(|&b| b == b'b').unwrap();
    for (i, b) in [(pos, b'a'), (pos, 0xff), (pos + 3, b' ')] {
        let mut wrong = bytes.clone();
        wrong[i] = b;
        let e = check(&h, &wrong).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Encoding, Some(6)));
    }
    let mut wrong = bytes;
    wrong[2] = 1;
    wrong.splice(4..4, [1, 0, b'z']);
    assert_eq!(check(&h, &wrong).unwrap_err().reason, Reason::Encoding);
}

#[test]
fn section_and_row_budgets_are_shared() {
    let mut keys: Vec<_> = (0..505).map(|i| format!("{i:03}")).collect();
    keys[0].push_str(&"x".repeat(MAX.text_bytes - 4 - 505 * 3));
    let mut refs: Vec<_> = keys.iter().map(String::as_str).collect();
    let bytes = encode(&page(&[("a", &[]), ("b", &refs)])).unwrap();
    let sites: Vec<_> = (1..=512).collect();
    let blocks = [Block {
        bytes: &bytes,
        references: &sites,
    }];
    let mut h = ios();
    let stats = verify(&h, h.target, &blocks).unwrap();
    assert_eq!(stats.scratch_bytes, 507 * size_of::<&str>());
    for limits in [
        Limits {
            scratch_bytes: stats.scratch_bytes - 1,
            ..MAX
        },
        Limits { nodes: 511, ..MAX },
        Limits {
            text_bytes: MAX.text_bytes - 1,
            ..MAX
        },
        Limits { depth: 4, ..MAX },
    ] {
        h.limits = limits;
        assert_eq!(
            verify(&h, h.target, &blocks).unwrap_err().reason,
            Reason::Budget
        );
    }
    assert_eq!(
        encode(&page(&[("a", &[]), ("bb", &refs)]))
            .unwrap_err()
            .reason,
        Reason::Budget
    );
    refs.push("next");
    assert_eq!(
        encode(&page(&[("a", &[]), ("b", &refs)]))
            .unwrap_err()
            .reason,
        Reason::Budget
    );
}
