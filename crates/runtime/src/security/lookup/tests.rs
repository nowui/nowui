use super::*;
use std::{cell::Cell, num::NonZeroU64};

#[derive(Default)]
struct Grants {
    deny: Cell<Option<Test>>,
    block: Cell<Option<Usage>>,
    denied_generation: Cell<Option<Uuid>>,
    opened: Cell<usize>,
    queried: Cell<usize>,
    masked: Cell<usize>,
}

impl Authority for &Grants {
    fn authorize_lookup(&self, _: Uuid, request: &Request, _: Uuid) -> Result<()> {
        self.queried.set(self.queried.get() + 1);
        if self.deny.get() == Some(request.test) {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    fn authorize(
        &self,
        _: Uuid,
        usage: Usage,
        resource: &Resource,
        generation: Uuid,
    ) -> Result<()> {
        if self.block.get() == Some(usage) || self.denied_generation.get() == Some(generation) {
            return Err(Error::Rejected);
        }
        match (usage, resource.scope.purpose) {
            (
                Usage::Encrypt | Usage::Reprotect | Usage::Reindex | Usage::ProtectInput { .. },
                Purpose::Field,
            )
            | (Usage::Index(_) | Usage::Lookup(_), Purpose::Lookup) => Ok(()),
            (Usage::Mask { .. }, Purpose::Field) => {
                self.masked.set(self.masked.get() + 1);
                Ok(())
            }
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
        writer: None,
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
fn stored_content_is_bound_to_its_object_and_field_revision() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let field = column();
    let scope = field.binding.scope;
    let generation = keys.activate(scope, None)?;
    keys.activate(
        Scope {
            purpose: Purpose::Field,
            ..scope
        },
        None,
    )?;
    let row = field.index(&keys, subject, item(1, None))?;
    let (bytes, _) = row.value.stored(generation)?;
    let condition = field.condition(&keys, subject, Input::Null)?.unwrap();
    let restored = field.restore(row.object, row.version, &bytes)?;
    assert!(condition.matches(&keys, subject, &restored)?);

    let other = field.restore(Uuid::new_v4(), row.version, &bytes)?;
    let newer = field.restore(row.object, NonZeroU64::new(2).unwrap(), &bytes)?;
    for mismatch in [other, newer] {
        assert!(condition.matches(&keys, subject, &mismatch).is_err());
    }
    Ok(())
}

#[test]
fn lookup_rotation_checks_both_generations_and_preserves_content() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let mut field = column();
    let scope = field.binding.scope;
    let old = keys.activate(scope, None)?;
    keys.activate(
        Scope {
            purpose: Purpose::Field,
            ..scope
        },
        None,
    )?;
    let input = item(1, None);
    let seed = field.index(&keys, subject, item(1, None))?;
    let (bytes, tag) = seed.value.stored(old)?;
    let row = field.restore(input.object, input.version, &bytes)?;
    let write = Binding {
        operation: Uuid::new_v4(),
        ..field.binding
    };
    field.writer = Some(write.operation);
    let source = BoundField::for_lookup(write, None);
    let rows = [input];

    let next = keys.begin_lookup(scope, old)?;
    assert!(keys.begin_lookup(scope, old).is_err());
    assert!(keys.activate(scope, Some(old)).is_err());
    assert!(keys.finish_lookup(scope, next, old).is_err());
    assert!(field.protect_input(&keys, subject, &source, &rows).is_err());
    let dual = || field.protect_input_pair(&keys, subject, &source, &rows, (old, next));
    let rebuild = |tag: &[u8], existing: Option<&[u8]>| {
        field.reindex(&keys, subject, &row, (old, next), tag, existing)
    };
    for denied in [old, next] {
        grants.denied_generation.set(Some(denied));
        assert!(dual().is_err() && rebuild(&tag, None).is_err());
    }
    grants.denied_generation.set(None);
    grants.block.set(Some(Usage::Reindex));
    assert!(rebuild(&tag, None).is_err());
    let pair = dual()?.pop().unwrap().value;
    grants.block.set(None);
    assert!(pair.old_tag == tag && pair.new_tag != tag);
    assert!(rebuild(&tag, None)?.as_ref() == Some(&pair.new_tag));
    assert!(rebuild(&tag, Some(&pair.new_tag))?.is_none());
    assert!(rebuild(&pair.new_tag, None).is_err() && rebuild(&tag, Some(&tag)).is_err());
    let written = field.restore(row.object, row.version, &pair.data)?;
    for (generation, expected) in [(old, &tag), (next, &pair.new_tag)] {
        let condition = field
            .condition_at(&keys, subject, Input::Null, generation)?
            .unwrap();
        assert!(condition.tag.as_slice() == expected);
        assert!(condition.matches(&keys, subject, &row)?);
        assert!(condition.matches(&keys, subject, &written)?);
    }
    keys.finish_lookup(scope, old, next)?;
    assert!(
        field
            .condition_at(&keys, subject, Input::Null, old)
            .is_err()
    );
    let active = field.condition(&keys, subject, Input::Null)?.unwrap();
    assert!(active.generation == next && active.matches(&keys, subject, &row)?);
    Ok(())
}

#[test]
fn content_rotation_preserves_exact_matching_and_needs_its_own_permission() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let field = column();
    let scope = Scope {
        purpose: Purpose::Field,
        ..field.binding.scope
    };
    let lookup = keys.activate(field.binding.scope, None)?;
    let previous = keys.activate(scope, None)?;
    let original = field.index(&keys, subject, item(1, None))?;
    let (bytes, tag) = original.value.stored(lookup)?;
    let old = field.restore(original.object, original.version, &bytes)?;
    let test = field.condition(&keys, subject, Input::Null)?.unwrap();
    let pair = (previous, keys.activate(scope, Some(previous))?);
    let replace = |row, generation| field.reprotect(&keys, subject, row, pair, (generation, &tag));
    grants.block.set(Some(Usage::Reprotect));
    assert!(replace(&old, lookup).is_err());
    grants.block.set(None);
    assert!(replace(&old, pair.1).is_err());
    let new = replace(&old, lookup)?.unwrap();
    let current = field.restore(original.object, original.version, &new)?;
    assert!(replace(&current, lookup)?.is_none());
    assert!(test.matches(&keys, subject, &old)?);
    keys.revoke(scope, previous)?;
    assert!(test.matches(&keys, subject, &old).is_err());
    assert!(test.matches(&keys, subject, &current)?);
    Ok(())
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

fn mask() -> crate::security::fields::PhoneRule {
    crate::security::fields::PhoneRule {
        revision: Uuid::new_v4(),
        digits: 4,
        prefix: 1,
        suffix: 1,
    }
}

#[test]
fn display_reuses_only_verified_content_and_requires_its_own_grant() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let field = column();
    let binding = field.binding;
    keys.activate(binding.scope, None)?;
    let content = Scope {
        purpose: Purpose::Field,
        ..binding.scope
    };
    let generation = keys.activate(content, None)?;
    let row = field.index(&keys, subject, item(1, Some("1234")))?;
    let null = field.index(&keys, subject, item(2, None))?;
    let rule = mask();
    let output = BoundField::for_lookup(binding, Some(rule));
    let rows = [candidate(&null), candidate(&row)];
    let run = |display: &BoundField| {
        field.matching_display(&keys, subject, Input::Text("1234"), &rows, display)
    };
    for other in [
        Binding {
            field: Uuid::new_v4(),
            ..binding
        },
        Binding {
            model: Uuid::new_v4(),
            ..binding
        },
        Binding {
            module: Uuid::new_v4(),
            ..binding
        },
        Binding {
            operation: Uuid::new_v4(),
            ..binding
        },
        Binding {
            build_id: [b'b'; 64],
            ..binding
        },
        Binding {
            scope: Scope {
                domain: Uuid::new_v4(),
                ..binding.scope
            },
            ..binding
        },
    ] {
        assert!(matches!(
            run(&BoundField::for_lookup(other, Some(rule))),
            Err(Error::Rejected)
        ));
    }
    assert_eq!(grants.queried.get(), 0);
    grants.block.set(Some(Usage::Mask {
        operation: binding.operation,
        build_id: binding.build_id,
        rule,
    }));
    assert!(matches!(run(&output), Err(Error::Rejected)));
    assert_eq!(grants.masked.get(), 0);
    grants.block.set(None);
    let result = run(&output)?.unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].object, row.object);
    assert!(result[0].value.as_deref() == Some("1**4"));
    let result = field
        .matching_display(&keys, subject, Input::Null, &rows, &output)?
        .unwrap();
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].object, null.object);
    assert!(result[0].value.is_none());
    assert_eq!(grants.masked.get(), 2);
    keys.revoke(content, generation)?;
    assert!(
        field
            .matching_display(&keys, subject, Input::Null, &rows, &output)
            .is_err()
    );
    Ok(())
}

#[test]
fn two_lookup_generations_count_before_dedup_and_mask_each_object_once() -> Result<()> {
    let grants = Grants::default();
    let subject = Uuid::new_v4();
    let mut keys = EphemeralKeys::new(&grants)?;
    let field = column();
    let scope = field.binding.scope;
    let lookup = keys.activate(scope, None)?;
    let content = Scope {
        purpose: Purpose::Field,
        ..scope
    };
    keys.activate(content, None)?;
    let output = BoundField::for_lookup(field.binding, Some(mask()));
    let batch = |keys: &EphemeralKeys<_>| {
        (0..100)
            .map(|i| {
                let mut source = item(i + 1, Some("1234"));
                source.index = 99 - i as usize;
                field.index(keys, subject, source)
            })
            .collect::<Result<Vec<_>>>()
    };
    let old = batch(&keys)?;
    keys.activate(scope, Some(lookup))?;
    let new = batch(&keys)?;
    let mut candidates: Vec<_> = old.iter().chain(&new).rev().map(candidate).collect();
    let run = |rows: &[Item<&Entry>]| {
        field.matching_display(&keys, subject, Input::Text("1234"), rows, &output)
    };
    candidates.push(candidate(&old[0]));
    assert!(matches!(run(&candidates), Err(Error::InvalidInput)));
    assert_eq!(grants.queried.get(), 0);
    candidates.pop();
    let result = run(&candidates)?.unwrap();
    assert_eq!(result.len(), 100);
    for (row, original) in result.iter().zip(&old) {
        assert_eq!(
            (row.index, row.object, row.version),
            (original.index, original.object, original.version)
        );
        assert!(row.value.as_deref() == Some("1**4"));
    }
    assert_eq!(
        (
            grants.queried.get(),
            grants.opened.get(),
            grants.masked.get()
        ),
        (2, 200, 100)
    );
    // 去重后仍超过响应容量时，不能先截取再展示。
    let extra = field.index(&keys, subject, item(101, Some("1234")))?;
    let mut distinct: Vec<_> = new.iter().map(candidate).collect();
    distinct.push(candidate(&extra));
    assert!(matches!(run(&distinct), Err(Error::InvalidInput)));
    assert_eq!(grants.masked.get(), 100);
    keys.revoke(scope, lookup)?;
    assert!(matches!(
        field.matching_display(&keys, subject, Input::Text("1234"), &candidates, &output),
        Err(Error::Rejected)
    ));
    assert_eq!(grants.masked.get(), 100);
    Ok(())
}

#[test]
fn stored_input_needs_both_permissions_on_the_paired_writer() -> Result<()> {
    let grants = Grants::default();
    let mut keys = EphemeralKeys::new(&grants)?;
    let subject = Uuid::new_v4();
    let mut field = column();
    let read = field.binding;
    keys.activate(read.scope, None)?;
    keys.activate(
        Scope {
            purpose: Purpose::Field,
            ..read.scope
        },
        None,
    )?;
    let write = Binding {
        operation: Uuid::new_v4(),
        ..read
    };
    let input = BoundField::for_lookup(write, None);
    let mut rows = [item(1, None), item(2, Some(""))];
    rows[1].index = 3;
    assert!(field.protect_input(&keys, subject, &input, &rows).is_err());
    field.writer = Some(write.operation);
    let run = |input: &BoundField| field.protect_input(&keys, subject, input, &rows);
    assert!(run(&BoundField::for_lookup(read, None)).is_err());
    assert!(run(&BoundField::for_lookup(write, Some(mask()))).is_err());
    for usage in [
        Usage::Index(write),
        Usage::ProtectInput {
            build_id: write.build_id,
            operation: write.operation,
        },
    ] {
        grants.block.set(Some(usage));
        assert!(matches!(run(&input), Err(Error::Rejected)));
    }
    grants.block.set(Some(Usage::Index(read)));
    let stored = run(&input)?;
    assert_eq!(stored[1].index, 3);
    let candidates = [candidate(&stored[0]), candidate(&stored[1])];
    for (i, value) in [Input::Null, Input::Text("")].into_iter().enumerate() {
        assert_eq!(
            field.matching(&keys, subject, value, &candidates)?,
            Some(vec![rows[i].object])
        );
    }
    Ok(())
}
