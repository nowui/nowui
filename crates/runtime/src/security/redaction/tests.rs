use super::*;

const APPROVAL: Approval = Approval {
    field_id: Uuid::from_u128(1),
    vocabulary_version: Uuid::from_u128(2),
    rules_version: Uuid::from_u128(3),
};
const LIMITS: Limits = Limits {
    policy_bytes: 128,
    input_bytes: 512,
    pending_bytes: 64,
    transitions: 1024,
};

#[test]
fn every_byte_boundary_preserves_the_same_original_ranges() {
    let policy = Policy::compile(
        APPROVAL,
        &["甲-乙", "乙😀", "😀x", "yz"],
        &['-', ' '],
        LIMITS,
    )
    .unwrap();
    let text = "前-甲- 乙😀-xyz-甲-后";
    for split in 0..=text.len() {
        let (first, last) = text.as_bytes().split_at(split);
        let mut stream = policy.stream();
        let mut result = stream.push(APPROVAL, first).unwrap();
        result.push_str(&stream.push(APPROVAL, last).unwrap());
        result.push_str(&stream.finish(APPROVAL).unwrap());
        assert_eq!(result, "前-**-甲-后");
    }
}

#[test]
fn only_proven_prefixes_leave_the_stream() {
    let policy = Policy::compile(APPROVAL, &["abcd", "bc", "abcde"], &['-'], LIMITS).unwrap();
    let mut stream = policy.stream();
    assert_eq!(stream.push(APPROVAL, b"Xab-").unwrap(), "X");
    assert_eq!(stream.push(APPROVAL, b"c").unwrap(), "");
    assert_eq!(stream.push(APPROVAL, b"d-").unwrap(), "");
    assert_eq!(stream.push(APPROVAL, b"f-a").unwrap(), "*-f-");
    assert_eq!(stream.finish(APPROVAL).unwrap(), "a");
}

#[test]
fn changes_and_invalid_input_stop_delivery() {
    let policy = Policy::compile(APPROVAL, &["ab"], &[], LIMITS).unwrap();
    let other = Uuid::from_u128(4);
    for changed in [
        Approval {
            field_id: other,
            ..APPROVAL
        },
        Approval {
            rules_version: other,
            ..APPROVAL
        },
        Approval {
            vocabulary_version: other,
            ..APPROVAL
        },
    ] {
        let mut stream = policy.stream();
        assert_eq!(stream.push(APPROVAL, b"a").unwrap(), "");
        assert_eq!(stream.push(changed, b"b"), Err(Error::Rejected));
        assert_eq!(stream.push(APPROVAL, b"b"), Err(Error::Stopped));
        assert_eq!(stream.finish(APPROVAL), Err(Error::Stopped));
        let mut stream = policy.stream();
        stream.push(APPROVAL, b"a").unwrap();
        assert_eq!(stream.finish(changed), Err(Error::Rejected));
    }
    let mut partial = policy.stream();
    assert_eq!(partial.push(APPROVAL, &[0xf0, 0x9f]).unwrap(), "");
    assert_eq!(partial.finish(APPROVAL), Err(Error::InvalidUtf8));
    let mut invalid = policy.stream();
    assert_eq!(
        invalid.push(APPROVAL, &[b'a', 0xc0]),
        Err(Error::InvalidUtf8)
    );
    assert_eq!(invalid.finish(APPROVAL), Err(Error::Stopped));
}

#[test]
fn limits_cover_ignored_runs_partial_scalars_and_concurrent_prefixes() {
    assert!(matches!(
        Policy::compile(APPROVAL, &["-"], &['-'], LIMITS),
        Err(Error::InvalidPolicy)
    ));
    assert!(matches!(
        Policy::compile(
            APPROVAL,
            &["aa"],
            &['-'],
            Limits {
                policy_bytes: 2,
                ..LIMITS
            }
        ),
        Err(Error::Limit)
    ));
    for (limits, bytes) in [
        (
            Limits {
                input_bytes: 2,
                ..LIMITS
            },
            &b"xyz"[..],
        ),
        (
            Limits {
                pending_bytes: 2,
                ..LIMITS
            },
            b"a--",
        ),
        (
            Limits {
                pending_bytes: 2,
                ..LIMITS
            },
            &[0xf0, 0x9f, 0x98],
        ),
        (
            Limits {
                transitions: 2,
                ..LIMITS
            },
            b"aa",
        ),
    ] {
        let policy = Policy::compile(APPROVAL, &["aa"], &['-'], limits).unwrap();
        let mut stream = policy.stream();
        assert_eq!(stream.push(APPROVAL, bytes), Err(Error::Limit));
        assert_eq!(stream.finish(APPROVAL), Err(Error::Stopped));
    }
}

// 独立枚举整段原文中每一个起点，按完整区间合并，和每次只推一个字节的结果对照。
#[test]
fn streamed_overlaps_match_whole_text() {
    let words = ["aba", "ba", "ababa", "bb", "aa"];
    let policy = Policy::compile(APPROVAL, &words, &['-'], LIMITS).unwrap();
    for mut pattern in 0..3usize.pow(7) {
        let mut text = String::new();
        for _ in 0..7 {
            text.push(['a', 'b', '-'][pattern % 3]);
            pattern /= 3;
        }
        let positions: Vec<_> = text.match_indices(['a', 'b']).map(|(i, _)| i).collect();
        let plain = text.replace('-', "");
        let mut expected = String::new();
        let mut end = 0;
        for (i, &start) in positions.iter().enumerate() {
            for word in words {
                if plain[i..].starts_with(word) {
                    if start >= end {
                        expected.push_str(&text[end..start]);
                        expected.push('*');
                    }
                    end = end.max(positions[i + word.len() - 1] + 1);
                }
            }
        }
        expected.push_str(&text[end..]);
        let mut stream = policy.stream();
        let mut result = String::new();
        for byte in text.bytes() {
            result.push_str(&stream.push(APPROVAL, &[byte]).unwrap());
        }
        result.push_str(&stream.finish(APPROVAL).unwrap());
        assert_eq!(result, expected);
    }
}
