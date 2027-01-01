use super::*;
use std::cell::Cell;
fn site() -> Origin {
    Origin {
        instance: 1,
        display: 1,
        owner: 1,
        mount: 1,
        revision: 1,
        action: 1,
        slot: None,
    }
}
fn allow(_: Origin, _: Check) -> bool {
    true
}
fn skip(_: &mut Segment<'_>, _: &Ticket, _: Vec<u8>) {
    panic!("unexpected resume")
}
fn ready(s: &mut Segment<'_>, o: Origin) -> Ticket {
    let t = s.begin(o).unwrap();
    s.settle(&t, vec![1]).unwrap();
    t
}
#[test]
fn direct_hits_follow_registration_and_external_completions_follow_arrival() {
    let mut w = Window::new(4, 8).unwrap();
    let (first, second) = w.turn(&allow, |s| {
        let first = s.begin(site()).unwrap();
        let second = s.begin(site()).unwrap();
        s.settle(&second, vec![]).unwrap();
        s.settle(&first, vec![]).unwrap();
        (first, second)
    });
    for t in [first, second] {
        assert_eq!(
            w.next(&allow, |_, actual, _| assert_eq!(actual.id(), t.id())),
            Outcome::Finished(t.id())
        );
    }
    let (a, b) = w.turn(&allow, |s| {
        (s.begin(site()).unwrap(), s.begin(site()).unwrap())
    });
    let producer = std::thread::spawn(move || (b, std::thread::current().id()))
        .join()
        .unwrap();
    w.turn(&allow, |s| {
        s.settle(&producer.0, vec![]).unwrap();
        s.settle(&a, vec![]).unwrap();
    });
    for id in [producer.0.id(), a.id()] {
        assert_eq!(
            w.next(&allow, |_, t, _| {
                assert_ne!(std::thread::current().id(), producer.1);
                assert_eq!(t.id(), id)
            }),
            Outcome::Finished(id)
        );
    }
}
#[test]
fn repeated_wait_never_resumes_inside_the_current_segment() {
    let mut w = Window::new(2, 8).unwrap();
    let first = w.turn(&allow, |s| ready(s, site()));
    let mut order = vec!["returned"];
    let published = Cell::new(false);
    assert_eq!(
        w.next(&allow, |s, t, _| {
            order.push("first");
            let next = s.wait(t).unwrap();
            assert_eq!(next.sequence(), 2);
            assert!(s.settle(t, vec![]).is_err());
            assert!(s.publish(t, || panic!()).is_err());
            s.settle(&next, vec![2]).unwrap();
            assert_eq!(s.settle(&next, vec![3]), Err((Error::Stale, vec![3])));
            assert!(!published.get());
            order.push("returned");
        }),
        Outcome::Waiting(first.id())
    );
    assert_eq!(
        w.next(&allow, |s, t, b| {
            assert_eq!(b, [2]);
            order.push("second");
            s.publish(t, || published.set(true)).unwrap()
        }),
        Outcome::Finished(first.id())
    );
    assert!(published.get());
    assert_eq!(order, ["returned", "first", "returned", "second"]);
    assert_eq!(w.next(&allow, skip), Outcome::Idle);
}
#[test]
fn replacing_a_slot_during_invoke_or_resume_revokes_publication() {
    let mut w = Window::new(3, 8).unwrap();
    let o = Origin {
        slot: Some(1),
        ..site()
    };
    let (a, b) = w.turn(&allow, |s| {
        let old = s.begin(o).unwrap();
        let newer = ready(s, o);
        assert_eq!(s.settle(&old, vec![1]), Err((Error::Stale, vec![1])));
        (old, newer)
    });
    assert_eq!(w.next(&allow, skip), Outcome::Cancelled(a.id()));
    let mut last = 0;
    assert_eq!(
        w.next(&allow, |s, t, _| {
            last = ready(s, o).id();
            assert_eq!(s.publish(t, || panic!()), Err(Error::Stale));
        }),
        Outcome::Cancelled(b.id())
    );
    assert_eq!(w.next(&allow, |_, _, _| {}), Outcome::Finished(last));
    assert_eq!(w.outstanding(), 0);
}
#[test]
fn cancelled_call_still_occupies_capacity_until_late_return() {
    let mut a = Window::new(1, 8).unwrap();
    let mut b = Window::new(1, 8).unwrap();
    let old = a.turn(&allow, |s| s.begin(site()).unwrap());
    let peer = b.turn(&allow, |s| {
        let peer = s.begin(site()).unwrap();
        assert_eq!(s.settle(&old, vec![1]), Err((Error::Stale, vec![1])));
        peer
    });
    a.invalidate(|o| o.display == 1);
    assert_eq!(a.next(&allow, skip), Outcome::Cancelled(old.id()));
    assert_eq!(a.outstanding(), 1);
    a.turn(&allow, |s| {
        assert!(matches!(s.begin(site()), Err(Error::Limit)));
        assert!(s.settle(&old, vec![1]).is_err());
    });
    let fresh = a.turn(&allow, |s| {
        ready(
            s,
            Origin {
                display: 2,
                ..site()
            },
        )
    });
    b.turn(&allow, |s| s.settle(&peer, vec![]).unwrap());
    assert_eq!(b.next(&allow, |_, _, _| {}), Outcome::Finished(peer.id()));
    assert_eq!(a.next(&allow, |_, _, _| {}), Outcome::Finished(fresh.id()));
}
#[test]
fn stale_authority_and_closed_windows_only_clean_up() {
    let mut w = Window::new(3, 8).unwrap();
    let old = w.turn(&allow, |s| ready(s, site()));
    assert_eq!(
        w.next(&|o, _| o.revision == 2, skip),
        Outcome::Cancelled(old.id())
    );
    let ticket = w.turn(&allow, |s| ready(s, site()));
    assert_eq!(
        w.next(&|_, at| at != Check::Publish, |s, t, _| {
            assert_eq!(s.publish(t, || panic!()), Err(Error::Stale));
        }),
        Outcome::Cancelled(ticket.id())
    );
    let (a, b) = w.turn(&allow, |s| {
        let a = ready(s, site());
        s.cancel(&a);
        s.cancel(&a);
        let b = s.begin(site()).unwrap();
        s.close();
        s.close();
        assert!(matches!(s.begin(site()), Err(Error::Closed)));
        (a, b)
    });
    for t in [&a, &b] {
        assert_eq!(w.next(&allow, skip), Outcome::Cancelled(t.id()))
    }
    assert_eq!(w.next(&allow, skip), Outcome::Idle);
    assert_eq!(w.outstanding(), 1);
    w.turn(&allow, |s| assert!(s.settle(&b, vec![]).is_err()));
    assert_eq!(w.outstanding(), 0)
}
#[test]
fn excess_buffer_and_overflow_do_not_create_continuations() {
    assert!(Window::new(256, 65536).is_err());
    let mut w = Window::new(1, 1).unwrap();
    let t = w.turn(&allow, |s| {
        let t = s.begin(site()).unwrap();
        assert_eq!(
            s.settle(&t, Vec::with_capacity(2)).unwrap_err().0,
            Error::Limit
        );
        t
    });
    assert_eq!(w.next(&allow, skip), Outcome::Cancelled(t.id()));
    w.serial = u64::MAX;
    assert!(matches!(
        w.turn(&allow, |s| s.begin(site())),
        Err(Error::Limit)
    ));
    assert_eq!(w.outstanding(), 0)
}
#[test]
fn display_change_does_not_wait_for_the_old_call_to_drain() {
    let mut window = Window::new(2, 4).unwrap();
    let o = Origin {
        slot: Some(1),
        ..site()
    };
    let old = window.turn(&allow, |s| s.begin(o).unwrap());
    window.invalidate(|a| a.display == o.display);
    let fresh = window.turn(&allow, |s| ready(s, Origin { display: 2, ..o }));
    assert_eq!(window.next(&allow, skip), Outcome::Cancelled(old.id()));
    assert_eq!(
        window.next(&allow, |_, _, _| {}),
        Outcome::Finished(fresh.id())
    );
    assert_eq!(window.outstanding(), 1);
    window.turn(&allow, |s| {
        assert_eq!(s.settle(&old, vec![1]), Err((Error::Stale, vec![1])))
    });
    assert_eq!(window.outstanding(), 0);
}
#[test]
fn source_mount_checks_and_new_wait_authority_are_separate() {
    let mut w = Window::new(1, 1).unwrap();
    let current = |o: Origin, at| match at {
        Check::Start => o.mount == 2,
        Check::Wait => false,
        _ => true,
    };
    let t = w.turn(&current, |s| {
        assert!(matches!(s.begin(site()), Err(Error::Stale)));
        ready(s, Origin { mount: 2, ..site() })
    });
    assert_eq!(
        w.next(&current, |s, t, _| {
            assert!(matches!(s.wait(t), Err(Error::Stale)));
            assert_eq!(s.publish(t, || panic!()), Err(Error::Stale));
        }),
        Outcome::Cancelled(t.id())
    );
}
