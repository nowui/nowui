//! 只持有值，无回调和跨次借用。Presenter 与 C 使用同一个原序和差量。
use super::*;

pub(crate) struct Core {
    window: diff::Window,
    pub stamp: Stamp,
    sequence: u64,
    updated: bool,
    phase: Phase,
}
enum Phase {
    Lost,
    Measuring {
        previous: Option<frame::Geometry>,
        event: Option<u64>,
    },
    Proposed {
        geometry: frame::Geometry,
        pending: diff::Pending,
        updated: bool,
    },
    Confirmed(frame::Geometry),
}
impl Core {
    pub fn new(binding: Binding) -> Result<Self, Error> {
        if binding.target.window == 0
            || binding.target.generation == 0
            || binding.display == 0
            || binding.environment == 0
            || binding.mount == 0
        {
            return Err(Error::Stale);
        }
        Ok(Self {
            window: diff::Window::new(binding.target.window),
            stamp: Stamp {
                binding,
                revision: 0,
            },
            sequence: 0,
            updated: false,
            phase: Phase::Lost,
        })
    }
    pub fn busy(&self) -> bool {
        matches!(self.phase, Phase::Measuring { .. } | Phase::Proposed { .. })
    }
    pub fn proposed(&self) -> bool {
        matches!(self.phase, Phase::Proposed { .. })
    }
    pub fn discard(&mut self) {
        self.phase = Phase::Lost;
    }
    pub fn begin(
        &mut self,
        binding: Binding,
        state: &State<Label<'_>>,
        click: Option<Click>,
    ) -> Result<(), Error> {
        if self.busy() {
            return Err(Error::Busy);
        }
        let b = self.stamp.binding;
        let event = if let Some(c) = click {
            if !matches!(self.phase, Phase::Confirmed(_)) {
                return Err(Error::Diff(diff::Error::Resync));
            }
            if binding != b
                || c.stamp != self.stamp
                || c.message.target != b.target
                || c.message.mount != b.mount
                || c.message.motion != 0
                || c.sequence <= self.sequence
                || c.button != state.button
                || c.message.source != u64::from(state.event)
            {
                return Err(Error::Stale);
            }
            self.sequence = c.sequence;
            Some(c.sequence)
        } else {
            let valid = if self.stamp.revision == 0 {
                binding == b
            } else {
                let remount = Binding {
                    mount: binding.mount,
                    environment: binding.environment,
                    ..b
                };
                binding == remount && binding.mount > b.mount && binding.environment != 0
            };
            if !valid {
                return Err(Error::Stale);
            }
            None
        };
        let previous = match std::mem::replace(&mut self.phase, Phase::Lost) {
            Phase::Confirmed(g) if event.is_some() => Some(g),
            _ => None,
        };
        self.stamp = Stamp {
            binding,
            revision: self.stamp.revision.checked_add(1).ok_or(Error::Stale)?,
        };
        self.phase = Phase::Measuring { previous, event };
        Ok(())
    }
    pub fn scene<'a>(&self, state: &'a State<Label<'a>>) -> Result<Scene<'a>, Error> {
        let Phase::Measuring { event, .. } = self.phase else {
            return Err(Error::Stale);
        };
        Ok(Scene {
            stamp: self.stamp,
            state,
            sequence: event,
            text: if self.updated || event.is_some() {
                &state.value
            } else {
                &state.initial
            },
        })
    }
    pub fn propose<R>(
        &mut self,
        state: &State<Label<'_>>,
        measured: Measurement,
        send: impl FnOnce(Scene<'_>, &[layout::Frame; 2], diff::Patch<'_>) -> R,
    ) -> Result<R, Error> {
        let scene = self.scene(state)?;
        let Phase::Measuring { previous, event } = std::mem::replace(&mut self.phase, Phase::Lost)
        else {
            unreachable!()
        };
        let base = previous.as_ref().map(|_| self.stamp.revision - 1);
        let geometry = frame::Geometry::new(scene, measured, previous.as_ref())?;
        let frame = geometry.frame(scene, base);
        let (pending, result) = self
            .window
            .prepare(&frame, |patch| send(scene, &geometry.frames, patch))
            .map_err(Error::Diff)?;
        self.phase = Phase::Proposed {
            geometry,
            pending,
            updated: self.updated || event.is_some(),
        };
        Ok(result)
    }
    pub fn finish(&mut self, ack: Option<Stamp>) -> Result<Stamp, Error> {
        let Phase::Proposed {
            geometry,
            pending,
            updated,
        } = std::mem::replace(&mut self.phase, Phase::Lost)
        else {
            return Err(Error::Stale);
        };
        if ack != Some(self.stamp) {
            return Err(Error::Diff(diff::Error::Resync));
        }
        self.window.confirm(pending).map_err(Error::Diff)?;
        self.updated = updated;
        self.phase = Phase::Confirmed(geometry);
        Ok(self.stamp)
    }
}
