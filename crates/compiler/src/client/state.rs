//! 核对同页初始化、正文读取和唯一更新方式的顺序与来源。
use super::{Input, inside, literal, width};
use nowui_ir::{
    SourceSpan,
    client::{MemberUpdate, NumberInput, StateButton, StateInput, StateText, StringState},
};

// 允许字符串转义，源码中的引号及原文不可短于其解码结果。
pub(super) fn quoted(span: &SourceSpan, value: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= 2 + value.encode_utf16().count()
}

pub(super) fn member_update(update: &MemberUpdate, name: &str) -> bool {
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
        && arg.end == update.member_span.end
}

impl Input {
    pub(super) fn valid_state_read(
        &self,
        span: &SourceSpan,
        import: &SourceSpan,
        binding: &SourceSpan,
        setter: &SourceSpan,
        (value, initial): (&str, &SourceSpan),
        text: &StateText,
    ) -> bool {
        let p = &self.page;
        let root = &p.root;
        let init = inside(&p.setup_span, binding)
            && inside(&p.setup_span, setter)
            && inside(&p.setup_span, span)
            && self.imported(span, import)
            && binding.end < setter.start
            && setter.end < span.start
            && span.end <= p.render_span.start
            && inside(span, initial)
            && span.start < initial.start
            && initial.end < span.end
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
            (Some(button), None, None) => self.valid_state_button(state, button),
            (None, Some(editor), None) => self.valid_state_input(state, editor),
            (None, None, Some(form)) => self.valid_form(state, form),
            _ => false,
        }
    }

    // 两种编辑器使用相同的命名、读取与事件属性。属性可以换序，不能重叠。
    fn valid_editor(
        &self,
        (element, tag, import): (&SourceSpan, &SourceSpan, &SourceSpan),
        (name, label): (&str, &SourceSpan),
        (value, read): (&SourceSpan, &SourceSpan),
        (change, handler): (&SourceSpan, &SourceSpan),
    ) -> bool {
        let root = &self.page.root;
        let attribute = |span: &SourceSpan| {
            inside(element, span) && tag.end < span.start && span.end < element.end
        };
        let label_start = label
            .start
            .saturating_sub("accessibilityLabel=".len() as u32);
        let prop = |span: &SourceSpan, inner: &SourceSpan, prefix: &str| {
            attribute(span)
                && (span.end <= label_start || label.end <= span.start)
                && inside(span, inner)
                && inner.start - span.start >= prefix.len() as u32
                && inner.end < span.end
        };
        root.tag_span.end < element.start
            && inside(&root.span, element)
            && inside(element, tag)
            && element.start < tag.start
            && self.imported(element, import)
            && attribute(label)
            && tag.end < label_start
            && super::has_label(name)
            && quoted(label, name)
            && prop(value, read, "value={")
            && prop(change, handler, "onChange={")
            && (value.end <= change.start || change.end <= value.start)
    }

    pub(super) fn valid_number(&self, state: &NumberInput) -> bool {
        let page = &self.page;
        let input = &state.input;
        let ty = &state.type_span;
        let initial = &state.initial_span;
        let core = &state.core_span;
        // 联合类型可带前导 |。保留另一侧的 |null 或 null| 所需空间。
        let decimal = &state.decimal_span;
        inside(&page.setup_span, &state.binding_span)
            && inside(&page.setup_span, &state.setter_span)
            && inside(&page.setup_span, &state.span)
            && state.binding_span.end < state.setter_span.start
            && state.setter_span.end < state.span.start
            && state.span.end <= page.render_span.start
            && self.imported(&state.span, &state.import_span)
            && state.span.start < ty.start
            && inside(&state.span, ty)
            && inside(ty, decimal)
            && (ty.end - decimal.end >= 5
                || (decimal.end == ty.end && decimal.start - ty.start >= 5))
            && ty.end < initial.start
            && inside(&state.span, initial)
            && initial.end - initial.start == 4
            && initial.end < state.span.end
            // 此处只核摘要格式。目标取实现文件时再与同版工具清单逐字核对。
            && super::valid_digest(&state.core_digest)
            && self.valid_source(core)
            && quoted(core, "@nowui/core")
            && core.file == state.span.file
            && (core.end <= page.declaration.start || page.span.end <= core.start)
            && self.sdk.references.iter().all(|r| {
                r.span.file != core.file || core.end <= r.span.start || r.span.end <= core.start
            })
            && input.import_span != state.import_span
            && input.import_span != page.root.import_span
            && quoted(&input.import_span, &format!("{}/number", self.sdk.name))
            && self.valid_editor(
                (&input.span, &input.tag_span, &input.import_span),
                (&input.label, &input.label_span),
                (&input.value_span, &input.read_span),
                (&input.change_span, &input.handler_span),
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
                (&input.value_span, &input.read_span),
                (&input.change_span, &input.handler_span),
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

    fn valid_state_button(&self, state: &StringState, button: &StateButton) -> bool {
        let root = &self.page.root;
        let text = &state.text;
        let update = &button.update;
        let click = text.span.end <= button.span.start
            && inside(&root.span, &button.span)
            && inside(&button.span, &button.tag_span)
            && self.imported(&button.span, &button.import_span)
            && button.tag_span.end < button.click_span.start
            && inside(&button.span, &button.click_span)
            && inside(&button.click_span, &button.handler_span)
            && button.click_span.start < button.handler_span.start
            && button.handler_span.end < button.click_span.end
            && button.click_span.end < button.value_span.start
            && literal(&button.span, &button.value_span, &button.value);
        let write = inside(&button.handler_span, &update.span)
            && update.span.end == button.handler_span.end
            && update.span.start > button.handler_span.start
            && inside(&update.span, &update.setter_span)
            && update.span.start == update.setter_span.start
            && update.setter_span.end < update.value_span.start
            && inside(&update.span, &update.value_span)
            && update.value_span.end < update.span.end
            && quoted(&update.value_span, &update.value);
        click && write
    }
}
