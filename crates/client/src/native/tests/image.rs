use super::*;
use sha2::{Digest, Sha256};

fn image<S: From<&'static str>>() -> Image<S> {
    let member = |reference, name: &'static str| ImageMember {
        reference,
        name: name.into(),
        file: "src/resources/a.svg".into(),
        width: 3,
        height: 2,
        directional: reference == 5,
        byte_length: 1,
        sha256: Sha256::digest([7]).into(),
    };
    Image {
        reference: 3,
        source: member(4, "a"),
        fallback: Some(member(5, "b")),
        width: ImageSize {
            reference: 6,
            value: 4,
        },
        height: ImageSize {
            reference: 7,
            value: 5,
        },
        access: ImageAccess::Label {
            reference: 8,
            value: "α".into(),
        },
    }
}

fn encode_image(image: Image) -> Result<Vec<u8>, Failure> {
    encode(&Page {
        page: 1,
        content: 2,
        body: Body::Image(Box::new(image)),
    })
}

fn block(bytes: &[u8]) -> Block<'_> {
    Block {
        bytes,
        references: HOME,
    }
}

fn setup() -> Host {
    let mut h = host();
    h.capabilities = Capabilities {
        content: true,
        image: true,
        ..Default::default()
    };
    h
}

fn manifest(h: &Host, bytes: &[u8]) -> Vec<u8> {
    manifest_for(h, block(bytes))
}

fn manifest_for(h: &Host, page: Block<'_>) -> Vec<u8> {
    Manifest {
        version: VERSION,
        target: h.target,
        build_id: "a".repeat(64),
        sdk_abi: "b".repeat(64),
        theme: "c".repeat(64),
        entry: 1,
        required: h.capabilities,
        pages: vec![PageEntry::new("/", page)],
    }
    .encode()
    .unwrap()
}

#[test]
fn same_bytes_preserve_both_roles_and_require_separate_installation() {
    let bytes = encode_image(image()).unwrap();
    let mut h = setup();
    let (stats, Some(View::Image(i))) =
        codec::inspect(&h, h.target, &[block(&bytes)], Some(0)).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        (stats.required, stats.nodes, stats.depth),
        (h.capabilities, 8, 3)
    );
    let other = i.fallback.as_ref().unwrap();
    assert_eq!(
        (
            i.reference,
            i.source.reference,
            other.reference,
            i.width.reference,
            i.height.reference
        ),
        (3, 4, 5, 6, 7)
    );
    assert_eq!((i.source.name, other.name), ("a", "b"));
    assert_eq!(i.source.sha256, other.sha256);
    assert_ne!(i.source.directional, other.directional);
    assert_eq!(
        i.access,
        ImageAccess::Label {
            reference: 8,
            value: "α"
        }
    );
    let raw = manifest(&h, &bytes);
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
    h.capabilities.image = false;
    assert_eq!(
        verify(&h, h.target, &[block(&bytes)]).unwrap_err().reason,
        Reason::Capability
    );
    assert!(
        !String::from_utf8(manifest(&h, &bytes))
            .unwrap()
            .contains("\"image\"")
    );
}

#[test]
fn exact_slots_and_limits_are_checked_before_use() {
    let mut h = setup();
    let bytes = encode_image(image()).unwrap();
    for n in 0..bytes.len() {
        assert!(verify(&h, h.target, &[block(&bytes[..n])]).is_err());
    }
    // 无标签文案、无回退时同样保留独立装饰与宽高位置。
    let mut plain = image();
    plain.fallback = None;
    plain.width.reference = 5;
    plain.height.reference = 6;
    plain.access = ImageAccess::Decorative { reference: 7 };
    let raw = encode_image(plain).unwrap();
    let b = Block {
        bytes: &raw,
        references: &HOME[..7],
    };
    let (_, Some(View::Image(single))) = codec::inspect(&h, h.target, &[b], Some(0)).unwrap()
    else {
        panic!()
    };
    assert!(single.fallback.is_none());
    assert_eq!(single.access, ImageAccess::Decorative { reference: 7 });
    for field in 0..5 {
        let mut bad = image();
        match field {
            0 => bad.fallback.as_mut().unwrap().name = "a".into(),
            1 => bad.source.file = "src/resources/../a.svg".into(),
            2 => bad.width.value = 1 << 53,
            3 => bad.height.value = 0,
            _ => bad.source.byte_length = 0,
        }
        assert!(encode_image(bad).is_err());
    }
    // 每次使用都计字节，不能靠相同文件名抵扣。
    h.limits.text_bytes = 2 * "src/resources/a.svg".len() + 4;
    verify(&h, h.target, &[block(&bytes)]).unwrap();
    h.limits.text_bytes -= 1;
    assert_eq!(
        verify(&h, h.target, &[block(&bytes)]).unwrap_err().reason,
        Reason::Budget
    );
}

#[test]
fn altered_member_instructions_point_to_the_original_reference() {
    let bytes = encode_image(image()).unwrap();
    let h = setup();
    let source = bytes
        .windows(5)
        .position(|w| w == [23, 4, 0, 0, 0])
        .unwrap();
    let backup = source + 5 + 2 + 2 + 8 + 8 + 1 + 4 + 32;
    for (offset, value, site) in [
        (source, 24, 4),
        (source + 1, 5, 4),
        (source + 25, 2, 4),
        (backup, 23, 5),
        (backup + 5, 0, 5),
        (bytes.len() - 7, 27, 8),
    ] {
        let mut changed = bytes.clone();
        changed[offset] = value;
        let failure = verify(&h, h.target, &[block(&changed)]).unwrap_err();
        assert_eq!(failure.reference, Some(site));
    }
}

mod icon;
mod install;
mod stack;
