//! 单字段和提交参数都按原位取引用。字段名只存一次，不提供另一个可改投的键。
use super::*;

pub(super) const FORM: u8 = 44;
const FIELD_NAME: u8 = 45;
const FIELD_INITIAL: u8 = 46;
const RECEIVER: u8 = 47;
const ITEM: u8 = 48;
const FIELD: u8 = 49;
const SUBMIT_TYPE: u8 = 50;
pub(super) const SWITCH_FORM: u8 = 51;
const WHEN_TRUE: u8 = 52;
const WHEN_FALSE: u8 = 53;

fn valid_name(name: &str) -> bool {
    name != "__proto__" && has_label(name)
}

fn valid_caption(text: &str) -> bool {
    has_label(text) && !text.contains(['&', '\r', '\n', '\u{2028}', '\u{2029}'])
}

impl<'a> Writer<'a> {
    fn form_header(
        &mut self,
        state: u32,
        initial: &'a Text,
        tag: u8,
        form: u32,
        name: &'a Text,
    ) -> Result<usize> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, state)?;
        self.literal(INITIAL, initial, &mut remaining)?;
        self.op(tag, form)?;
        self.literal(FIELD_NAME, name, &mut remaining)?;
        if !valid_name(&name.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(remaining)
    }

    fn form_action(
        &mut self,
        event: u32,
        parameter: u32,
        update: u32,
        receiver: u32,
        argument: u32,
    ) -> Result<()> {
        self.op(EVENT, event)?;
        self.op(INPUT_PARAMETER, parameter)?;
        self.op(UPDATE, update)?;
        self.op(RECEIVER, receiver)?;
        self.op(INPUT_ARGUMENT, argument)
    }

    fn submit_button(&mut self, button: &'a FormSubmitter, remaining: &mut usize) -> Result<()> {
        self.op(BUTTON, button.button)?;
        self.op(SUBMIT_TYPE, button.kind)?;
        self.literal(TEXT, &button.text, remaining)?;
        if !valid_caption(&button.text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(())
    }

    pub(in super::super) fn text_form(&mut self, s: &'a TextForm) -> Result<()> {
        let mut remaining = self.form_header(s.state, &s.initial, FORM, s.form, &s.name)?;
        self.literal(FIELD_INITIAL, &s.value, &mut remaining)?;
        if s.value.value.contains(['\r', '\n']) {
            return Err(self.fail(E::Encoding));
        }
        self.form_action(s.event, s.parameter, s.update, s.receiver, s.argument)?;
        if let Some(button) = &s.submitter {
            self.op(COLUMN, button.column)?;
            self.count(2)?;
        }
        self.op(ITEM, s.item)?;
        self.op(FIELD, s.field)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(INPUT, s.input)?;
        if let Some(button) = &s.submitter {
            self.submit_button(button, &mut remaining)?;
        }
        self.op(STATE_READ, s.echo)
    }

    pub(in super::super) fn switch_form(&mut self, s: &'a SwitchForm) -> Result<()> {
        let mut remaining = self.form_header(s.state, &s.initial, SWITCH_FORM, s.form, &s.name)?;
        self.op(BOOL_INITIAL, s.value.reference)?;
        self.code.push(s.value.value.into());
        self.form_action(s.event, s.parameter, s.update, s.receiver, s.argument)?;
        self.literal(WHEN_TRUE, &s.when_true, &mut remaining)?;
        self.literal(WHEN_FALSE, &s.when_false, &mut remaining)?;
        self.op(COLUMN, s.submitter.column)?;
        self.count(2)?;
        self.op(ITEM, s.item)?;
        self.op(FIELD, s.field)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(SWITCH_INPUT, s.input)?;
        self.submit_button(&s.submitter, &mut remaining)?;
        self.op(STATE_READ, s.echo)
    }
}

impl<'a> Reader<'a> {
    fn field_name(&mut self, remaining: &mut usize) -> Result<Label<'a>> {
        let name = self.literal(FIELD_NAME, remaining)?;
        if !valid_name(name.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(name)
    }

    fn form_action(&mut self) -> Result<[u32; 5]> {
        Ok([
            self.expect(EVENT)?,
            self.expect(INPUT_PARAMETER)?,
            self.expect(UPDATE)?,
            self.expect(RECEIVER)?,
            self.expect(INPUT_ARGUMENT)?,
        ])
    }

    fn form_column(&mut self, host: &Host, required: &mut Capabilities) -> Result<u32> {
        let column = self.expect(COLUMN)?;
        self.require(&mut required.column, host.capabilities.column)?;
        if self.count()? != 2 {
            return Err(self.fail(E::Instruction));
        }
        Ok(column)
    }

    fn submit_button(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        column: u32,
        remaining: &mut usize,
    ) -> Result<FormSubmitter<Label<'a>>> {
        let button = self.expect(BUTTON)?;
        self.require(&mut required.button, host.capabilities.button)?;
        let kind = self.expect(SUBMIT_TYPE)?;
        let text = self.literal(TEXT, remaining)?;
        if !valid_caption(text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(FormSubmitter {
            column,
            button,
            kind,
            text,
        })
    }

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
        let name = self.field_name(remaining)?;
        let value = self.literal(FIELD_INITIAL, remaining)?;
        if value.value.contains(['\r', '\n']) {
            return Err(self.fail(E::Encoding));
        }
        let [event, parameter, update, receiver, argument] = self.form_action()?;
        // 可选 Column 只能同时包含本字段项和其后的提交按钮。
        let column = if self.input.first() == Some(&COLUMN) {
            Some(self.form_column(host, required)?)
        } else {
            None
        };
        let item = self.expect(ITEM)?;
        let field = self.expect(FIELD)?;
        let label = self.literal(LABEL, remaining)?;
        let input = self.expect(INPUT)?;
        self.require(&mut required.input, cap.input)?;
        let submitter = if let Some(column) = column {
            Some(self.submit_button(host, required, column, remaining)?)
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

    pub(super) fn switch_form(
        &mut self,
        host: &Host,
        required: &mut Capabilities,
        state: u32,
        initial: Label<'a>,
        remaining: &mut usize,
    ) -> Result<SwitchForm<Label<'a>>> {
        let cap = host.capabilities;
        let form = self.expect(SWITCH_FORM)?;
        self.require(
            &mut required.switch_form,
            host.target == Target::MacOs && cap.switch_form,
        )?;
        let name = self.field_name(remaining)?;
        let value = Flag {
            reference: self.expect(BOOL_INITIAL)?,
            value: self.flag()?,
        };
        let [event, parameter, update, receiver, argument] = self.form_action()?;
        // 两支都是结果正文。即使同值、为空或带回车，也须各自解码和计费。
        let when_true = self.literal(WHEN_TRUE, remaining)?;
        let when_false = self.literal(WHEN_FALSE, remaining)?;
        let column = self.form_column(host, required)?;
        let item = self.expect(ITEM)?;
        let field = self.expect(FIELD)?;
        let label = self.literal(LABEL, remaining)?;
        let input = self.expect(SWITCH_INPUT)?;
        self.require(&mut required.switch_input, cap.switch_input)?;
        let submitter = self.submit_button(host, required, column, remaining)?;
        let echo = self.expect(STATE_READ)?;
        self.require(&mut required.text, cap.text)?;
        Ok(SwitchForm {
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
            when_true,
            when_false,
            item,
            field,
            label,
            input,
            submitter,
            echo,
        })
    }
}
