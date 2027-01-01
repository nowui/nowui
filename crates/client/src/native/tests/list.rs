use super::*;

fn page(rows: &[(&str, &str)]) -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::List(List {
            reference: 3,
            rows: rows
                .iter()
                .enumerate()
                .map(|(index, &(key, text))| ListRow {
                    reference: 4 + index as u32,
                    key: key.into(),
                    text: text.into(),
                })
                .collect(),
        }),
    }
}

#[test]
fn exact_keys_and_empty_rows_need_list_and_text() {
    let input = [("é", "x"), ("e\u{301}", "x"), (" ", "")];
    let bytes = encode(&page(&input)).unwrap();
    let blocks = [Block {
        bytes: &bytes,
        references: &[1, 2, 3, 4, 5, 6],
    }];
    let mut h = host();
    assert_eq!(
        verify(&h, h.target, &blocks).unwrap_err().reason,
        Reason::Capability
    );
    h.capabilities.list = true;
    h.limits.strings = 0;
    let (stats, Some(View::List(list))) = codec::inspect(&h, h.target, &blocks, Some(0)).unwrap()
    else {
        panic!()
    };
    assert_eq!((stats.nodes, stats.depth, list.reference), (6, 3, 3));
    assert_eq!(
        stats.required,
        Capabilities {
            content: true,
            text: true,
            list: true,
            ..Default::default()
        }
    );
    assert_eq!(list.rows.len(), input.len());
    for (i, row) in list.rows.iter().enumerate() {
        assert_eq!(row.reference, 4 + i as u32);
        assert_eq!((row.key, row.text), input[i]);
    }
    h.capabilities.text = false;
    let error = verify(&h, h.target, &blocks).unwrap_err();
    assert_eq!(
        (error.reason, error.reference),
        (Reason::Capability, Some(4))
    );
}

#[test]
fn list_lengths_and_keys_are_verified_from_the_block() {
    for input in [&[][..], &[("", "")], &[("a", "x"), ("a", "y")]] {
        assert!(encode(&page(input)).is_err());
    }
    let mut h = host();
    h.capabilities.list = true;
    let check = |bytes: &[u8]| {
        verify(
            &h,
            h.target,
            &[Block {
                bytes,
                references: &[1, 2, 3, 4, 5],
            }],
        )
    };
    let mut bytes = encode(&page(&[("a", ""), ("b", "")])).unwrap();
    for cut in 0..bytes.len() {
        assert!(check(&bytes[..cut]).is_err());
    }
    let key = bytes.len() - 3;
    for invalid in [b'a', 0xff] {
        bytes[key] = invalid;
        let error = check(&bytes).unwrap_err();
        assert_eq!((error.reason, error.reference), (Reason::Encoding, Some(5)));
    }
    bytes[key] = b'b';
    bytes[2] = 1;
    bytes.splice(4..4, [1, 0, b'a']);
    assert_eq!(check(&bytes).unwrap_err().reason, Reason::Encoding);
}

#[test]
fn maximum_list_charges_every_byte_and_key_slice() {
    let keys: Vec<_> = (0..509).rev().map(|i| format!("{i:090}")).collect();
    let text = "x".repeat(MAX.text_bytes - keys.iter().map(String::len).sum::<usize>());
    let mut rows: Vec<_> = keys.iter().map(|s| (s.as_str(), "")).collect();
    rows[0].1 = &text;
    let bytes = encode(&page(&rows)).unwrap();
    let refs: Vec<_> = (1..=512).collect();
    let blocks = [Block {
        bytes: &bytes,
        references: &refs,
    }];
    let mut h = host();
    h.capabilities.list = true;
    let stats = verify(&h, h.target, &blocks).unwrap();
    assert_eq!(stats.nodes, MAX.nodes);
    assert_eq!(stats.scratch_bytes, 509 * size_of::<&str>());
    for limits in [
        Limits {
            scratch_bytes: stats.scratch_bytes - 1,
            ..MAX
        },
        Limits {
            nodes: MAX.nodes - 1,
            ..MAX
        },
        Limits {
            text_bytes: MAX.text_bytes - 1,
            ..MAX
        },
        Limits {
            page_bytes: bytes.len() - 1,
            ..MAX
        },
        Limits { depth: 2, ..MAX },
    ] {
        h.limits = limits;
        assert!(verify(&h, h.target, &blocks).is_err());
    }
    // 逆序长前缀中，最后一行冒用较早的一项，仍须定位到当前行。
    rows[508].0 = &keys[499];
    let error = encode(&page(&rows)).unwrap_err();
    assert_eq!(
        (error.reason, error.reference),
        (Reason::Encoding, Some(512))
    );
    rows[508].0 = &keys[508];
    let mut duplicate = bytes.clone();
    duplicate[bytes.len() - 3] = b'9';
    h.limits = MAX;
    let error = verify(
        &h,
        h.target,
        &[Block {
            bytes: &duplicate,
            references: &refs,
        }],
    )
    .unwrap_err();
    assert_eq!(
        (error.reason, error.reference),
        (Reason::Encoding, Some(512))
    );

    rows[1].1 = "x";
    assert_eq!(encode(&page(&rows)).unwrap_err().reason, Reason::Budget);
    rows[1].1 = "";
    rows.push(("next", ""));
    assert_eq!(encode(&page(&rows)).unwrap_err().reason, Reason::Budget);
}
