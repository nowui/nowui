//! 单字段和提交参数都按原位取引用。字段名只存一次，不提供另一个可改投的键。
use super::*;

pub(super) const FORM: u8 = 44;
const FIELD_NAME: u8 = 45;
const FIELD_INITIAL: u8 = 46;
const RECEIVER: u8 = 47;
const ITEM: u8 = 48;
const FIELD: u8 = 49;
const SUBMIT_TYPE: u8 = 50;

fn valid_name(name: &str) -> bool {
    name != "__proto__" && has_label(name)
}

fn valid_caption(text: &str) -> bool {
    has_label(text) && !text.contains(['&', '\r', '\n', '\u{2028}', '\u{2029}'])
}

impl<'a> Writer<'a> {
    pub(in super::super) fn text_form(&mut self, s: &'a TextForm) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.literal(INITIAL, &s.initial, &mut remaining)?;
        self.op(FORM, s.form)?;
        self.literal(FIELD_NAME, &s.name, &mut remaining)?;
        if !valid_name(&s.name.value) {
            return Err(self.fail(E::Encoding));
        }
        self.literal(FIELD_INITIAL, &s.value, &mut remaining)?;
        if s.value.value.contains(['\r', '\n']) {
            return Err(self.fail(E::Encoding));
        }
        self.op(EVENT, s.event)?;
        self.op(INPUT_PARAMETER, s.parameter)?;
        self.op(UPDATE, s.update)?;
        self.op(RECEIVER, s.receiver)?;
        self.op(INPUT_ARGUMENT, s.argument)?;
        if let Some(button) = &s.submitter {
            self.op(COLUMN, button.column)?;
            self.count(2)?;
        }
        self.op(ITEM, s.item)?;
        self.op(FIELD, s.field)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(INPUT, s.input)?;
        if let Some(button) = &s.submitter {
            self.op(BUTTON, button.button)?;
            self.op(SUBMIT_TYPE, button.kind)?;
            self.literal(TEXT, &button.text, &mut remaining)?;
            if !valid_caption(&button.text.value) {
                return Err(self.fail(E::Encoding));
            }
        }
        self.op(STATE_READ, s.echo)
    }
}

impl<'a> Reader<'a> {
    pub(super) fn text_form(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        state: u32,
        initial: Label<'a>,
        remaining: &mut usize,
    ) -> Result<TextForm<Label<'a>>> {
        let cap = host.capabilities;
        let form = self.expect(FORM)?;
        self.require(
            &mut required.text_form,
            host.target == Target::MacOs && cap.text_form,
        )?;
        let name = self.literal(FIELD_NAME, remaining)?;
        if !valid_name(name.value) {
            return Err(self.fail(E::Encoding));
        }
        let value = self.literal(FIELD_INITIAL, remaining)?;
        if value.value.contains(['\r', '\n']) {
            return Err(self.fail(E::Encoding));
        }
        let event = self.expect(EVENT)?;
        let parameter = self.expect(INPUT_PARAMETER)?;
        let update = self.expect(UPDATE)?;
        let receiver = self.expect(RECEIVER)?;
        let argument = self.expect(INPUT_ARGUMENT)?;
        // 可选 Column 只能同时包含本字段项和其后的提交按钮。
        let column = if self.input.first() == Some(&COLUMN) {
            let column = self.expect(COLUMN)?;
            self.require(&mut required.column, cap.column)?;
            if self.count()? != 2 {
                return Err(self.fail(E::Instruction));
            }
            Some(column)
        } else {
            None
        };
        let item = self.expect(ITEM)?;
        let field = self.expect(FIELD)?;
        let label = self.literal(LABEL, remaining)?;
        let input = self.expect(INPUT)?;
        self.require(&mut required.input, cap.input)?;
        let submitter = if let Some(column) = column {
            let button = self.expect(BUTTON)?;
            self.require(&mut required.button, cap.button)?;
            let kind = self.expect(SUBMIT_TYPE)?;
            let text = self.literal(TEXT, remaining)?;
            if !valid_caption(text.value) {
                return Err(self.fail(E::Encoding));
            }
            Some(FormSubmitter {
                column,
                button,
                kind,
                text,
            })
        } else {
            None
        };
        let echo = self.expect(STATE_READ)?;
        self.require(&mut required.text, cap.text)?;
        Ok(TextForm {
            state,
            initial,
            form,
            name,
            value,
            event,
            parameter,
            update,
            receiver,
            argument,
            item,
            field,
            label,
            input,
            submitter,
            echo,
        })
    }
}
