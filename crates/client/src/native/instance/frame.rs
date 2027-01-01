use super::*;
use layout::{Axis, Basis, Track};

pub(super) struct Geometry {
    pub frames: [layout::Frame; 2],
    // 标识是上次外框实际变化时的修订，避免用浮点哈希比较位置。
    ids: [u64; 2],
}

impl Geometry {
    pub fn new(scene: Scene<'_>, m: Measurement, previous: Option<&Self>) -> Result<Self, Error> {
        let [width, height] = m.size;
        let exact = Axis {
            min: width,
            max: Some(width),
        };
        for leaf in [m.text, m.button] {
            if leaf.environment != scene.stamp.binding.environment
                || exact.intersect(leaf.width).is_err()
                || !leaf.intrinsic[0].is_finite()
                || leaf.intrinsic[0] < 0.
                || !(0. <= leaf.first && leaf.first <= leaf.last && leaf.last <= leaf.intrinsic[1])
            {
                return Err(Error::Measure);
            }
        }
        let free = Axis { min: 0., max: None };
        let tracks = [m.text, m.button].map(|leaf| Track {
            parent: free,
            child: free,
            basis: Basis::Intrinsic(leaf.intrinsic[1]),
        });
        let heights = layout::allocate(Some(height), m.gap, &tracks).map_err(|_| Error::Measure)?;
        let frames = [
            layout::Frame {
                reference: scene.state.read,
                origin: [0., 0.],
                size: [width, heights[0]],
            },
            layout::Frame {
                reference: scene.state.button,
                origin: [0., heights[0] + m.gap],
                size: [width, heights[1]],
            },
        ];
        let ids = std::array::from_fn(|i| {
            previous
                .filter(|p| p.frames[i] == frames[i])
                .map_or(scene.stamp.revision, |p| p.ids[i])
        });
        Ok(Self { frames, ids })
    }

    pub fn frame(&self, scene: Scene<'_>, base: Option<u64>) -> diff::Frame {
        let binding = scene.stamp.binding;
        let s = scene.state;
        let node = |i: usize, kind, content: u32| {
            let reference = self.frames[i].reference;
            let value = Some(u64::from(content));
            diff::Node {
                reference,
                parent: None,
                key: u64::from(reference),
                kind,
                mount: binding.mount,
                content: value,
                paint: value,
                semantics: value,
                measure: value,
                geometry: Some(self.ids[i]),
                action: None,
                hit: None,
                reads: Box::new([]),
            }
        };
        // 相同字节使用同一显示标识，实际赋值位置仍由 scene.text 保留。
        let value = if scene.text.value == s.initial.value {
            s.initial.reference
        } else {
            scene.text.reference
        };
        let mut text = node(0, 1, value);
        text.reads = Box::new([s.state]);
        let mut button = node(1, 2, s.label.reference);
        button.action = Some(s.event.into());
        button.hit = button.geometry;
        diff::Frame {
            window: binding.target.window,
            revision: scene.stamp.revision,
            base,
            nodes: Box::new([text, button]),
            effects: Box::new([]),
        }
    }
}
