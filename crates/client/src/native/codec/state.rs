//! 按钮与文本输入用字符串初值。独立数值输入的 null 和开关的布尔值不占字符串表。
use super::*;
mod dialog;
mod form;
mod route;

pub(super) const STATE: u8 = 14;
const INITIAL: u8 = 15;
pub(super) const STATE_READ: u8 = 16;
pub(super) const EVENT: u8 = 17;
const UPDATE: u8 = 18;
const VALUE: u8 = 19;
const INPUT: u8 = 30;
const INPUT_PARAMETER: u8 = 31;
const INPUT_ARGUMENT: u8 = 32;
const NULL_INITIAL: u8 = 35;
const NUMBER_INPUT: u8 = 36;
const BOOL_INITIAL: u8 = 39;
const SWITCH_INPUT: u8 = 40;
const DATE_PICKER: u8 = 60;
const TIME_PICKER: u8 = 61;

impl PickerType {
    pub(crate) fn accepts(self, value: &str) -> bool {
        match self {
            Self::DateOnly => crate::calendar::date(value).is_some(),
            Self::TimeOnly => crate::calendar::clock(value).is_some(),
        }
    }
}

pub(super) fn has_label(value: &str) -> bool {
    value.chars().any(|c| !c.is_whitespace() && c != '\u{feff}')
}

fn valid_caption(text: &str) -> bool {
    has_label(text) && !text.contains(['&', '\r', '\n', '\u{2028}', '\u{2029}'])
}

fn charge_literal(tag: u8, value: &str, remaining: &mut usize) -> std::result::Result<(), E> {
    charge(remaining, value)?;
    if tag == LABEL && !has_label(value) {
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

    pub(super) fn input(&mut self, s: &'a Input) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.literal(INITIAL, &s.initial, &mut remaining)?;
        if !s.initial.value.is_empty() {
            return Err(self.fail(E::Encoding));
        }
        self.op(INPUT, s.input)?;
        self.op(STATE_READ, s.read)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(EVENT, s.event)?;
        self.op(INPUT_PARAMETER, s.parameter)?;
        self.op(UPDATE, s.update)?;
        self.op(INPUT_ARGUMENT, s.argument)?;
        self.op(STATE_READ, s.echo)
    }

    pub(super) fn number_input(&mut self, s: &'a NumberInput) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.op(NULL_INITIAL, s.initial)?;
        self.op(NUMBER_INPUT, s.input)?;
        self.op(STATE_READ, s.read)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(EVENT, s.event)
    }

    pub(super) fn picker_input(&mut self, s: &'a PickerInput) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.literal(INITIAL, &s.initial, &mut remaining)?;
        if !s.kind.accepts(&s.initial.value) {
            return Err(self.fail(E::Encoding));
        }
        let tag = match s.kind {
            PickerType::DateOnly => DATE_PICKER,
            PickerType::TimeOnly => TIME_PICKER,
        };
        self.op(tag, s.input)?;
        self.op(STATE_READ, s.read)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(EVENT, s.event)
    }

    pub(super) fn switch_input(&mut self, s: &'a SwitchInput) -> Result<()> {
        let mut remaining = MAX.text_bytes;
        self.op(STATE, s.state)?;
        self.op(BOOL_INITIAL, s.initial.reference)?;
        self.code.push(s.initial.value.into());
        self.op(SWITCH_INPUT, s.input)?;
        self.op(STATE_READ, s.read)?;
        self.literal(LABEL, &s.label, &mut remaining)?;
        self.op(EVENT, s.event)?;
        self.disabled(s.disabled)
    }

    pub(super) fn disabled(&mut self, flag: Option<Flag>) -> Result<()> {
        if let Some(disabled) = flag {
            self.op(DISABLED, disabled.reference)?;
            self.code.push(disabled.value.into());
        }
        Ok(())
    }

    pub(super) fn literal(&mut self, tag: u8, text: &'a Text, remaining: &mut usize) -> Result<()> {
        self.op(tag, text.reference)?;
        charge_literal(tag, &text.value, remaining).map_err(|e| self.fail(e))?;
        self.string(&text.value, tag != TEXT)
    }

    fn caption(&mut self, text: &'a Text, remaining: &mut usize) -> Result<()> {
        self.literal(TEXT, text, remaining)?;
        if !valid_caption(&text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(())
    }
}

impl<'a> Reader<'a> {
    pub(super) fn state(&mut self, host: &Host, required: &mut Capabilities) -> Result<View<'a>> {
        let cap = host.capabilities;
        let mut remaining = host.limits.text_bytes.min(MAX.text_bytes);
        let state = self.reference;
        if self.input.first() == Some(&BOOL_INITIAL) {
            let initial = Flag {
                reference: self.expect(BOOL_INITIAL)?,
                value: self.flag()?,
            };
            if self.input.first() == Some(&STATE) {
                return self
                    .dialog(host, required, state, initial, &mut remaining)
                    .map(View::Dialog);
            }
            let input = self.expect(SWITCH_INPUT)?;
            self.require(&mut required.switch_input, cap.switch_input)?;
            let read = self.expect(STATE_READ)?;
            let label = self.literal(LABEL, &mut remaining)?;
            let event = self.expect(EVENT)?;
            // 开关独占本页。若清单还列有来源，只能是末项 disabled。
            let disabled = if self.refs.is_empty() {
                None
            } else {
                Some(self.disabled(host, required)?)
            };
            return Ok(View::SwitchInput(SwitchInput {
                state,
                initial,
                input,
                read,
                label,
                event,
                disabled,
            }));
        }
        if self.input.first() == Some(&NULL_INITIAL) {
            let initial = self.expect(NULL_INITIAL)?;
            let input = self.expect(NUMBER_INPUT)?;
            self.require(
                &mut required.number_input,
                host.target == Target::Android && cap.number_input,
            )?;
            return Ok(View::NumberInput(NumberInput {
                state,
                initial,
                input,
                read: self.expect(STATE_READ)?,
                label: self.literal(LABEL, &mut remaining)?,
                event: self.expect(EVENT)?,
            }));
        }
        let initial = self.literal(INITIAL, &mut remaining)?;
        if let Some(tag @ (DATE_PICKER | TIME_PICKER)) = self.input.first().copied() {
            let kind = if tag == DATE_PICKER {
                PickerType::DateOnly
            } else {
                PickerType::TimeOnly
            };
            if !kind.accepts(initial.value) {
                return Err(self.fail(E::Encoding));
            }
            let input = self.expect(tag)?;
            self.require(
                &mut required.picker_input,
                host.target == Target::MacOs && cap.picker_input,
            )?;
            return Ok(View::PickerInput(PickerInput {
                state,
                initial,
                kind,
                input,
                read: self.expect(STATE_READ)?,
                label: self.literal(LABEL, &mut remaining)?,
                event: self.expect(EVENT)?,
            }));
        }
        if self.input.first() == Some(&form::SWITCH_FORM) {
            return self
                .switch_form(host, required, state, initial, &mut remaining)
                .map(View::SwitchForm);
        }
        if self.input.first() == Some(&form::FORM) {
            return self
                .text_form(host, required, state, initial, &mut remaining)
                .map(View::TextForm);
        }
        if self.input.first() == Some(&INPUT) {
            if !initial.value.is_empty() {
                return Err(self.fail(E::Encoding));
            }
            let input = self.expect(INPUT)?;
            self.require(&mut required.input, cap.input)?;
            let read = self.expect(STATE_READ)?;
            let label = self.literal(LABEL, &mut remaining)?;
            let event = self.expect(EVENT)?;
            let parameter = self.expect(INPUT_PARAMETER)?;
            let update = self.expect(UPDATE)?;
            let argument = self.expect(INPUT_ARGUMENT)?;
            let echo = self.expect(STATE_READ)?;
            self.require(&mut required.text, cap.text)?;
            return Ok(View::Input(Input {
                state,
                initial,
                input,
                read,
                label,
                event,
                parameter,
                update,
                argument,
                echo,
            }));
        }
        let read = self.expect(STATE_READ)?;
        self.require(&mut required.text, cap.text)?;
        let button = self.expect(BUTTON)?;
        self.require(&mut required.button, cap.button)?;
        let label = self.literal(TEXT, &mut remaining)?;
        let event = self.expect(EVENT)?;
        let update = self.expect(UPDATE)?;
        let value = self.literal(VALUE, &mut remaining)?;
        Ok(View::State(State {
            state,
            initial,
            read,
            button,
            label,
            event,
            update,
            value,
        }))
    }

    pub(super) fn disabled(&mut self, host: &Host, required: &mut Capabilities) -> Result<Flag> {
        let reference = self.expect(DISABLED)?;
        self.require(&mut required.disabled, host.capabilities.disabled)?;
        Ok(Flag {
            reference,
            value: self.flag()?,
        })
    }

    pub(super) fn literal(&mut self, tag: u8, remaining: &mut usize) -> Result<Label<'a>> {
        self.expect(tag)?;
        let value = self.string(tag != TEXT)?;
        charge_literal(tag, value, remaining).map_err(|e| self.fail(e))?;
        Ok(Label {
            reference: self.reference,
            value,
        })
    }

    fn caption(&mut self, remaining: &mut usize) -> Result<Label<'a>> {
        let text = self.literal(TEXT, remaining)?;
        if !valid_caption(text.value) {
            return Err(self.fail(E::Encoding));
        }
        Ok(text)
    }
}
