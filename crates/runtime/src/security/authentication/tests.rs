use super::*;
use std::{
    cell::RefCell,
    time::{Duration, UNIX_EPOCH},
};

struct Host(RefCell<Approval>);
impl Authority for &Host {
    type Request = Option<VerifiedRequest>;
    fn current(&self, application: Uuid) -> Result<Approval> {
        let policy = self.0.borrow();
        if application != policy.scope.application {
            return Err(Error::Rejected);
        }
        Ok(policy.clone())
    }
    fn verify(&self, request: Self::Request) -> Result<VerifiedRequest> {
        request.ok_or(Error::Rejected)
    }
}

fn policy() -> Approval {
    let id = Uuid::new_v4;
    let roots = Roots {
        password: Some(id()),
        send_code: Some(id()),
        sms: Some(id()),
    };
    Approval {
        scope: Scope {
            environment: id(),
            application: id(),
            domain: id(),
        },
        project: id(),
        build_id: [b'a'; 64],
        sources: vec![IamSource {
            id: id(),
            module: id(),
            model: id(),
            account_field: Some(id()),
            phone_field: Some(id()),
        }],
        roots,
        revision: id(),
        origin: id(),
        anonymous: vec![roots.password.unwrap(), roots.send_code.unwrap()],
        expires_at: SystemTime::now() + Duration::from_secs(60),
    }
}

fn proof(policy: &Approval) -> VerifiedRequest {
    proof_for(policy, policy.roots.password.unwrap())
}

fn proof_for(policy: &Approval, operation: Uuid) -> VerifiedRequest {
    VerifiedRequest {
        scope: policy.scope,
        operation,
        build_id: policy.build_id,
        revision: policy.revision,
        origin: policy.origin,
        protection: Protection::NoAmbientCredentials,
        expires_at: policy.expires_at,
    }
}

#[test]
fn approval_selects_whole_methods_without_unused_identities() {
    let all = policy();
    for mask in 0..32 {
        let mut p = all.clone();
        p.anonymous.clear();
        let source = &mut p.sources[0];
        for (bit, slot) in [
            &mut p.roots.password,
            &mut source.account_field,
            &mut p.roots.send_code,
            &mut p.roots.sms,
            &mut source.phone_field,
        ]
        .into_iter()
        .enumerate()
        {
            if mask & (1 << bit) == 0 {
                *slot = None;
            }
        }
        assert_eq!(
            selected_source(&p).is_ok(),
            matches!(mask, 0b00011 | 0b11100 | 0b11111)
        );
    }
    for change in [
        |p: &mut Approval| p.roots.sms = p.roots.password,
        |p: &mut Approval| p.roots.send_code = p.sources[0].phone_field,
        |p: &mut Approval| p.sources[0].account_field = p.sources[0].phone_field,
        |p: &mut Approval| p.sources[0].phone_field = Some(Uuid::nil()),
        |p: &mut Approval| p.roots.password = Some(Uuid::nil()),
        |p: &mut Approval| p.anonymous.push(p.anonymous[0]),
    ] {
        let mut p = all.clone();
        change(&mut p);
        assert!(selected_source(&p).is_err());
    }
}

#[test]
fn selected_root_still_requires_its_own_purpose_and_anonymous_approval() {
    let mut p = policy();
    let password = p.roots.password.take().unwrap();
    p.sources[0].account_field = None;
    assert!(selected_source(&p).is_err());
    let send = p.roots.send_code.unwrap();
    let login = p.roots.sms.unwrap();
    p.anonymous = vec![send];
    assert!(selected_source(&p).is_ok());
    let host = Host(RefCell::new(p.clone()));
    let auth = BoundAuthentication {
        authority: &host,
        approval: p.clone(),
    };
    let request = |operation| proof_for(&p, operation);
    assert!(matches!(
        auth.admit(send, Some(request(send))),
        Ok(Intent::SendLoginCode)
    ));
    assert!(auth.admit(password, Some(request(password))).is_err());
    assert!(auth.admit(login, Some(request(login))).is_err());
    assert!(auth.admit(login, Some(request(send))).is_err());
    assert!(
        auth.validate_source(Intent::LoginWithSms, &request(login))
            .is_ok()
    );
    assert!(
        auth.validate_source(Intent::LoginWithPassword, &request(password))
            .is_err()
    );
    assert!(
        auth.validate_source(Intent::LoginWithSms, &request(send))
            .is_err()
    );
}

#[test]
fn each_attempt_requires_current_origin_and_protection() {
    let p = policy();
    let host = Host(RefCell::new(p.clone()));
    let auth = BoundAuthentication {
        authority: &host,
        approval: p.clone(),
    };
    let operation = p.roots.password.unwrap();
    let check = |request| auth.admit(operation, Some(request));
    assert!(matches!(check(proof(&p)), Ok(Intent::LoginWithPassword)));
    assert!(auth.admit(operation, None).is_err());
    for change in [
        |r: &mut VerifiedRequest| r.scope.environment = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.scope.application = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.scope.domain = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.operation = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.origin = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.revision = Uuid::new_v4(),
        |r: &mut VerifiedRequest| r.build_id[0] = b'b',
        |r: &mut VerifiedRequest| r.expires_at = UNIX_EPOCH,
        |r: &mut VerifiedRequest| {
            r.protection = Protection::Automatic {
                csrf_verified: false,
            }
        },
    ] {
        let mut request = proof(&p);
        change(&mut request);
        assert!(matches!(check(request), Err(Error::Rejected)));
    }
    let mut request = proof(&p);
    request.protection = Protection::Automatic {
        csrf_verified: true,
    };
    assert!(check(request).is_ok());
    let mut sms = proof(&p);
    sms.operation = p.roots.sms.unwrap();
    assert!(auth.admit(p.roots.sms.unwrap(), Some(sms)).is_err());
}

#[test]
fn changed_approval_never_reuses_a_previous_decision() {
    let p = policy();
    let host = Host(RefCell::new(p.clone()));
    let auth = BoundAuthentication {
        authority: &host,
        approval: p.clone(),
    };
    let attempt = || auth.admit(p.roots.password.unwrap(), Some(proof(&p)));
    assert!(attempt().is_ok());
    for change in [
        |a: &mut Approval| a.sources.clear(),
        |a: &mut Approval| a.sources.push(a.sources[0]),
        |a: &mut Approval| a.sources[0].id = Uuid::new_v4(),
        |a: &mut Approval| a.sources[0].phone_field = Some(Uuid::new_v4()),
        |a: &mut Approval| a.anonymous.clear(),
        |a: &mut Approval| a.revision = Uuid::new_v4(),
        |a: &mut Approval| a.expires_at = UNIX_EPOCH,
    ] {
        let mut changed = p.clone();
        change(&mut changed);
        host.0.replace(changed);
        assert!(matches!(attempt(), Err(Error::Rejected)));
    }
}

mod session;
