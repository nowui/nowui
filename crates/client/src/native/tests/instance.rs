use super::{host, state_block, state_page};
use crate::{
    diff, handoff, layout,
    native::{instance::*, *},
};
use sha2::{Digest, Sha256};
use std::{
    cell::{Cell, OnceCell},
    num::NonZeroU64,
};

#[derive(Clone, Copy, PartialEq)]
enum Reply {
    Ok,
    WrongFrame,
    RevokeDuringApply,
    Close,
    RevokeDuringMeasure,
}
struct Screen<'a> {
    installation: Installation<'a>,
    binding: Cell<Binding>,
    window: &'a OnceCell<Instance<'a>>,
    reply: Cell<Reply>,
    enabled: Cell<bool>,
    proposed: Cell<Option<(u64, u32, Option<u64>)>>,
}

impl Presenter for Screen<'_> {
    fn current(&self, b: Binding) -> Option<Installation<'_>> {
        (self.enabled.get() && self.binding.get() == b).then_some(Installation {
            ..self.installation
        })
    }
    fn measure(&self, s: Scene<'_>) -> Option<Measurement> {
        if self.reply.get() == Reply::RevokeDuringMeasure {
            self.enabled.set(false);
        }
        let leaf = |height| layout::Leaf {
            environment: s.stamp.binding.environment,
            intrinsic: [50., height],
            width: layout::Axis {
                min: 50.,
                max: Some(50.),
            },
            first: 1.,
            last: 1.,
        };
        Some(Measurement {
            size: [50., 80.],
            gap: 2.,
            text: leaf(if s.text.reference == 4 { 12. } else { 24. }),
            button: leaf(30.),
        })
    }
    fn apply(
        &self,
        s: Scene<'_>,
        frames: &[layout::Frame; 2],
        p: diff::Patch<'_>,
    ) -> Option<Stamp> {
        let revision = s.stamp.revision;
        assert_eq!(p.revision, revision);
        assert_eq!(p.nodes[0].reads.as_ref(), [3]);
        assert_eq!(p.nodes[1].action, Some(8));
        assert_eq!(frames[1].origin[1], frames[0].size[1] + 2.);
        if s.sequence.is_none() {
            assert_eq!(p.base, None);
            assert!(p.previous.is_empty() && p.updates.len() == 2);
        } else {
            assert_eq!(p.base, Some(revision - 1));
            let window = self.window.get().unwrap();
            assert_eq!(window.click(click(s.stamp, 99)), Err(Error::Busy));
            if p.previous[0].content == Some(4) {
                let c = &p.updates[0].changes;
                assert!(c.content && c.measure && c.paint && c.semantics);
                let b = &p.updates[1].changes;
                assert!(b.hit && b.geometry && !b.action);
            } else {
                assert!(p.updates.is_empty());
            }
        }
        self.proposed
            .set(Some((revision, s.text.reference, s.sequence)));
        match self.reply.get() {
            Reply::WrongFrame => {
                return Some(Stamp {
                    revision: revision - 1,
                    ..s.stamp
                });
            }
            Reply::RevokeDuringApply => self.enabled.set(false),
            Reply::Close => self.window.get().unwrap().close(),
            Reply::RevokeDuringMeasure => panic!("expired measurement"),
            Reply::Ok => {}
        }
        Some(s.stamp)
    }
}

fn click(stamp: Stamp, sequence: u64) -> Click {
    Click {
        stamp,
        sequence,
        button: 6,
        message: handoff::Message {
            target: stamp.binding.target,
            source: 8,
            mount: stamp.binding.mount,
            motion: 0,
            micros: 1,
        },
    }
}

#[test]
fn only_current_confirmed_frames_accept_one_click_and_failed_values_are_not_replayed() {
    let mut host = host();
    host.capabilities.state = true;
    let bytes = encode(&state_page("a", "c", "b")).unwrap();
    let id = "a".repeat(64);
    let raw = Manifest {
        version: VERSION,
        target: host.target,
        build_id: id.clone(),
        sdk_abi: id.clone(),
        theme: id.clone(),
        entry: 1,
        required: Capabilities {
            content: true,
            state: true,
            text: true,
            button: true,
            ..Default::default()
        },
        pages: vec![PageEntry::new("/", state_block(&bytes))],
    }
    .encode()
    .unwrap();
    let installation = Installation {
        generation: NonZeroU64::new(17).unwrap(),
        manifest_sha256: Sha256::digest(&raw).into(),
        build_id: &id,
        sdk_abi: &id,
        theme: &id,
        host: &host,
        images: None,
    };
    let b = Binding {
        target: handoff::Target {
            window: 1,
            generation: 7,
        },
        installation: installation.generation,
        page: 1,
        display: 2,
        mount: 3,
        environment: 4,
    };
    let plan = admit(&installation, &raw, &[&bytes]).unwrap();
    let owner = OnceCell::new();
    let screen = Screen {
        installation,
        binding: Cell::new(b),
        window: &owner,
        reply: Cell::new(Reply::Ok),
        enabled: Cell::new(true),
        proposed: Cell::new(None),
    };
    let window = owner.get_or_init(|| Instance::mount(&plan, b, &screen).unwrap());
    let first = click(
        Stamp {
            binding: b,
            revision: 1,
        },
        1,
    );
    for i in 0..10 {
        let mut bad = first;
        match i {
            0 => bad.message.target.window += 1,
            1 => bad.message.target.generation += 1,
            2 => bad.stamp.binding.installation = NonZeroU64::MIN,
            3 => bad.stamp.binding.display += 1,
            4 => bad.stamp.binding.page += 1,
            5 => bad.message.mount += 1,
            6 => bad.stamp.revision += 1,
            7 => bad.message.motion = 1,
            8 => bad.button += 1,
            _ => bad.message.source = 9,
        }
        assert_eq!(window.click(bad), Err(Error::Stale));
    }
    assert_eq!(screen.proposed.get(), Some((1, 4, None)));
    screen.reply.set(Reply::WrongFrame);
    let lost = Error::Diff(diff::Error::Resync);
    assert_eq!(window.click(first).unwrap_err(), lost);
    assert_eq!(window.click(first).unwrap_err(), lost);
    assert_eq!(window.rebuild(3, 4), Err(Error::Stale));
    let rebuild = |mount| {
        screen.enabled.set(true);
        screen.reply.set(Reply::Ok);
        screen.binding.set(Binding { mount, ..b });
        window.rebuild(mount, b.environment).unwrap()
    };
    let third = rebuild(4);
    assert_eq!(screen.proposed.get(), Some((3, 4, None)));
    assert_eq!(window.click(click(third, 1)), Err(Error::Stale));
    screen.reply.set(Reply::RevokeDuringApply);
    assert_eq!(window.click(click(third, 2)).unwrap_err(), lost);
    let fifth = rebuild(5);
    assert_eq!(screen.proposed.get(), Some((5, 4, None)));
    let queued = [click(fifth, 3), click(fifth, 4)];
    let sixth = window.click(queued[0]).unwrap();
    assert_eq!(window.click(queued[1]), Err(Error::Stale));
    assert_eq!(screen.proposed.get(), Some((6, 10, Some(3))));
    let seventh = window.click(click(sixth, 5)).unwrap();
    assert_eq!(window.click(click(seventh, 5)), Err(Error::Stale));
    screen.reply.set(Reply::RevokeDuringMeasure);
    assert_eq!(window.click(click(seventh, 6)), Err(Error::Stale));
    let ninth = rebuild(6);
    assert_eq!(screen.proposed.get(), Some((9, 10, None)));
    screen.reply.set(Reply::Close);
    assert_eq!(window.click(click(ninth, 7)).unwrap_err(), lost);
    assert_eq!(window.click(click(ninth, 8)), Err(Error::Closed));
    assert_eq!(window.rebuild(7, 4), Err(Error::Closed));
}
