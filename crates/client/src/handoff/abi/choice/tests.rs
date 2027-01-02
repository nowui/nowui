use super::*;
use crate::handoff::{Buffer, Config, VERSION};

#[test]
fn proposal_keeps_order_and_requires_the_original_selected_items() {
    let target = Target {
        window: 1,
        generation: 1,
    };
    let window = Window::new(Config {
        version: VERSION,
        size: size_of::<Config>() as u32,
        target,
        slots: 1,
        bytes: 1,
    })
    .unwrap();
    // 只核准入后的同步段，帧内均为整数和字节。
    let frame = Frame {
        target,
        mount: 1,
        state: 3,
        input: 5,
        event: 8,
        multiple: 1,
        count: 3,
        ..unsafe { std::mem::zeroed() }
    };
    let marks = [11, 42, 10].map(|reference| Mark {
        reference,
        rank: 0,
        changes: 0,
    });
    let mut group = Group {
        thread: current().id(),
        owner: window.owner.clone(),
        frame,
        tree: diff::Window::new(target.window),
        phase: Phase::Closed,
        positions: marks
            .iter()
            .enumerate()
            .map(|(i, m)| (m.reference, i))
            .collect(),
        marks: marks.to_vec(),
    };
    assert!(group.fill(&[11, 11]).is_err());
    assert!(group.fill(&[8]).is_err());
    let Ok(first) = group.fill(&[10, 11, 42]) else {
        panic!()
    };
    assert!(group.stage(first).is_ok());
    assert!(matches!(group.phase.after(), Err(Status::Busy)));
    assert!(group.phase.finish(&window, &group.tree, 1).is_ok());

    let message = Message {
        target,
        source: 11,
        mount: 1,
        motion: 0,
        micros: 1,
    };
    let mut receiver = window.receiver().unwrap();
    let sent = window.post(message, Buffer::copy(&[0]).unwrap()).unwrap();
    let item = receiver.try_next().unwrap().unwrap();
    let sequence = item.sequence();
    assert_eq!(sequence, sent.ticket.sequence());
    assert!(item.finish());
    assert_eq!(window.reclaim().unwrap().0.len(), 1);
    let Ok(after) = group.phase.after() else {
        panic!()
    };
    let Ok(next) = group.change(&window, after, message, sequence, 0) else {
        panic!()
    };
    assert!(group.stage(next).is_ok());
    let m = &group.marks;
    assert_eq!([m[0].rank, m[1].rank, m[2].rank], [0, 2, 1]);
    assert!(group.matches(m, &[0, 1, 1]));
    assert!(!group.matches(m, &[0, 1, 0]));
    let mut swapped = m.clone();
    swapped[1].rank = 1;
    swapped[2].rank = 2;
    assert!(!group.matches(&swapped, &[0, 1, 1]));
    assert!(group.phase.finish(&window, &group.tree, 1).is_ok());
    let Ok(after) = group.phase.after() else {
        panic!()
    };
    assert!(matches!(
        group.change(&window, after, message, sequence, 1),
        Err(Status::Stale)
    ));
}
