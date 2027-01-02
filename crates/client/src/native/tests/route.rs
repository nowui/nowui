use super::*;

fn text(reference: u32, value: &str) -> Text {
    Text {
        reference,
        value: value.into(),
    }
}

fn wait() -> RouteWait {
    RouteWait {
        state: 3,
        initial: text(4, ""),
        button: 5,
        label: text(6, "A"),
        event: 7,
        wait: 8,
        navigation: 9,
        target: 16,
        argument: text(10, "k"),
        value: text(11, "e\u{301}"),
        confirmed: 12,
        result_read: text(13, "k"),
        update: 14,
        read: 15,
    }
}

fn finish() -> RouteFinish {
    RouteFinish {
        parameter: text(18, "k"),
        result_field: text(19, "k"),
        button: 20,
        read: 21,
        event: 22,
        finish: 23,
        argument: text(24, "k"),
        value: text(25, "é"),
    }
}

fn pack(entry: u32, body: Body) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: entry,
        content: entry + 1,
        body,
    })
}

fn pair() -> [Vec<u8>; 2] {
    [
        pack(1, Body::RouteWait(wait())).unwrap(),
        pack(16, Body::RouteFinish(finish())).unwrap(),
    ]
}

fn blocks(bytes: &[Vec<u8>; 2]) -> [Block<'_>; 2] {
    [
        Block {
            bytes: &bytes[0],
            references: &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        },
        Block {
            bytes: &bytes[1],
            references: &[16, 17, 18, 19, 20, 21, 22, 23, 24, 25],
        },
    ]
}

fn reader() -> Host {
    Host {
        target: Target::MacOs,
        capabilities: Capabilities {
            content: true,
            state: true,
            button: true,
            text: true,
            navigate: true,
            parameter: true,
            route_result: true,
            ..Default::default()
        },
        limits: MAX,
    }
}

#[test]
fn results_need_both_navigation_capabilities_and_the_original_sites() {
    let bytes = pair();
    let blocks = blocks(&bytes);
    let mut h = reader();
    let (stats, [Some(View::RouteWait(w)), Some(View::RouteFinish(f))]) =
        codec::inspect_pages(&h, h.target, &blocks, [true, true]).unwrap()
    else {
        panic!()
    };
    assert_eq!(stats.required, h.capabilities);
    assert_eq!((stats.pages, stats.nodes, stats.depth), (2, 25, 5));
    assert_eq!(
        (w.wait, w.navigation, w.target, w.confirmed, w.update),
        (8, 9, 16, 12, 14)
    );
    assert_eq!((f.read, f.event, f.finish), (21, 22, 23));
    assert_eq!((w.value.value, f.value.value), ("e\u{301}", "é"));
    assert_eq!(
        [
            w.argument.reference,
            w.result_read.reference,
            f.parameter.reference,
            f.result_field.reference,
            f.argument.reference,
            f.value.reference
        ],
        [10, 13, 18, 19, 24, 25]
    );
    assert!(verify(&h, h.target, &blocks[..1]).is_err());
    assert!(verify(&h, h.target, &blocks[1..]).is_err());
    for (i, site) in [2, 3, 5, 6, 8, 9, 10].into_iter().enumerate() {
        let mut h = reader();
        let c = &mut h.capabilities;
        *[
            &mut c.content,
            &mut c.state,
            &mut c.button,
            &mut c.text,
            &mut c.route_result,
            &mut c.navigate,
            &mut c.parameter,
        ][i] = false;
        let e = verify(&h, h.target, &blocks).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Capability, Some(site)));
    }
    h.target = Target::Windows;
    let e = verify(&h, h.target, &blocks).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Capability, Some(8)));
}

#[test]
fn empty_result_is_data_and_reused_strings_pay_for_each_use() {
    let mut bytes = pair();
    let mut f = finish();
    f.value.value.clear();
    bytes[1] = pack(16, Body::RouteFinish(f)).unwrap();
    let mut h = reader();
    h.limits.text_bytes = 6;
    let (_, Some(View::RouteFinish(f))) =
        codec::inspect(&h, h.target, &blocks(&bytes), Some(1)).unwrap()
    else {
        panic!()
    };
    assert_eq!((f.value.reference, f.value.value), (25, ""));
    h.limits.text_bytes = 5;
    let e = verify(&h, h.target, &blocks(&bytes)).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Budget, Some(13)));
    let mut f = finish();
    f.value = text(25, "1234");
    bytes[1] = pack(16, Body::RouteFinish(f)).unwrap();
    h.limits.text_bytes = 6;
    let e = verify(&h, h.target, &blocks(&bytes)).unwrap_err();
    assert_eq!(
        (e.page, e.reason, e.reference),
        (1, Reason::Budget, Some(25))
    );
    let mut f = finish();
    f.value = text(25, &"k".repeat(MAX.text_bytes - 2));
    let e = pack(16, Body::RouteFinish(f)).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Budget, Some(25)));
    for bad in ["", "\u{feff} ", "a\0"] {
        let mut w = wait();
        w.value = text(11, bad);
        let e = pack(1, Body::RouteWait(w)).unwrap_err();
        assert_eq!((e.reason, e.reference), (Reason::Encoding, Some(11)));
    }
}

#[test]
fn each_page_can_use_its_full_text_budget_but_the_bundle_shares_nodes_and_bytes() {
    let mut w = wait();
    let mut f = finish();
    // 入口的其余文本为 A、k、e 加组合音标、k。目标的三个 k 共用同一个表项。
    w.initial.value = "x".repeat(MAX.text_bytes - 6);
    f.value.value = "y".repeat(MAX.text_bytes - 3);
    let bytes = [
        pack(1, Body::RouteWait(w)).unwrap(),
        pack(16, Body::RouteFinish(f)).unwrap(),
    ];
    let blocks = blocks(&bytes);
    let mut h = reader();
    h.limits.total_bytes = bytes[0].len() + bytes[1].len();
    h.limits.nodes = 25;
    h.limits.strings = 4;
    h.limits.scratch_bytes = 4 * size_of::<&str>();
    let stats = verify(&h, h.target, &blocks).unwrap();
    assert_eq!(
        (stats.bytes, stats.nodes, stats.scratch_bytes),
        (h.limits.total_bytes, 25, h.limits.scratch_bytes)
    );
    for (limit, reason, page) in [
        (
            Limits {
                total_bytes: stats.bytes - 1,
                ..h.limits
            },
            Reason::Size,
            1,
        ),
        (
            Limits {
                nodes: 24,
                ..h.limits
            },
            Reason::Budget,
            1,
        ),
        (
            Limits {
                strings: 3,
                ..h.limits
            },
            Reason::Budget,
            0,
        ),
        (
            Limits {
                scratch_bytes: stats.scratch_bytes - 1,
                ..h.limits
            },
            Reason::Budget,
            0,
        ),
    ] {
        let err = verify(
            &Host {
                limits: limit,
                ..reader()
            },
            h.target,
            &blocks,
        )
        .unwrap_err();
        assert_eq!((err.reason, err.page), (reason, page));
    }
}

#[test]
fn return_field_parameter_and_jump_are_checked_independently() {
    let h = reader();
    let mut bytes = pair();
    let mut w = wait();
    w.target = w.read;
    let e = pack(1, Body::RouteWait(w)).unwrap_err();
    assert_eq!((e.reason, e.reference), (Reason::Navigation, Some(9)));
    let mut w = wait();
    w.target = 17;
    bytes[0] = pack(1, Body::RouteWait(w)).unwrap();
    let error = |bytes: &[Vec<u8>; 2]| verify(&h, h.target, &blocks(bytes)).unwrap_err();
    let e = error(&bytes);
    assert_eq!((e.reason, e.reference), (Reason::Navigation, Some(9)));
    bytes = pair();
    let mut f = finish();
    f.parameter = text(18, "x");
    bytes[1] = pack(16, Body::RouteFinish(f)).unwrap();
    assert_eq!(error(&bytes).reference, Some(18));
    let mut f = finish();
    f.result_field = text(19, "x");
    f.argument = text(24, "x");
    bytes[1] = pack(16, Body::RouteFinish(f)).unwrap();
    assert_eq!(error(&bytes).reference, Some(19));
    bytes = pair();
    // 合法下标，错误的返回字段。末两条指令各七字节。
    let end = bytes[1].len();
    bytes[1][end - 9] = 1;
    let e = error(&bytes);
    assert_eq!(
        (e.page, e.reason, e.reference),
        (1, Reason::Navigation, Some(24))
    );
    bytes[1] = pack(
        16,
        Body::Parameter {
            reference: 18,
            parameter: 19,
            name: "k".into(),
        },
    )
    .unwrap();
    let e = error(&bytes);
    assert_eq!(
        (e.page, e.reason, e.reference),
        (1, Reason::Navigation, Some(18))
    );
}
