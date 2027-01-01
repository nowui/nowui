//! 状态页只有一种指令顺序。常量可共用字符串表项，按每次出现计入正文上限。
use super::*;

pub(super) const STATE: u8 = 14;
const INITIAL: u8 = 15;
const STATE_READ: u8 = 16;
const EVENT: u8 = 17;
const UPDATE: u8 = 18;
const VALUE: u8 = 19;

fn charge(remaining: &mut usize, value: &str) -> std::result::Result<(), E> {
    *remaining = remaining.checked_sub(value.len()).ok_or(E::Budget)?;
    if value.contains('\0') {
        return Err(E::Encoding);
    }
    Ok(())
}

impl<'a> Writer<'a> {
    pub(super) fn state(&mut self, s: &'a State) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.literal(INITIAL, &s.initial, &mut remaining)?;
        self.op(STATE_READ, s.read)?;
        self.op(BUTTON, s.button)?;
        self.literal(TEXT, &s.label, &mut remaining)?;
        self.op(EVENT, s.event)?;
        self.op(UPDATE, s.update)?;
        self.literal(VALUE, &s.value, &mut remaining)
    }

    fn literal(&mut self, tag: u8, text: &'a Text, remaining: &mut usize) -> Result<()> {
        self.op(tag, text.reference)?;
        charge(remaining, &text.value).map_err(|e| self.fail(e))?;
        self.string(&text.value, tag != TEXT)
    }
}

impl<'a> Reader<'a> {
    pub(super) fn state(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
    ) -> Result<State<Label<'a>>> {
        let cap = host.capabilities;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        self.require(&mut required.state, cap.state)?;
        let state = self.reference;
        let initial = self.literal(INITIAL, &mut remaining)?;
        self.expect(STATE_READ)?;
        self.require(&mut required.text, cap.text)?;
        let read = self.reference;
        self.expect(BUTTON)?;
        self.require(&mut required.button, cap.button)?;
        let button = self.reference;
        let label = self.literal(TEXT, &mut remaining)?;
        self.expect(EVENT)?;
        let event = self.reference;
        self.expect(UPDATE)?;
        let update = self.reference;
        let value = self.literal(VALUE, &mut remaining)?;
        Ok(State {
            state,
            initial,
            read,
            button,
            label,
            event,
            update,
            value,
        })
    }

    fn literal(&mut self, tag: u8, remaining: &mut usize) -> Result<Label<'a>> {
        self.expect(tag)?;
        let value = self.string(tag != TEXT)?;
        charge(remaining, value).map_err(|e| self.fail(e))?;
        Ok(Label {
            reference: self.reference,
            value,
        })
    }
}
