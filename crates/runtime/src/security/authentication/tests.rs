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
        password: id(),
        send_code: id(),
        sms: id(),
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
            account_field: id(),
            phone_field: id(),
        }],
        roots,
        revision: id(),
        origin: id(),
        anonymous: vec![roots.password, roots.send_code],
        expires_at: SystemTime::now() + Duration::from_secs(60),
    }
}

fn proof(policy: &Approval) -> VerifiedRequest {
    VerifiedRequest {
        scope: policy.scope,
        operation: policy.roots.password,
        build_id: policy.build_id,
        revision: policy.revision,
        origin: policy.origin,
        protection: Protection::NoAmbientCredentials,
        expires_at: policy.expires_at,
    }
}

#[test]
fn each_attempt_requires_current_origin_and_protection() {
    let p = policy();
    let host = Host(RefCell::new(p.clone()));
    let auth = BoundAuthentication {
        authority: &host,
        approval: p.clone(),
    };
    let operation = p.roots.password;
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
    sms.operation = p.roots.sms;
    assert!(auth.admit(p.roots.sms, Some(sms)).is_err());
}

#[test]
fn changed_approval_never_reuses_a_previous_decision() {
    let p = policy();
    let host = Host(RefCell::new(p.clone()));
    let auth = BoundAuthentication {
        authority: &host,
        approval: p.clone(),
    };
    let attempt = || auth.admit(p.roots.password, Some(proof(&p)));
    assert!(attempt().is_ok());
    for change in [
        |a: &mut Approval| a.sources.clear(),
        |a: &mut Approval| a.sources.push(a.sources[0]),
        |a: &mut Approval| a.sources[0].id = Uuid::new_v4(),
        |a: &mut Approval| a.sources[0].phone_field = Uuid::new_v4(),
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
