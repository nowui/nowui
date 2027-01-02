//! 核对同页初始化、正文读取和唯一更新方式的顺序与来源。
use super::{Input, inside, literal, width};
use nowui_ir::{
    SourceSpan,
    client::{
        ChoiceInput, ChoiceKind, DirectInput, MemberUpdate, NumberInput, PickerInput, PickerType,
        StateButton, StateInput, StateText, StateUpdate, StringState, SwitchDisabled, SwitchInput,
    },
};

// 允许字符串转义，源码中的引号及原文不可短于其解码结果。
pub(super) fn quoted(span: &SourceSpan, value: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= 2 + value.encode_utf16().count()
}

pub(super) fn boolean(span: &SourceSpan, value: bool) -> bool {
    span.end.checked_sub(span.start) == Some(if value { 4 } else { 5 })
}

pub(super) fn member_update(update: &MemberUpdate, name: &str) -> bool {
    member_read(update, name) && update.argument_span.end == update.member_span.end
}

pub(super) fn member_read(update: &MemberUpdate, name: &str) -> bool {
    let arg = &update.argument_span;
    inside(&update.span, &update.setter_span)
        && update.setter_span.start == update.span.start
        && update.setter_span.end < arg.start
        && inside(&update.span, arg)
        && arg.end < update.span.end
        && inside(arg, &update.receiver_span)
        && update.receiver_span.start == arg.start
        && update.receiver_span.end < update.member_span.start
        && inside(arg, &update.member_span)
        && width(&update.member_span, name)
}

pub(super) fn state_write<T>(owner: &SourceSpan, update: &StateUpdate<T>) -> bool {
    inside(owner, &update.span)
        && owner.start < update.span.start
        && inside(&update.span, &update.setter_span)
        && update.span.start == update.setter_span.start
        && update.setter_span.end < update.value_span.start
        && inside(&update.span, &update.value_span)
        && update.value_span.end < update.span.end
}

impl Input {
    pub(super) fn valid_initializer(
        &self,
        span: &SourceSpan,
        import: &SourceSpan,
        binding: &SourceSpan,
        setter: &SourceSpan,
        initial: &SourceSpan,
    ) -> bool {
        let p = &self.page;
        inside(&p.setup_span, binding)
            && inside(&p.setup_span, setter)
            && inside(&p.setup_span, span)
            && self.imported(span, import)
            && binding.end < setter.start
            && setter.end < span.start
            && span.end <= p.render_span.start
            && inside(span, initial)
            && span.start < initial.start
            && initial.end < span.end
    }

    pub(super) fn valid_state_read(
        &self,
        span: &SourceSpan,
        import: &SourceSpan,
        binding: &SourceSpan,
        setter: &SourceSpan,
        (value, initial): (&str, &SourceSpan),
        text: &StateText,
    ) -> bool {
        let root = &self.page.root;
        let init = self.valid_initializer(span, import, binding, setter, initial)
            && quoted(initial, value);
        let read = root.tag_span.end < text.span.start
            && inside(&root.span, &text.span)
            && inside(&text.span, &text.tag_span)
            && self.imported(&text.span, &text.import_span)
            && text.tag_span.end < text.expression_span.start
            && inside(&text.span, &text.expression_span);
        init && read
    }

    pub(super) fn valid_state(&self, state: &StringState) -> bool {
        self.valid_state_read(
            &state.span,
            &state.import_span,
            &state.binding_span,
            &state.setter_span,
            (&state.initial, &state.initial_span),
            &state.text,
        ) && match (&state.button, &state.input, &state.form) {
            (Some(button), None, None) => {
                state.text.span.end <= button.span.start
                    && self.valid_state_button(button)
                    && quoted(&button.update.value_span, &button.update.value)
            }
            (None, Some(editor), None) => self.valid_state_input(state, editor),
            (None, None, Some(form)) => self.valid_form(state, form),
            _ => false,
        }
    }

    // 受控编辑器共用命名、读取与事件检查。属性可以换序，不能重叠。
    fn valid_editor(
        &self,
        (element, tag, import): (&SourceSpan, &SourceSpan, &SourceSpan),
        (name, label): (&str, &SourceSpan),
        (value, read, prefix): (&SourceSpan, &SourceSpan, &str),
        (change, handler): (&SourceSpan, &SourceSpan),
        disabled: Option<&SwitchDisabled>,
        options: Option<&SourceSpan>,
    ) -> bool {
        let root = &self.page.root;
        let attribute = |span: &SourceSpan| {
            inside(element, span) && tag.end < span.start && span.end < element.end
        };
        let label_start = label
            .start
            .saturating_sub("accessibilityLabel=".len() as u32);
        let setting = |span: &SourceSpan| {
            attribute(span) && (span.end <= label_start || label.end <= span.start)
        };
        let prop = |span: &SourceSpan, inner: &SourceSpan, prefix: &str| {
            setting(span)
                && inside(span, inner)
                && inner.start - span.start >= prefix.len() as u32
                && inner.end < span.end
        };
        let separate = |a: &SourceSpan, b: &SourceSpan| a.end <= b.start || b.end <= a.start;
        root.tag_span.end < element.start
            && inside(&root.span, element)
            && inside(element, tag)
            && element.start < tag.start
            && self.imported(element, import)
            && attribute(label)
            && tag.end < label_start
            && super::has_label(name)
            && quoted(label, name)
            && prop(value, read, prefix)
            && prop(change, handler, "onChange={")
            && separate(value, change)
            && options.is_none_or(|at| {
                setting(at)
                    && at.start - tag.end >= "options={".len() as u32
                    && separate(at, value)
                    && separate(at, change)
                    && disabled.is_none_or(|flag| separate(at, &flag.span))
            })
            && disabled.is_none_or(|flag| {
                let span = &flag.span;
                let at = &flag.value_span;
                separate(span, value)
                    && separate(span, change)
                    && if at == span {
                        flag.value
                            && setting(span)
                            && span.end - span.start == "disabled".len() as u32
                    } else {
                        prop(span, at, "disabled={") && boolean(at, flag.value)
                    }
            })
    }

    pub(super) fn valid_switch(&self, state: &SwitchInput) -> bool {
        let input = &state.input;
        self.valid_initializer(
            &state.span,
            &state.import_span,
            &state.binding_span,
            &state.setter_span,
            &state.initial_span,
        ) && boolean(&state.initial_span, state.initial)
            && self.valid_editor(
                (&input.span, &input.tag_span, &input.import_span),
                (&input.label, &input.label_span),
                (&input.checked_span, &input.read_span, "checked={"),
                (&input.change_span, &input.handler_span),
                input.disabled.as_ref(),
                None,
            )
    }

    pub(super) fn valid_choice(&self, state: &ChoiceInput) -> bool {
        let input = &state.input;
        let array = &input.array_span;
        let initial = &state.initial_span;
        if input.options.len() > 509
            || state.initial.len() > input.options.len()
            || !self.valid_initializer(
                &state.span,
                &state.import_span,
                &state.binding_span,
                &state.setter_span,
                initial,
            )
            || !self.valid_editor(
                (&input.span, &input.tag_span, &input.import_span),
                (&input.label, &input.label_span),
                (&input.value_span, &input.read_span, "value={"),
                (&input.change_span, &input.handler_span),
                input.disabled.as_ref(),
                Some(&input.options_span),
            )
        {
            return false;
        }
        if let Some(binding) = &input.options_binding_span {
            let page = &self.page;
            if !inside(&page.setup_span, binding)
                || !inside(&page.setup_span, array)
                || binding.end >= array.start
                || array.end > page.render_span.start
                || !(array.end < state.binding_span.start || state.span.end < binding.start)
            {
                return false;
            }
        } else if *array != input.options_span {
            return false;
        }
        let radio = input.kind == ChoiceKind::Radio;
        if array.end - array.start < 2
            || initial.end - initial.start < 2
            || (radio && state.initial.len() != 1)
        {
            return false;
        }
        let mut bytes = input.label.len();
        let mut keys = std::collections::HashSet::new();
        let mut end = array.start;
        for option in &input.options {
            let (item, key, label) = (&option.span, &option.key_span, &option.label_span);
            if !inside(array, item)
                || item.start <= end
                || item.end >= array.end
                || !inside(item, key)
                || !inside(item, label)
                || item.start >= key.start.min(label.start)
                || key.end.max(label.end) >= item.end
                || !super::list::separate(key, label)
                || !quoted(key, &option.key)
                || option.key.is_empty()
                || !quoted(label, &option.label)
                || !super::has_label(&option.label)
                || !keys.insert(&option.key)
            {
                return false;
            }
            end = item.end;
            bytes += option.key.len() + option.label.len();
        }
        // 按原序核实每一处初值。消费同一候选两次或引用候选外的键均失败。
        end = initial.start;
        for selection in &state.initial {
            let span = &selection.span;
            let located = if radio {
                span == initial
            } else {
                inside(initial, span) && end < span.start && span.end < initial.end
            };
            if !located || !quoted(span, &selection.key) || !keys.remove(&selection.key) {
                return false;
            }
            end = span.end;
            bytes += selection.key.len();
        }
        bytes <= 49_152
    }

    pub(super) fn valid_number(&self, state: &NumberInput) -> bool {
        let ty = &state.type_span;
        let initial = &state.initial_span;
        let core = &state.core_span;
        // 联合类型可带前导 |。保留另一侧的 |null 或 null| 所需空间。
        let decimal = &state.decimal_span;
        self.valid_initializer(
            &state.span,
            &state.import_span,
            &state.binding_span,
            &state.setter_span,
            initial,
        ) && state.span.start < ty.start
            && inside(&state.span, ty)
            && inside(ty, decimal)
            && (ty.end - decimal.end >= 5
                || (decimal.end == ty.end && decimal.start - ty.start >= 5))
            && ty.end < initial.start
            && initial.end - initial.start == 4
            && self.valid_core_control(
                &state.input,
                &state.import_span,
                core,
                &state.core_digest,
                "number",
            )
    }

    pub(super) fn valid_picker(&self, state: &PickerInput) -> bool {
        let setup = &self.page.setup_span;
        let p = &state.parse;
        let via = &p.via[0];
        let source = &via.module_span;
        let (name, valid) = match p.name {
            PickerType::DateOnly => (
                "DateOnly",
                state.initial == p.literal
                    && nowui_client::calendar::date(&state.initial).is_some(),
            ),
            PickerType::TimeOnly => {
                // 规范值只允许在原钟点后补零，不得把显示精度当作初值精度。
                let valid = nowui_client::calendar::clock(&state.initial).is_some()
                    && state.initial.strip_prefix(&p.literal).is_some_and(|tail| {
                        match p.literal.len() {
                            5 => tail == ":00.000000",
                            8 => tail == ".000000",
                            10..=15 => tail.bytes().all(|b| b == b'0'),
                            _ => false,
                        }
                    });
                ("TimeOnly", valid)
            }
        };
        let imported = |s: &SourceSpan| {
            self.valid_source(s)
                && s.file == source.file
                && s.end < source.start
                && (source.end <= self.page.declaration.start || self.page.span.end <= s.start)
        };
        valid
            && !via.reexport
            && imported(&via.span)
            && via.original_span.as_ref().map_or_else(
                || width(&via.span, name),
                |s| imported(s) && width(s, name) && s.end < via.span.start,
            )
            && inside(setup, &p.result_span)
            && p.result_span.end < p.span.start
            && inside(setup, &p.span)
            && inside(&p.span, &p.receiver_span)
            && p.receiver_span.start == p.span.start
            && inside(&p.span, &p.method_span)
            && p.receiver_span.end < p.method_span.start
            && width(&p.method_span, "parse")
            && p.method_span.end < p.literal_span.start
            && inside(&p.span, &p.literal_span)
            && quoted(&p.literal_span, &p.literal)
            && p.literal_span.end < p.span.end
            && p.span.end < p.guard_span.start
            && inside(setup, &p.guard_span)
            && inside(&p.guard_span, &p.guard_receiver_span)
            && p.guard_span.start < p.guard_receiver_span.start
            && p.guard_receiver_span.end < p.guard_span.end
            && p.guard_span.end < state.binding_span.start
            && self.valid_initializer(
                &state.span,
                &state.import_span,
                &state.binding_span,
                &state.setter_span,
                &state.initial_span,
            )
            && inside(&state.initial_span, &p.initial_receiver_span)
            && p.initial_receiver_span.start == state.initial_span.start
            && state.initial_span.end - p.initial_receiver_span.end >= 6
            && self.valid_core_control(
                &state.input,
                &state.import_span,
                source,
                &state.core_digest,
                "time",
            )
    }

    fn valid_core_control(
        &self,
        input: &DirectInput,
        import: &SourceSpan,
        core: &SourceSpan,
        digest: &str,
        entry: &str,
    ) -> bool {
        let page = &self.page;
        // 此处只核摘要格式。目标取实现文件时再与同版工具清单逐字核对。
        super::valid_digest(digest)
            && self.valid_source(core)
            && quoted(core, "@nowui/core")
            && core.file == import.file
            && (core.end <= page.declaration.start || page.span.end <= core.start)
            && self.sdk.references.iter().all(|r| {
                r.span.file != core.file || core.end <= r.span.start || r.span.end <= core.start
            })
            && input.import_span != *import
            && input.import_span != page.root.import_span
            && quoted(&input.import_span, &format!("{}/{entry}", self.sdk.name))
            && self.valid_editor(
                (&input.span, &input.tag_span, &input.import_span),
                (&input.label, &input.label_span),
                (&input.value_span, &input.read_span, "value={"),
                (&input.change_span, &input.handler_span),
                None,
                None,
            )
    }

    fn valid_state_input(&self, state: &StringState, input: &StateInput) -> bool {
        let update = &input.update;
        state.initial.is_empty()
            && state.initial_span.end.checked_sub(state.initial_span.start) == Some(2)
            && input.span.end <= state.text.span.start
            && self.valid_editor(
                (&input.span, &input.tag_span, &input.import_span),
                (&input.label, &input.label_span),
                (&input.value_span, &input.read_span, "value={"),
                (&input.change_span, &input.handler_span),
                None,
                None,
            )
            && inside(&input.handler_span, &input.parameter_span)
            && input.parameter_span.end < update.span.start
            && inside(&input.handler_span, &update.span)
            && update.span.end == input.handler_span.end
            && inside(&update.span, &update.setter_span)
            && update.span.start == update.setter_span.start
            && update.setter_span.end < update.argument_span.start
            && inside(&update.span, &update.argument_span)
            && update.argument_span.end < update.span.end
    }

    pub(super) fn valid_state_button<T>(&self, button: &StateButton<T>) -> bool {
        let root = &self.page.root;
        inside(&root.span, &button.span)
            && inside(&button.span, &button.tag_span)
            && self.imported(&button.span, &button.import_span)
            && button.tag_span.end < button.click_span.start
            && inside(&button.span, &button.click_span)
            && inside(&button.click_span, &button.handler_span)
            && button.click_span.start < button.handler_span.start
            && button.handler_span.end < button.click_span.end
            && button.click_span.end < button.value_span.start
            && literal(&button.span, &button.value_span, &button.value)
            && state_write(&button.handler_span, &button.update)
            && button.update.span.end == button.handler_span.end
    }
}
