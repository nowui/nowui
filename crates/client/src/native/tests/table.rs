use super::*;

const REFS: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

fn table() -> Table {
    let text = |reference, value: &str| Text {
        reference,
        value: value.into(),
    };
    Table {
        reference: 3,
        columns: vec![text(4, "A"), text(5, "A")],
        rows: vec![
            TableRow {
                reference: 6,
                key: "é".into(),
                cells: vec![text(7, "x"), text(8, "")],
            },
            TableRow {
                reference: 9,
                key: "e\u{301}".into(),
                cells: vec![text(10, "x"), text(11, "y")],
            },
        ],
    }
}

fn bytes(table: Table) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::Table(table),
    })
}

fn block(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: REFS,
    }
}

#[test]
fn table_preserves_separate_sites_and_requires_desktop_support() {
    fn values(labels: Vec<Label<'_>>) -> Vec<(u32, &str)> {
        labels.into_iter().map(|t| (t.reference, t.value)).collect()
    }
    let bytes = bytes(table()).unwrap();
    let mut h = host();
    h.capabilities.list = true;
    let old = verify(&h, h.target, &[block(&bytes)]).unwrap_err();
    assert_eq!((old.reason, old.reference), (Reason::Capability, Some(3)));
    h.capabilities.table = true;
    for target in [Target::Ios, Target::Android, Target::HarmonyOs] {
        h.target = target;
        let error = verify(&h, target, &[block(&bytes)]).unwrap_err();
        assert_eq!(
            (error.reason, error.reference),
            (Reason::Capability, Some(3))
        );
    }
    for target in [Target::MacOs, Target::Windows, Target::Linux] {
        h.target = target;
        let (stats, Some(View::Table(t))) =
            codec::inspect(&h, target, &[block(&bytes)], Some(0)).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            stats.required,
            Capabilities {
                content: true,
                table: true,
                text: true,
                ..Default::default()
            }
        );
        assert_eq!((t.reference, stats.nodes, stats.depth), (3, 11, 4));
        assert_eq!(stats.scratch_bytes, 2 * size_of::<&str>());
        assert_eq!(values(t.columns), [(4, "A"), (5, "A")]);
        let mut rows = t.rows.into_iter();
        let a = rows.next().unwrap();
        let b = rows.next().unwrap();
        assert_eq!(
            (a.reference, a.key, b.reference, b.key),
            (6, "é", 9, "e\u{301}")
        );
        assert_eq!(values(a.cells), [(7, "x"), (8, "")]);
        assert_eq!(values(b.cells), [(10, "x"), (11, "y")]);
    }
}

#[test]
fn table_rejects_incomplete_rows_and_charges_each_occurrence() {
    let mut t = table();
    t.rows[1].cells.pop();
    assert_eq!(bytes(t).unwrap_err().reference, Some(9));
    let mut t = table();
    t.rows[1].key = "é".into();
    assert_eq!(bytes(t).unwrap_err().reference, Some(9));
    let mut t = table();
    t.columns[0].value = " \u{feff}".into();
    assert_eq!(bytes(t).unwrap_err().reference, Some(4));

    let mut t = table();
    t.rows[0].key = "a".into();
    t.rows[1].key = "b".into();
    let data = bytes(t).unwrap();
    let mut h = host();
    h.capabilities.table = true;
    h.limits.text_bytes = 7;
    h.limits.strings = 0;
    let check = |h: &Host, data: &[u8]| verify(h, h.target, &[block(data)]);
    check(&h, &data).unwrap();
    for end in 0..data.len() {
        assert!(check(&h, &data[..end]).is_err());
    }
    // 首个表头、次行原键、末格指令分别损坏，诊断指向对应的原引用。
    for (at, byte, reference) in [(32, b' ', 4), (71, b'a', 9), (80, 56, 11)] {
        let mut bad = data.clone();
        bad[at] = byte;
        assert_eq!(check(&h, &bad).unwrap_err().reference, Some(reference));
    }
    let mut bad = data.clone();
    bad[21..25].fill(0xff);
    assert_eq!(check(&h, &bad).unwrap_err().reason, Reason::Instruction);
    // 即使宿主允许局部字符串，也不能和原键暂存同时占用。
    let mut prefixed = data.clone();
    prefixed[2] = 1;
    prefixed.splice(4..4, [0, 0]);
    h.limits.strings = 1;
    assert_eq!(check(&h, &prefixed).unwrap_err().reason, Reason::Encoding);
    h.limits.text_bytes -= 1;
    assert_eq!(check(&h, &data).unwrap_err().reference, Some(11));
    h.limits = Limits {
        scratch_bytes: 2 * size_of::<&str>() - 1,
        ..MAX
    };
    assert_eq!(check(&h, &data).unwrap_err().reason, Reason::Budget);
}
