use super::*;
use crate::native::image::{Approval, Budget, Decode, Images, Pin, Slot, Usage};
use crate::native::update::{
    Authority, Check, Error, Fault, Phase, Refusal, Release, Scope, Signal, State,
};
use std::{cell::Cell, num::NonZeroU64};

fn id(n: u64) -> NonZeroU64 {
    NonZeroU64::new(n).unwrap()
}

struct Package {
    host: Host,
    raw: Vec<u8>,
    bytes: Vec<u8>,
    release: Release,
    generation: Cell<NonZeroU64>,
    permission: Cell<NonZeroU64>,
    change: Cell<fn(&mut Approval<'_>)>,
    denied: Cell<Option<Refusal>>,
    reads: Cell<usize>,
    fail: Cell<Option<Slot>>,
    revoke: Cell<Option<Slot>>,
}

impl Package {
    fn new(n: u64) -> Self {
        let host = setup();
        let bytes = encode_image(image()).unwrap();
        Self::from_page(n, host, bytes)
    }
    fn stack(n: u64) -> Self {
        Self::from_page(n, stack::stack_host(), encode(&stack::page()).unwrap())
    }
    fn icon(n: u64) -> Self {
        Self::from_page(
            n,
            icon::icon_host(),
            icon::encode_icon(icon::icon()).unwrap(),
        )
    }
    fn from_page(n: u64, host: Host, bytes: Vec<u8>) -> Self {
        let entry = if host.capabilities.icon {
            icon::entry(&bytes)
        } else if host.capabilities.stack {
            stack::entry(&bytes)
        } else {
            block(&bytes)
        };
        let mut m: Manifest = serde_json::from_slice(&manifest_for(&host, entry)).unwrap();
        m.pages[0].route = format!("/{n}");
        let raw = m.encode().unwrap();
        let release = Release {
            serial: id(n),
            manifest_sha256: Sha256::digest(&raw).into(),
        };
        Self {
            host,
            raw,
            bytes,
            release,
            generation: Cell::new(id(1)),
            permission: Cell::new(id(n)),
            change: Cell::new(|_| {}),
            denied: Cell::new(None),
            reads: Cell::new(0),
            fail: Cell::new(None),
            revoke: Cell::new(None),
        }
    }
    fn installation(&self) -> Installation<'_> {
        Installation {
            generation: self.generation.get(),
            manifest_sha256: self.release.manifest_sha256,
            build_id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            sdk_abi: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            theme: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            host: &self.host,
            images: Some(self),
        }
    }
    fn load(&self) -> Result<Admitted<'_>, Failure> {
        admit(&self.installation(), &self.raw, &[&self.bytes])
    }
}

impl Images for Package {
    fn current(&self) -> Result<Approval<'_>, Refusal> {
        if let Some(e) = self.denied.get() {
            return Err(e);
        }
        let i = self.installation();
        let mut a = Approval {
            target: self.host.target,
            build_id: i.build_id,
            manifest_sha256: i.manifest_sha256,
            installation: i.generation,
            pin: Pin {
                archive_sha256: [1; 32],
                approval: self.permission.get(),
            },
            usage: if self.host.capabilities.icon {
                Usage::MonochromeBoundary(icon::icon())
            } else if self.host.capabilities.stack {
                Usage::Image(stack::picture())
            } else {
                Usage::Image(image())
            },
            decode: Decode {
                pixel_width: 4,
                pixel_height: 5,
                row_bytes: 20,
                scratch_bytes: 80,
            },
            budget: Budget {
                original_bytes: 2,
                source_pixels: 12,
                decoded_bytes: 100,
                scratch_bytes: 80,
                peak_bytes: 180,
            },
        };
        (self.change.get())(&mut a);
        Ok(a)
    }
    fn archive_sha256(&self) -> Result<[u8; 32], Refusal> {
        Ok([1; 32])
    }
    fn original(&self, expected: &Approval<'_>, slot: Slot) -> Result<&[u8], Refusal> {
        assert_eq!(expected, &self.current()?);
        self.reads.set(self.reads.get() + 1);
        if self.revoke.get() == Some(slot) {
            self.denied.set(Some(Refusal::Unknown));
        }
        if self.fail.get() == Some(slot) {
            return Err(Refusal::Ineligible);
        }
        Ok(&[7])
    }
}

#[test]
fn full_permission_and_separate_budgets_precede_reads() {
    let p = Package::new(1);
    fn picture<'a, 'b>(a: &'b mut Approval<'a>) -> &'b mut Image<&'a str> {
        let Usage::Image(i) = &mut a.usage else {
            panic!()
        };
        i
    }
    let changes: &[fn(&mut Approval<'_>)] = &[
        |a| a.usage = Usage::MonochromeBoundary(icon::icon()),
        |a| a.target = Target::Android,
        |a| a.installation = id(2),
        |a| a.build_id = "",
        |a| a.manifest_sha256[0] ^= 1,
        |a| a.pin.archive_sha256[0] ^= 1,
        |a| picture(a).source.name = "b",
        |a| picture(a).fallback.as_mut().unwrap().directional = false,
        |a| picture(a).height.value += 1,
        |a| picture(a).access = ImageAccess::Decorative { reference: 8 },
        |a| a.budget.original_bytes -= 1,
        |a| a.budget.source_pixels -= 1,
        |a| a.budget.decoded_bytes -= 1,
        |a| a.budget.scratch_bytes -= 1,
        |a| a.budget.peak_bytes -= 1,
        |a| a.decode.row_bytes = u64::MAX,
        |a| a.decode.pixel_height = 0,
    ];
    for change in changes {
        p.change.set(*change);
        assert!(p.load().is_err());
    }
    assert_eq!(p.reads.get(), 0);
    p.change.set(|_| {});
    let plan = p.load().unwrap();
    assert_eq!(p.reads.get(), 2);
    assert!(matches!(
        plan.open(&p.installation(), 1),
        Ok(View::Image(_))
    ));
    p.permission.set(id(2));
    assert!(plan.open(&p.installation(), 1).is_err());
    assert_eq!(p.reads.get(), 4);
}

#[test]
fn stack_opens_with_its_own_decorative_image_and_rechecks_the_pin() {
    let p = Package::stack(1);
    p.change.set(|a| a.usage = Usage::Image(image()));
    assert!(p.load().is_err());
    assert_eq!(p.reads.get(), 0);
    p.change.set(|_| {});
    let plan = p.load().unwrap();
    let View::Stack {
        reference,
        image,
        text,
    } = plan.open(&p.installation(), 1).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        (reference, *image, text.reference, text.value),
        (3, stack::picture(), 10, "a")
    );
    assert_eq!(p.reads.get(), 4);
    p.permission.set(id(2));
    assert!(plan.open(&p.installation(), 1).is_err());
    assert_eq!(p.reads.get(), 4);
    check_lifecycle(
        [Package::stack(1), Package::stack(2), Package::stack(3)],
        Slot::Fallback,
    );
}

#[test]
fn icon_requires_its_own_mask_permission_and_one_exact_original() {
    let p = Package::icon(1);
    let changes: &[fn(&mut Approval<'_>)] = &[
        |a| {
            let mut ordinary = image();
            ordinary.source = icon::icon().source;
            a.usage = Usage::Image(ordinary);
        },
        |a| {
            let Usage::MonochromeBoundary(i) = &mut a.usage else {
                panic!()
            };
            i.source.directional = false;
        },
        |a| {
            let Usage::MonochromeBoundary(i) = &mut a.usage else {
                panic!()
            };
            i.access = ImageAccess::Decorative { reference: 5 };
        },
        |a| a.budget.source_pixels = 5,
        |a| a.budget.original_bytes = 0,
        |a| a.budget.peak_bytes -= 1,
        |a| a.pin.archive_sha256[0] ^= 1,
        |a| a.manifest_sha256[0] ^= 1,
    ];
    for change in changes {
        p.change.set(*change);
        assert!(p.load().is_err());
    }
    assert_eq!(p.reads.get(), 0);
    p.change.set(|a| {
        a.budget.original_bytes = 1;
        a.budget.source_pixels = 6;
    });
    let admitted = p.load().unwrap();
    let Ok(View::Icon(i)) = admitted.open(&p.installation(), 1) else {
        panic!()
    };
    assert_eq!(*i, icon::icon());
    assert_eq!(p.reads.get(), 2);
    p.permission.set(id(2));
    assert!(admitted.open(&p.installation(), 1).is_err());
    assert_eq!(p.reads.get(), 2);
    let fresh = p.load().unwrap();
    p.revoke.set(Some(Slot::Source));
    let failure = fresh.open(&p.installation(), 1).err().unwrap();
    assert_eq!(Refusal::from(failure), Refusal::Unknown);
    assert_eq!(p.reads.get(), 4);
}

#[test]
fn authority_lost_during_either_read_never_delivers() {
    for slot in [Slot::Source, Slot::Fallback] {
        let p = Package::new(1);
        let plan = p.load().unwrap();
        p.revoke.set(Some(slot));
        let e = plan.open(&p.installation(), 1).err().unwrap();
        assert_eq!(Refusal::from(e), Refusal::Unknown);
        assert_eq!(p.reads.get(), if slot == Slot::Source { 3 } else { 4 });
    }
}

struct Store {
    releases: [Package; 3],
    revoke_ready: Cell<bool>,
    revoke_recovery: Cell<bool>,
    retain_denial: Cell<Option<(Release, Refusal)>>,
}
impl Authority for Store {
    fn check(&self, _: &State, check: Check) -> Result<(), Refusal> {
        if let Check::Retain(r) = check
            && let Some((denied, why)) = self.retain_denial.get()
            && r == denied
        {
            return Err(why);
        }
        let revoke = match check {
            Check::Ready(l) if self.revoke_ready.get() => Some(l),
            Check::Destination(update::Switch::Recover(..), l) if self.revoke_recovery.get() => {
                Some(l)
            }
            _ => None,
        };
        if let Some(l) = revoke {
            self.releases[l.release.serial.get() as usize - 1]
                .denied
                .set(Some(Refusal::Unknown));
        }
        Ok(())
    }
    fn load(
        &self,
        _: Scope,
        release: Release,
        generation: NonZeroU64,
    ) -> Result<(Installation<'_>, Admitted<'_>), Refusal> {
        let p = &self.releases[release.serial.get() as usize - 1];
        p.generation.set(generation);
        Ok((p.installation(), p.load()?))
    }
}

fn healthy(mut s: State, a: &Store) -> State {
    let l = s.active().unwrap();
    for signal in [Signal::RootMounted, Signal::FirstFrame, Signal::AfterFrame] {
        s = s.health(l, signal, a).unwrap();
    }
    s
}

#[test]
fn stored_approval_survives_reopen_and_unknown_stops_recovery() {
    check_lifecycle(
        [Package::new(1), Package::new(2), Package::new(3)],
        Slot::Fallback,
    );
}

#[test]
fn icon_pin_and_original_are_rechecked_across_switches() {
    check_lifecycle(
        [Package::icon(1), Package::icon(2), Package::icon(3)],
        Slot::Source,
    );
}

fn check_lifecycle(releases: [Package; 3], missing: Slot) {
    let a = Store {
        releases,
        revoke_ready: Cell::new(false),
        revoke_recovery: Cell::new(false),
        retain_denial: Cell::new(None),
    };
    let [first, second, third] = &a.releases;
    let scope = Scope {
        namespace: [1; 32],
        target: first.host.target,
    };
    let base = healthy(State::bundled(scope, first.release, id(1), &a).unwrap(), &a);
    first.fail.set(Some(Slot::Source));
    assert!(base.restart(id(2), &a).is_err());
    assert!(base.current(base.active().unwrap(), &a).is_err());
    first.fail.set(None);
    let accepted = base.accept(second.release, &a).unwrap();
    second.permission.set(first.permission.get());
    assert!(accepted.stage(second.release, &a).is_err());
    second.permission.set(id(2));
    second.fail.set(Some(missing));
    assert!(accepted.stage(second.release, &a).is_err());
    second.fail.set(None);
    let stage = accepted.stage(second.release, &a).unwrap();
    let restored = State::restore(scope, stage.revision(), &stage.encode().unwrap()).unwrap();
    second.permission.set(id(42));
    assert!(restored.activate(id(3), &a).is_err());
    assert!(restored.stage(second.release, &a).is_err());
    second.permission.set(id(2));
    let active = healthy(restored.activate(id(4), &a).unwrap(), &a);
    active.current(active.active().unwrap(), &a).unwrap();
    let staged = active
        .accept(third.release, &a)
        .unwrap()
        .stage(third.release, &a)
        .unwrap();
    let original = staged.encode().unwrap();
    let activate = || staged.activate(id(5), &a);
    a.retain_denial
        .set(Some((second.release, Refusal::Unknown)));
    let before = first.reads.get();
    assert_eq!(activate(), Err(Error::Denied(Refusal::Unknown)));
    assert_eq!(first.reads.get(), before);
    assert_eq!(staged.encode().unwrap(), original);

    a.retain_denial
        .set(Some((second.release, Refusal::Ineligible)));
    assert_eq!(activate().unwrap().rollback(), Some(first.release));
    first.fail.set(Some(missing));
    assert_eq!(activate().unwrap().rollback(), None);
    first.fail.set(None);
    a.retain_denial.set(None);
    second.permission.set(id(42));
    assert_eq!(activate().unwrap().rollback(), Some(first.release));
    second.permission.set(id(2));
    let next = activate().unwrap();
    assert_eq!(next.rollback(), Some(second.release));
    let l = next.active().unwrap();
    let waiting = next
        .health(l, Signal::RootMounted, &a)
        .unwrap()
        .health(l, Signal::FirstFrame, &a)
        .unwrap();
    a.revoke_ready.set(true);
    assert_eq!(
        waiting.health(l, Signal::AfterFrame, &a),
        Err(Error::Denied(Refusal::Unknown))
    );
    let before = first.reads.get();
    a.revoke_recovery.set(true);
    assert_eq!(
        waiting.recover(l, Fault::Interrupted, id(6), &a),
        Err(Error::Denied(Refusal::Unknown))
    );
    assert_eq!(first.reads.get(), before);
    a.revoke_recovery.set(false);
    second.denied.set(Some(Refusal::Ineligible));
    let fallback = waiting.recover(l, Fault::Interrupted, id(7), &a).unwrap();
    assert_eq!(fallback.active().unwrap().release, first.release);
    assert_eq!(fallback.phase(), Phase::Waiting(Signal::RootMounted));
    assert_eq!(
        State::restore(scope, fallback.revision(), &fallback.encode().unwrap()).unwrap(),
        fallback
    );
}
