//! 只允许打开、确认后关闭、取消后关闭。每个决定都保留自己的处理器与写入原位。
use super::*;

const DIALOG: u8 = 62;
const BOOL_VALUE: u8 = 63;

impl<'a> Writer<'a> {
    fn dialog_flag(&mut self, tag: u8, flag: Flag, expected: bool) -> Result<()> {
        self.op(tag, flag.reference)?;
        if flag.value != expected {
            return Err(self.fail(E::Options));
        }
        self.code.push(flag.value.into());
        Ok(())
    }

    pub(in super::super) fn dialog(&mut self, d: &'a Dialog) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, d.open)?;
        self.dialog_flag(BOOL_INITIAL, d.open_initial, false)?;
        self.op(STATE, d.result)?;
        self.literal(INITIAL, &d.initial, &mut remaining)?;
        self.op(BUTTON, d.button)?;
        self.caption(&d.caption, &mut remaining)?;
        self.op(EVENT, d.event)?;
        self.op(UPDATE, d.show)?;
        self.dialog_flag(BOOL_VALUE, d.show_value, true)?;
        self.op(STATE_READ, d.read)?;
        self.op(DIALOG, d.panel)?;
        self.op(STATE_READ, d.open_read)?;
        self.literal(LABEL, &d.title, &mut remaining)?;
        self.caption(&d.body, &mut remaining)?;
        self.op(EVENT, d.confirm)?;
        self.op(UPDATE, d.update)?;
        self.literal(VALUE, &d.value, &mut remaining)?;
        self.op(UPDATE, d.finish)?;
        self.dialog_flag(BOOL_VALUE, d.finish_value, false)?;
        self.op(EVENT, d.cancel)?;
        self.op(UPDATE, d.dismiss)?;
        self.dialog_flag(BOOL_VALUE, d.dismiss_value, false)
    }
}

impl<'a> Reader<'a> {
    fn dialog_value(&mut self, expected: bool) -> Result<Flag> {
        let reference = self.expect(BOOL_VALUE)?;
        let value = self.flag()?;
        if value != expected {
            return Err(self.fail(E::Options));
        }
        Ok(Flag { reference, value })
    }

    pub(super) fn dialog(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        open: u32,
        open_initial: Flag,
        remaining: &mut usize,
    ) -> Result<Dialog<Label<'a>>> {
        if open_initial.value {
            return Err(self.fail(E::Options));
        }
        let result = self.expect(STATE)?;
        let initial = self.literal(INITIAL, remaining)?;
        let button = self.expect(BUTTON)?;
        self.require(&mut required.button, host.capabilities.button)?;
        let caption = self.caption(remaining)?;
        let event = self.expect(EVENT)?;
        let show = self.expect(UPDATE)?;
        let show_value = self.dialog_value(true)?;
        let read = self.expect(STATE_READ)?;
        self.require(&mut required.text, host.capabilities.text)?;
        let panel = self.expect(DIALOG)?;
        self.require(
            &mut required.dialog,
            host.target == Target::MacOs && host.capabilities.dialog,
        )?;
        Ok(Dialog {
            open,
            open_initial,
            result,
            initial,
            button,
            caption,
            event,
            show,
            show_value,
            read,
            panel,
            open_read: self.expect(STATE_READ)?,
            title: self.literal(LABEL, remaining)?,
            body: self.caption(remaining)?,
            confirm: self.expect(EVENT)?,
            update: self.expect(UPDATE)?,
            value: self.literal(VALUE, remaining)?,
            finish: self.expect(UPDATE)?,
            finish_value: self.dialog_value(false)?,
            cancel: self.expect(EVENT)?,
            dismiss: self.expect(UPDATE)?,
            dismiss_value: self.dialog_value(false)?,
        })
    }
}
