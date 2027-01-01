use super::*;

pub(super) fn icon<S: From<&'static str>>() -> Icon<S> {
    let mut source = image().source;
    source.directional = true;
    Icon {
        reference: 3,
        source,
        access: ImageAccess::Label {
            reference: 5,
            value: "α".into(),
        },
    }
}

pub(super) fn encode_icon(icon: Icon) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::Icon(Box::new(icon)),
    })
}

pub(super) fn entry(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: &HOME[..5],
    }
}

pub(super) fn icon_host() -> Host {
    let mut h = setup();
    h.capabilities.image = false;
    h.capabilities.icon = true;
    h
}

#[test]
fn icon_is_a_separate_capability_and_requires_approval() {
    let bytes = encode_icon(icon()).unwrap();
    let h = setup();
    let denied = verify(&h, h.target, &[entry(&bytes)]).unwrap_err();
    assert_eq!(
        (denied.reason, denied.reference),
        (Reason::Capability, Some(3))
    );
    assert!(
        !serde_json::to_value(h.capabilities)
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("icon")
    );
    let mut h = icon_host();
    for t in [
        Target::MacOs,
        Target::Ios,
        Target::Windows,
        Target::Linux,
        Target::Android,
        Target::HarmonyOs,
    ] {
        h.target = t;
        let (stats, Some(View::Icon(i))) =
            codec::inspect(&h, t, &[entry(&bytes)], Some(0)).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            (stats.nodes, stats.depth, stats.required),
            (5, 3, h.capabilities)
        );
        assert_eq!(*i, icon());
    }
    let raw = manifest_for(&h, entry(&bytes));
    let current = Installation {
        generation: 1.try_into().unwrap(),
        manifest_sha256: Sha256::digest(&raw).into(),
        build_id: &"a".repeat(64),
        sdk_abi: &"b".repeat(64),
        theme: &"c".repeat(64),
        host: &h,
        images: None,
    };
    assert_eq!(
        admit(&current, &raw, &[&bytes]).err().unwrap().reason,
        Reason::Installation
    );
    let pic = encode_image(image()).unwrap();
    assert_eq!(
        verify(&h, h.target, &[block(&pic)]).unwrap_err().reason,
        Reason::Capability
    );
}

#[test]
fn only_one_source_and_one_meaning_fit_the_icon_block() {
    let mut h = icon_host();
    let mut i = icon();
    i.access = ImageAccess::Decorative { reference: 5 };
    let bytes = encode_icon(i).unwrap();
    let (_, Some(View::Icon(view))) =
        codec::inspect(&h, h.target, &[entry(&bytes)], Some(0)).unwrap()
    else {
        panic!()
    };
    assert_eq!(view.access, ImageAccess::Decorative { reference: 5 });
    for n in 0..bytes.len() {
        assert!(verify(&h, h.target, &[entry(&bytes[..n])]).is_err());
    }
    let source = bytes
        .windows(5)
        .position(|s| s == [23, 4, 0, 0, 0])
        .unwrap();
    assert_eq!(bytes[source - 5], 29);
    for (at, tag, site) in [
        (source, 24, 4),
        (source + 25, 2, 4),
        (bytes.len() - 5, 24, 5),
        (bytes.len() - 5, 25, 5),
        (bytes.len() - 5, 28, 5),
    ] {
        let mut bad = bytes.clone();
        bad[at] = tag;
        assert_eq!(
            verify(&h, h.target, &[entry(&bad)]).unwrap_err().reference,
            Some(site)
        );
    }
    let mut i = icon();
    i.access = ImageAccess::Label {
        reference: 5,
        value: "a".into(),
    };
    let bytes = encode_icon(i).unwrap();
    h.limits.text_bytes = "src/resources/a.svg".len() + 2;
    h.limits.scratch_bytes = 2 * size_of::<&str>();
    verify(&h, h.target, &[entry(&bytes)]).unwrap();
    h.limits.text_bytes -= 1;
    assert_eq!(
        verify(&h, h.target, &[entry(&bytes)]).unwrap_err().reason,
        Reason::Budget
    );
    h.limits.text_bytes += 1;
    h.limits.scratch_bytes -= 1;
    assert_eq!(
        verify(&h, h.target, &[entry(&bytes)]).unwrap_err().reason,
        Reason::Budget
    );
}
