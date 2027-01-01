use super::*;
use std::{cell::RefCell, sync::Barrier, thread};

thread_local! {
    static DROPPED:RefCell<Vec<(Target,u64)>>=const {RefCell::new(Vec::new())};
}

// 直接观察最后一份 Entry 析构所在的线程。
impl Drop for Entry {
    fn drop(&mut self) {
        DROPPED.with_borrow_mut(|items| items.push((self.message.target, self.sequence)));
    }
}

fn buffer(data: &[u8]) -> Buffer {
    Buffer::copy(data).unwrap()
}

const TARGET: Target = Target {
    window: 1,
    generation: 4,
};
const CONFIG: Config = Config {
    version: VERSION,
    size: size_of::<Config>() as u32,
    target: TARGET,
    slots: 2,
    bytes: 4,
};
const ITEM: Message = Message {
    target: TARGET,
    source: 1,
    mount: 1,
    motion: 0,
    micros: 1 << 53,
};

#[test]
fn version_size_and_exact_micros() {
    assert_eq!(size_of::<Config>(), 32);
    assert!(matches!(
        Window::new(Config {
            version: VERSION + 1,
            ..CONFIG
        }),
        Err(Error::Version)
    ));
    assert!(matches!(
        Window::new(Config {
            size: CONFIG.size - 1,
            ..CONFIG
        }),
        Err(Error::Size)
    ));
    let window = Window::new(CONFIG).unwrap();
    let mut r = window.receiver().unwrap();
    assert!(matches!(window.receiver(), Err(Error::Busy)));
    for offset in 0..2 {
        window
            .post(
                Message {
                    micros: ITEM.micros + offset,
                    ..ITEM
                },
                buffer(&[0, 255]),
            )
            .unwrap();
    }
    let raw = buffer(&[2]);
    let ptr = raw.as_bytes().as_ptr();
    let (error, original) = window.post(ITEM, raw).unwrap_err();
    assert_eq!(error, Error::Limit);
    assert_eq!(original.as_bytes().as_ptr(), ptr);
    thread::scope(|s| {
        s.spawn(move || {
            for offset in 0..2 {
                let use_once = r.try_next().unwrap().unwrap();
                let (message, bytes) = use_once.read().unwrap();
                assert_eq!(message.micros, ITEM.micros + offset);
                assert_eq!(bytes, [0, 255]);
                assert!(use_once.finish());
            }
            assert!(r.try_next().unwrap().is_none());
            DROPPED.with_borrow(|items| assert!(items.is_empty()));
        });
    });
    let (done, pending) = window.reclaim().unwrap();
    assert_eq!(pending, 0);
    assert_eq!(
        done.iter().map(|r| (r.sequence, r.end)).collect::<Vec<_>>(),
        [(1, End::Used), (2, End::Used)]
    );
    DROPPED.with_borrow(|items| assert_eq!(items.as_slice(), [(TARGET, 1), (TARGET, 2)]));
    assert_eq!(window.reclaim(), Ok((vec![], 0)));
}

#[test]
fn only_adjacent_motion_can_replace_an_unborrowed_item() {
    let window = Window::new(CONFIG).unwrap();
    let mut receiver = window.receiver().unwrap();
    let motion = Message { motion: 1, ..ITEM };
    let a = window.post(motion, buffer(&[1; 4])).unwrap();
    assert_eq!(
        window.post(motion, buffer(&[0; 5])).unwrap_err().0,
        Error::Limit
    );
    let b = window.post(motion, buffer(&[2])).unwrap();
    assert_eq!(
        b.replaced,
        Some(Returned {
            target: TARGET,
            sequence: a.ticket.sequence(),
            end: End::Replaced
        })
    );
    assert_eq!(window.cancel(&a.ticket), Err(Error::Stale));
    window.post(ITEM, buffer(&[3])).unwrap();
    assert_eq!(
        window.post(motion, buffer(&[4])).unwrap_err().0,
        Error::Limit
    );
    let first = receiver.try_next().unwrap().unwrap();
    assert_eq!(first.read().unwrap().1, [2]);
    drop(first);
    assert_eq!(window.reclaim().unwrap().0[0].end, End::Discarded);
    let next = receiver.try_next().unwrap().unwrap();
    assert_eq!(next.read().unwrap().1, [3]);
    assert!(next.finish());
    window.post(motion, buffer(&[4])).unwrap();
    let old = receiver.try_next().unwrap().unwrap();
    assert_eq!(
        window.post(motion, buffer(&[5])).unwrap_err().0,
        Error::Limit
    );
    assert!(old.finish());
    assert_eq!(window.reclaim().unwrap().0.len(), 2);
}

#[test]
fn cancellation_and_close_wait_for_the_individual_borrow() {
    let w = Window::new(CONFIG).unwrap();
    let mut receiver = w.receiver().unwrap();
    let a = w.post(ITEM, buffer(&[1])).unwrap();
    w.post(ITEM, buffer(&[2])).unwrap();
    let barrier = &Barrier::new(2);
    thread::scope(|s| {
        s.spawn(move || {
            let active = receiver.try_next().unwrap().unwrap();
            let (_, borrowed) = active.read().unwrap();
            barrier.wait();
            barrier.wait();
            assert_eq!(borrowed, [1]);
            assert!(active.read().is_none());
            assert!(!active.finish());
            assert!(matches!(receiver.try_next(), Err(Error::Closed)));
            DROPPED.with_borrow(|items| assert!(items.is_empty()));
        });
        barrier.wait();
        w.cancel(&a.ticket).unwrap();
        assert_eq!(w.cancel(&a.ticket), Err(Error::Stale));
        w.close();
        assert_eq!(w.post(ITEM, buffer(&[])).unwrap_err().0, Error::Closed);
        assert_eq!(
            w.reclaim(),
            Ok((
                vec![Returned {
                    target: TARGET,
                    sequence: 2,
                    end: End::Closed
                }],
                1
            ))
        );
        barrier.wait();
    });
    assert_eq!(
        w.reclaim(),
        Ok((
            vec![Returned {
                target: TARGET,
                sequence: 1,
                end: End::Cancelled
            }],
            0
        ))
    );
    DROPPED.with_borrow(|items| assert_eq!(items.as_slice(), [(TARGET, 2), (TARGET, 1)]));
}

#[test]
fn same_serial_in_another_window_never_settles_this_loan() {
    let other = Target {
        window: 2,
        ..TARGET
    };
    let a = Window::new(CONFIG).unwrap();
    let b = Window::new(Config {
        target: other,
        ..CONFIG
    })
    .unwrap();
    let mut ar = a.receiver().unwrap();
    let mut br = b.receiver().unwrap();
    let first = a.post(ITEM, buffer(&[1])).unwrap();
    let second = b
        .post(
            Message {
                target: other,
                ..ITEM
            },
            buffer(&[2]),
        )
        .unwrap();
    assert_eq!(first.ticket.sequence(), second.ticket.sequence());
    assert_eq!(b.cancel(&first.ticket), Err(Error::Stale));
    assert_eq!(b.post(ITEM, buffer(&[1])).unwrap_err().0, Error::Stale);
    assert_eq!(
        a.post(
            Message {
                target: Target {
                    generation: 3,
                    ..TARGET
                },
                ..ITEM
            },
            buffer(&[1])
        )
        .unwrap_err()
        .0,
        Error::Stale
    );
    let item = ar.try_next().unwrap().unwrap();
    a.close();
    assert!(!item.finish());
    assert_eq!(a.reclaim().unwrap().0[0].end, End::Closed);
    assert!(br.try_next().unwrap().unwrap().finish());
    assert_eq!(b.reclaim().unwrap().0[0].end, End::Used);
}

#[test]
fn cancelled_barrier_does_not_turn_separate_movements_into_neighbors() {
    let w = Window::new(CONFIG).unwrap();
    let mut r = w.receiver().unwrap();
    let motion = Message { motion: 1, ..ITEM };
    w.post(motion, buffer(&[1])).unwrap();
    let barrier = w.post(ITEM, buffer(&[2])).unwrap();
    w.cancel(&barrier.ticket).unwrap();
    let (returned, left) = w.reclaim().unwrap();
    assert_eq!(
        (returned[0].sequence, returned[0].end, left),
        (2, End::Cancelled, 1)
    );
    let b = w.post(motion, buffer(&[3])).unwrap();
    assert!(b.replaced.is_none());
    for field in [
        Message { mount: 2, ..motion },
        Message {
            source: 2,
            ..motion
        },
        Message {
            motion: 2,
            ..motion
        },
    ] {
        assert_eq!(w.post(field, buffer(&[4])).unwrap_err().0, Error::Limit);
    }
    for sequence in [1, 3] {
        let entry = r.try_next().unwrap().unwrap();
        assert_eq!(entry.sequence(), sequence);
        assert!(entry.finish());
    }
    assert_eq!(w.reclaim().unwrap().1, 0);
}
