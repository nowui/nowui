use super::*;

fn page(levels: &[u8]) -> Page {
    Page {
        page: 1,
        content: 2,
        body: Body::Tree(Tree {
            reference: 3,
            label: "T".into(),
            nodes: levels
                .iter()
                .enumerate()
                .map(|(i, &level)| TreeNode {
                    reference: i as u32 + 4,
                    level,
                    key: i.to_string(),
                    text: "X".into(),
                })
                .collect(),
        }),
    }
}

fn block(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: HOME,
    }
}

#[test]
fn tree_preserves_preorder_and_requires_desktop_tree_support() {
    let levels = [1, 2, 1, 2, 3];
    let bytes = encode(&page(&levels)).unwrap();
    let mut h = host();
    h.capabilities.list = true;
    h.capabilities.table = true;
    let old = verify(&h, h.target, &[block(&bytes)]).unwrap_err();
    assert_eq!((old.reason, old.reference), (Reason::Capability, Some(3)));
    h.capabilities.tree = true;
    for target in [Target::Ios, Target::Android, Target::HarmonyOs] {
        h.target = target;
        let err = verify(&h, target, &[block(&bytes)]).unwrap_err();
        assert_eq!((err.reason, err.reference), (Reason::Capability, Some(3)));
    }
    for target in [Target::MacOs, Target::Windows, Target::Linux] {
        h.target = target;
        let (stats, Some(View::Tree(tree))) =
            codec::inspect(&h, target, &[block(&bytes)], Some(0)).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            stats.required,
            Capabilities {
                content: true,
                text: true,
                tree: true,
                ..Default::default()
            }
        );
        assert_eq!(
            (stats.depth, stats.nodes, tree.reference, tree.label),
            (5, 8, 3, "T")
        );
        assert_eq!(stats.scratch_bytes, levels.len() * size_of::<&str>());
        assert_eq!(tree.nodes.len(), levels.len());
        for (i, node) in tree.nodes.iter().enumerate() {
            assert_eq!((node.reference, node.level), (i as u32 + 4, levels[i]));
            assert_eq!(node.key, i.to_string());
            assert_eq!(node.text, "X");
        }
    }
}

#[test]
fn tree_checks_hidden_descendants_and_global_keys_before_open() {
    for levels in [&[][..], &[0], &[2], &[1, 3]] {
        assert_eq!(
            encode(&page(levels)).unwrap_err().reason,
            Reason::Instruction
        );
    }
    let deep = page(&(1..=15).collect::<Vec<_>>());
    let err = encode(&deep).unwrap_err();
    assert_eq!((err.reason, err.reference), (Reason::Budget, Some(18)));
    let mut h = host();
    h.capabilities.tree = true;
    let bytes = encode(&page(&[1, 2, 1, 2, 3])).unwrap();
    let check = |h: &Host, b: &[u8]| verify(h, h.target, &[block(b)]);
    // 第一个层级必须是 1。切换到另一根之后也不能跳层或复用前一子树的键。
    for (offset, value, site) in [
        (25, b' ', 3),
        (31, 2, 4),
        (31 + 3 * 12, 3, 7),
        (34 + 3 * 12, b'1', 7),
        (37 + 4 * 12, 0, 8),
    ] {
        let mut bad = bytes.clone();
        bad[offset] = value;
        assert_eq!(check(&h, &bad).unwrap_err().reference, Some(site));
    }
    for end in 0..bytes.len() {
        assert!(check(&h, &bytes[..end]).is_err());
    }
    let mut bad = bytes.clone();
    bad[21..23].fill(0xff);
    assert_eq!(check(&h, &bad).unwrap_err().reason, Reason::Instruction);
    let mut prefixed = bytes.clone();
    prefixed[2] = 1;
    prefixed.splice(4..4, [0, 0]);
    assert_eq!(check(&h, &prefixed).unwrap_err().reason, Reason::Encoding);
    h.limits.text_bytes = 11;
    h.limits.depth = 5;
    check(&h, &bytes).unwrap();
    h.limits.text_bytes -= 1;
    assert_eq!(check(&h, &bytes).unwrap_err().reference, Some(8));
    h.limits = Limits { depth: 3, ..MAX };
    assert_eq!(check(&h, &bytes).unwrap_err().reference, Some(5));
}
