use super::*;
use std::cell::Cell;

#[derive(Default)]
struct Policy {
    grant: Cell<Option<(Uuid, Usage, Uuid)>>,
    cleared: Cell<Option<(Scope, Uuid)>>,
}

impl Authority for &Policy {
    fn authorize(&self, subject: Uuid, usage: Usage, _: &Resource, generation: Uuid) -> Result<()> {
        if self.grant.get() != Some((subject, usage, generation)) {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    fn authorize_retirement(&self, scope: Scope, generation: Uuid) -> Result<()> {
        if self.cleared.get() != Some((scope, generation)) {
            return Err(Error::Rejected);
        }
        Ok(())
    }
}

fn resource(purpose: Purpose) -> Resource {
    Resource {
        scope: Scope {
            environment: Uuid::new_v4(),
            domain: Uuid::new_v4(),
            purpose,
        },
        owner: Uuid::new_v4(),
        object: Uuid::new_v4(),
        field: Uuid::new_v4(),
        version: NonZeroU64::MIN,
    }
}

#[test]
fn rotation_never_guesses_a_key_or_reuses_an_earlier_grant() -> Result<()> {
    let policy = Policy::default();
    let mut keys = EphemeralKeys::new(&policy)?;
    let writer = Uuid::new_v4();
    let reader = Uuid::new_v4();
    let item = resource(Purpose::Field);
    let scope = item.scope;
    let first = keys.activate(scope, None)?;
    let input = Uuid::new_v4();
    policy.grant.set(Some((writer, Usage::Encrypt, first)));
    let value = keys.encrypt(writer, &item, input.as_bytes())?;
    assert!(keys.decrypt(writer, &item, &value).is_err());
    let second = keys.activate(scope, Some(first))?;
    assert!(keys.activate(scope, None).is_err());
    assert!(keys.activate(scope, Some(first)).is_err());
    assert!(keys.encrypt(writer, &item, &[]).is_err());
    policy.grant.set(Some((writer, Usage::Encrypt, second)));
    let recent = keys.encrypt(writer, &item, &[])?;
    policy.grant.set(Some((reader, Usage::Decrypt, first)));
    assert!(keys.decrypt(reader, &item, &value)?.as_ref() == input.as_bytes());
    assert!(keys.decrypt(reader, &item, &recent).is_err());
    policy.grant.set(None);
    assert!(keys.decrypt(reader, &item, &value).is_err());
    policy.grant.set(Some((reader, Usage::Decrypt, first)));
    assert!(keys.retire(scope, first).is_err());
    keys.revoke(scope, second)?;
    assert!(keys.decrypt(reader, &item, &value).is_ok());
    policy.grant.set(Some((reader, Usage::Decrypt, second)));
    assert!(keys.decrypt(reader, &item, &recent).is_err());
    policy.grant.set(Some((writer, Usage::Encrypt, second)));
    assert!(keys.encrypt(writer, &item, &[]).is_err());
    policy.cleared.set(Some((scope, second)));
    assert!(keys.retire(scope, second).is_err());
    assert!(keys.retire(scope, first).is_err());
    policy.cleared.set(Some((scope, first)));
    keys.retire(scope, first)?;
    policy.grant.set(Some((reader, Usage::Decrypt, first)));
    assert!(keys.decrypt(reader, &item, &value).is_err());
    Ok(())
}

#[test]
fn field_values_cannot_move_between_resources_or_process_stores() -> Result<()> {
    let policy = Policy::default();
    let mut keys = EphemeralKeys::new(&policy)?;
    let subject = Uuid::new_v4();
    let item = resource(Purpose::Field);
    let id = keys.activate(item.scope, None)?;
    policy.grant.set(Some((subject, Usage::Encrypt, id)));
    let value = keys.encrypt(subject, &item, &[])?;
    policy.grant.set(Some((subject, Usage::Decrypt, id)));
    let other = Uuid::new_v4();
    for changed in [
        Resource {
            owner: other,
            ..item
        },
        Resource {
            object: other,
            ..item
        },
        Resource {
            field: other,
            ..item
        },
        Resource {
            version: NonZeroU64::new(2).unwrap(),
            ..item
        },
        Resource {
            scope: Scope {
                domain: other,
                ..item.scope
            },
            ..item
        },
        Resource {
            scope: Scope {
                environment: other,
                ..item.scope
            },
            ..item
        },
    ] {
        assert!(keys.decrypt(subject, &changed, &value).is_err());
    }
    let mut fresh = EphemeralKeys::new(&policy)?;
    fresh.activate(item.scope, None)?;
    assert!(fresh.decrypt(subject, &item, &value).is_err());
    Ok(())
}

#[test]
fn signing_rotation_keeps_only_authorized_verification() -> Result<()> {
    let policy = Policy::default();
    let mut keys = EphemeralKeys::new(&policy)?;
    let subject = Uuid::new_v4();
    let item = resource(Purpose::Signing);
    let id = keys.activate(item.scope, None)?;
    policy.grant.set(Some((subject, Usage::Encrypt, id)));
    assert!(keys.encrypt(subject, &item, &[]).is_err());
    policy.grant.set(Some((subject, Usage::Sign, id)));
    let sig = keys.sign(subject, &item, &[])?;
    assert!(keys.verify(subject, &item, &[], &sig).is_err());
    keys.activate(item.scope, Some(id))?;
    assert!(keys.sign(subject, &item, &[]).is_err());
    policy.grant.set(Some((subject, Usage::Verify, id)));
    keys.verify(subject, &item, &[], &sig)?;
    keys.revoke(item.scope, id)?;
    assert!(keys.verify(subject, &item, &[], &sig).is_err());
    Ok(())
}
