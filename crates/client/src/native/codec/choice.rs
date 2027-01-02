//! 组名沿用状态页字符串表。每项只写一次原键和名称，随后写初选次序。
//! 0 表示未选，其余必须恰好覆盖 1..=初值项数，不能按候选顺序重建初值。
use super::*;
use std::collections::BTreeMap;

pub(super) const INITIAL: u8 = 41;
const INPUT: u8 = 42;
const OPTION: u8 = 43;

fn valid_count(kind: ChoiceKind, selected: usize, options: usize) -> bool {
    selected <= options && (kind == ChoiceKind::Checkbox || selected == 1)
}

fn valid_option<'a>(keys: &mut Vec<&'a str>, key: &'a str, label: &str) -> bool {
    list::insert_key(keys, key) && !label.contains('\0') && state::has_label(label)
}

impl<'a> Writer<'a> {
    pub(super) fn choice_input(&mut self, s: &'a ChoiceInput) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(state::STATE, s.state)?;
        self.op(INITIAL, s.initial)?;
        let count = s.selected.len();
        if !valid_count(s.kind, count, s.options.len()) {
            return Err(self.fail(E::Options));
        }
        self.count(count)?;
        let mut selected = BTreeMap::new();
        for (i, key) in s.selected.iter().enumerate() {
            remaining = remaining
                .checked_sub(key.len())
                .ok_or_else(|| self.fail(E::Budget))?;
            if selected.insert(key, i + 1).is_some() {
                return Err(self.fail(E::Options));
            }
        }
        self.op(INPUT, s.input)?;
        self.code.push((s.kind == ChoiceKind::Checkbox).into());
        self.count(s.options.len())?;
        self.op(state::STATE_READ, s.read)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(state::EVENT, s.event)?;
        self.disabled(s.disabled)?;
        if let Some(item) = s.options.get(MAX.nodes - self.refs.len()) {
            return Err(Failure {
                page: 0,
                reference: Some(item.reference),
                reason: E::Budget,
            });
        }
        let mut keys = Vec::with_capacity(s.options.len());
        for item in &s.options {
            self.op(OPTION, item.reference)?;
            self.pair(&item.key, &item.label, &mut remaining)?;
            if !valid_option(&mut keys, &item.key, &item.label) {
                return Err(self.fail(E::Encoding));
            }
            self.count(selected.remove(&item.key).unwrap_or(0))?;
        }
        if !selected.is_empty() {
            return Err(Failure {
                page: 0,
                reference: Some(s.initial),
                reason: E::Options,
            });
        }
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn choice_input(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        view: Option<&mut Option<View<'a>>>,
    ) -> Result<usize> {
        let state = self.reference;
        let initial = self.expect(INITIAL)?;
        let count = self.count()?;
        let input = self.expect(INPUT)?;
        self.require(&mut required.choice_input, host.capabilities.choice_input)?;
        let kind = if self.flag()? {
            ChoiceKind::Checkbox
        } else {
            ChoiceKind::Radio
        };
        let n = self.count()?;
        if !valid_count(kind, count, n) {
            return Err(self.fail(E::Options));
        }
        let read = self.expect(state::STATE_READ)?;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let label = self.literal(LABEL, &mut remaining)?;
        let event = self.expect(state::EVENT)?;
        let disabled = if self.refs.len() == n + 1 {
            Some(self.disabled(host, required)?)
        } else {
            None
        };
        if n != self.refs.len() || self.strings.len() != 1 {
            return Err(self.fail(E::Instruction));
        }

        // n 已受同页剩余引用数限制。校验时不创建候选和选中结果。
        let mut seen = [0u64; MAX.nodes.div_ceil(64)];
        let scratch = (n + self.strings.len()) * size_of::<&str>() + size_of_val(&seen);
        if scratch > host.limits.scratch_bytes.min(MAX.scratch_bytes) {
            return Err(self.fail(E::Budget));
        }
        let mut keys = self.buffer(n)?;
        let mut options = self.buffer(if view.is_some() { n } else { 0 })?;
        let mut selected = Vec::new();
        if view.is_some() {
            selected = self.buffer(count)?;
            selected.resize(count, "");
        }
        let mut found = 0;
        for _ in 0..n {
            let reference = self.expect(OPTION)?;
            let key = self.utf8(&mut remaining)?;
            let name = self.utf8(&mut remaining)?;
            if !valid_option(&mut keys, key, name) {
                return Err(self.fail(E::Encoding));
            }
            let rank = self.count()?;
            if rank > count {
                return Err(self.fail(E::Options));
            }
            if rank > 0 {
                let i = rank - 1;
                let mask = 1 << (i % 64);
                if seen[i / 64] & mask != 0 {
                    return Err(self.fail(E::Options));
                }
                seen[i / 64] |= mask;
                // 物理上共用原键，初值仍独立计入与计划一致的文字预算。
                remaining = remaining
                    .checked_sub(key.len())
                    .ok_or_else(|| self.fail(E::Budget))?;
                found += 1;
                if view.is_some() {
                    selected[i] = key;
                }
            }
            if view.is_some() {
                options.push(ChoiceOption {
                    reference,
                    key,
                    label: name,
                });
            }
        }
        if found != count {
            return Err(Failure {
                page: self.page,
                reference: Some(initial),
                reason: E::Options,
            });
        }
        if let Some(out) = view {
            *out = Some(View::ChoiceInput(ChoiceInput {
                state,
                initial,
                selected,
                input,
                kind,
                read,
                label,
                event,
                disabled,
                options,
            }));
        }
        Ok(scratch)
    }
}
