use super::*;
use std::{cell::Cell, num::NonZeroU64};

#[derive(Default)]
struct Grants {
    deny: Cell<Option<Test>>,
    block: Cell<Option<Usage>>,
    opened: Cell<usize>,
}

impl Authority for &Grants {
    fn authorize_lookup(&self, _: Uuid, request: &Request, _: Uuid) -> Result<()> {
        if self.deny.get() == Some(request.test) {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    fn authorize(&self, _: Uuid, usage: Usage, resource: &Resource, _: Uuid) -> Result<()> {
        if self.block.get() == Some(usage) {
            return Err(Error::Rejected);
        }
        match (usage, resource.scope.purpose) {
            (Usage::Encrypt, Purpose::Field)
            | (Usage::Index(_) | Usage::Lookup(_), Purpose::Lookup) => Ok(()),
            (Usage::Recheck(_), Purpose::Field) => {
                self.opened.set(self.opened.get() + 1);
                Ok(())
            }
            _ => Err(Error::Rejected),
        }
    }
}

fn column() -> BoundLookup {
    BoundLookup {
        binding: Binding {
            build_id: [b'a'; 64],
            operation: Uuid::new_v4(),
            module: Uuid::new_v4(),
            model: Uuid::new_v4(),
            field: Uuid::new_v4(),
            rule: Uuid::new_v4(),
            scope: Scope {
                environment: Uuid::new_v4(),
                domain: Uuid::new_v4(),
                purpose: Purpose::Lookup,
            },
        },
        nullable: true,
        required: false,
        max_length: 16,
        input_length: 16,
        input_nullable: true,
    }
}

fn item(id: u128, value: Option<&str>) -> Item<Option<&str>> {
    Item {
        index: 0,
        object: Uuid::from_u128(id),
        version: NonZeroU64::MIN,
        value,
    }
}
fn candidate(row: &Item<Entry>) -> Item<&Entry> {
    Item {
        index: row.index,
        object: row.object,
        version: row.version,
        value: &row.value,
    }
}

#[test]
fn missing_null_and_empty_require_distinct_decisions() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let mut field = column();
    let scope = field.binding.scope;
    keys.activate(scope, None)?;
    keys.activate(
        Scope {
            purpose: Purpose::Field,
            ..scope
        },
        None,
    )?;
    let empty = field.index(&keys, subject, item(1, Some("")))?;
    let null = field.index(&keys, subject, item(2, None))?;
    let rows = [candidate(&empty), candidate(&null)];
    grants.deny.set(Some(Test::IsNull));
    assert_eq!(field.matching(&keys, subject, Input::Missing, &rows)?, None);
    assert_eq!(
        field.matching(&keys, subject, Input::Null, &[]),
        Err(Error::Rejected)
    );
    assert_eq!(
        field.matching(&keys, subject, Input::Text(""), &rows)?,
        Some(vec![empty.object])
    );
    grants.deny.set(Some(Test::Equal));
    assert_eq!(
        field.matching(&keys, subject, Input::Null, &rows)?,
        Some(vec![null.object])
    );
    assert_eq!(
        field.matching(&keys, subject, Input::Text(""), &rows),
        Err(Error::Rejected)
    );
    field.required = true;
    field.input_nullable = false;
    for input in [
        Input::Missing,
        Input::Null,
        Input::Text("0123456789abcdefg"),
    ] {
        assert_eq!(
            field.matching(&keys, subject, input, &rows),
            Err(Error::InvalidInput)
        );
    }
    Ok(())
}

#[test]
fn each_candidate_is_rechecked_before_deduplication() -> Result<()> {
    let grants = Grants::default();
    let field = column();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let scope = field.binding.scope;
    let old = keys.activate(scope, None)?;
    let content = Scope {
        purpose: Purpose::Field,
        ..scope
    };
    let first = keys.activate(content, None)?;
    let a = field.index(&keys, subject, item(2, Some("é")))?;
    keys.activate(scope, Some(old))?;
    let b = field.index(&keys, subject, item(1, Some("é")))?;
    keys.activate(content, Some(first))?;
    let mut c = field.index(&keys, subject, item(3, Some("e\u{301}")))?;
    assert!(a.value.tag[..] != b.value.tag[..]);
    assert!(b.value.tag[..] != c.value.tag[..]);
    // 模拟候选误中，必须按已认证原值排除。
    c.value.tag.copy_from_slice(&b.value.tag[..]);
    let rows = [candidate(&a), candidate(&b), candidate(&a), candidate(&c)];
    let query = || Input::Text("é");
    assert_eq!(
        field.matching(&keys, subject, query(), &rows)?,
        Some(vec![b.object, a.object])
    );
    assert_eq!(grants.opened.get(), 4);
    for usage in [Usage::Lookup, Usage::Recheck] {
        grants.block.set(Some(usage(Request {
            binding: field.binding,
            test: Test::Equal,
        })));
        assert_eq!(
            field.matching(&keys, subject, query(), &rows),
            Err(Error::Rejected)
        );
    }
    grants.block.set(None);
    let mut wrong = candidate(&a);
    wrong.object = b.object;
    assert!(field.matching(&keys, subject, query(), &[wrong]).is_err());
    let mut stale = candidate(&b);
    stale.version = NonZeroU64::new(2).unwrap();
    assert!(
        field
            .matching(&keys, subject, query(), &[candidate(&b), stale])
            .is_err()
    );
    keys.revoke(scope, old)?;
    assert_eq!(
        field.matching(&keys, subject, query(), &rows),
        Err(Error::Rejected)
    );
    assert_eq!(
        field.matching(&keys, subject, query(), &[candidate(&b)])?,
        Some(vec![b.object])
    );
    keys.revoke(content, first)?;
    assert_eq!(
        field.matching(&keys, subject, query(), &[candidate(&b)]),
        Err(Error::Rejected)
    );
    Ok(())
}
