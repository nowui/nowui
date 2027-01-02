use super::*;
use crate::{
    api::authorization::{Context, Root},
    security::authentication::Scope,
};

pub(super) fn item(id: u128) -> Appointment {
    Appointment {
        id: Uuid::from_u128(id),
        person: Uuid::from_u128(1000),
        unit: Uuid::from_u128(1001),
        post: Uuid::from_u128(1002),
    }
}

pub(super) fn approval() -> Approval {
    let id = Uuid::from_u128;
    Approval {
        installation: Installation {
            graph: id(1),
            epoch: id(2),
            digest: "a".repeat(64),
        },
        action: Action::Appoint,
        current: Verified {
            context: Context {
                root: Root {
                    scope: Scope {
                        environment: id(3),
                        application: id(4),
                        domain: id(5),
                    },
                    build_id: [b'b'; 64],
                    operation: id(6),
                },
                principal: Principal::Login {
                    subject: id(7),
                    session_generation: id(8),
                    appointment: Some(id(9)),
                },
                revision: id(10),
            },
            expires_at: SystemTime::now() + std::time::Duration::from_secs(60),
        },
        items: vec![(item(11), id(13)), (item(12), id(14))],
    }
}

#[test]
fn validates_distinct_permanent_ids_before_borrowing() {
    let mut items: Vec<_> = (1..=MAX_ITEMS as u128).map(item).collect();
    check_items(&items).unwrap();
    items.push(item(101));
    assert_eq!(check_items(&items), Err(Error::Limit));
    assert_eq!(check_items(&[item(1), item(1)]), Err(Error::Input));
    assert_eq!(
        check_items(&[Appointment {
            person: Uuid::nil(),
            ..item(1)
        }]),
        Err(Error::Input)
    );
}

#[test]
fn approval_binds_installation_action_order_and_each_affiliation() {
    let a = approval();
    let items = [item(11), item(12)];
    a.check(&a.installation, Request::Appoint(&items), None)
        .unwrap();
    assert_eq!(
        a.check(&a.installation, Request::Inspect(&items), None),
        Err(Error::Forbidden)
    );
    let mut reader = approval();
    reader.action = Action::Inspect;
    reader
        .check(&a.installation, Request::Inspect(&items), None)
        .unwrap();
    assert_eq!(
        reader.check(&a.installation, Request::Appoint(&items), None),
        Err(Error::Forbidden)
    );
    let mut other = a.installation.clone();
    other.epoch = Uuid::new_v4();
    assert_eq!(
        a.check(&other, Request::Appoint(&items), None),
        Err(Error::Forbidden)
    );
    assert_eq!(
        a.check(
            &a.installation,
            Request::Appoint(&[items[1], items[0]]),
            None
        ),
        Err(Error::Forbidden)
    );
    let changed = Uuid::new_v4();
    for replaced in [
        Appointment {
            person: changed,
            ..items[1]
        },
        Appointment {
            unit: changed,
            ..items[1]
        },
        Appointment {
            post: changed,
            ..items[1]
        },
        item(15),
    ] {
        assert_eq!(
            a.check(
                &a.installation,
                Request::Appoint(&[items[0], replaced]),
                None
            ),
            Err(Error::Forbidden)
        );
    }
}

#[test]
fn a_late_denial_withholds_the_trace_but_keeps_the_confirmation() {
    let old = approval();
    let check = |a: &Approval| {
        a.check(
            &old.installation,
            Request::Appoint(&[item(11), item(12)]),
            Some(&old),
        )
    };
    let trace = Uuid::new_v4();
    assert!(
        matches!(AppointmentOutcome::confirmed(trace,check(&approval())),AppointmentOutcome::Delivered(id) if id==trace)
    );
    let mut next = approval();
    next.items[1].1 = Uuid::new_v4();
    assert_eq!(check(&next), Err(Error::Forbidden));
    assert!(matches!(
        AppointmentOutcome::confirmed(trace, check(&next)),
        AppointmentOutcome::CommittedUndelivered
    ));
    next = approval();
    next.current.context.revision = Uuid::new_v4();
    assert_eq!(check(&next), Err(Error::Forbidden));
    next = approval();
    next.current.context.principal = Principal::Anonymous;
    assert_eq!(check(&next), Err(Error::Forbidden));
    next = approval();
    if let Principal::Login { appointment, .. } = &mut next.current.context.principal {
        *appointment = Some(Uuid::new_v4());
    }
    assert_eq!(check(&next), Err(Error::Forbidden));
    next = approval();
    next.current.expires_at = SystemTime::UNIX_EPOCH;
    assert_eq!(check(&next), Err(Error::Forbidden));
}

#[test]
fn end_needs_its_own_ordered_versions_and_cannot_deliver_by_the_ended_post() {
    let changes = [
        Ending {
            appointment: item(11).id,
            expected_version: 3,
        },
        Ending {
            appointment: item(12).id,
            expected_version: 1,
        },
    ];
    let request = Request::End(&changes);
    request.bytes().unwrap();
    let mut a = approval();
    assert_eq!(
        a.check(&a.installation, request, None),
        Err(Error::Forbidden)
    );
    a.action = Action::End(changes.to_vec());
    a.check(&a.installation, request, None).unwrap();
    a.check_delivery().unwrap();
    let wrong = Ending {
        expected_version: 2,
        ..changes[0]
    };
    assert_eq!(
        Request::End(&[wrong, changes[0]]).bytes(),
        Err(Error::Input)
    );
    for batch in [[wrong, changes[1]], [changes[1], changes[0]]] {
        assert_eq!(
            a.check(&a.installation, Request::End(&batch), None),
            Err(Error::Forbidden)
        );
    }
    if let Principal::Login { appointment, .. } = &mut a.current.context.principal {
        *appointment = Some(item(12).id);
    }
    a.check(&a.installation, request, None).unwrap();
    assert!(matches!(
        AppointmentOutcome::confirmed(Uuid::new_v4(), a.check_delivery()),
        AppointmentOutcome::CommittedUndelivered
    ));
}
