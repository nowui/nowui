//! 核对同页初始化、正文读取和唯一更新方式的顺序与来源。
use super::{Input, inside, literal};
use nowui_ir::{
    SourceSpan,
    client::{StateButton, StateInput, StateText, StringState},
};

// 允许字符串转义，源码中的引号及原文不可短于其解码结果。
pub(super) fn quoted(span: &SourceSpan, value: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= 2 + value.encode_utf16().count()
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
        ) && match (&state.button, &state.input) {
            (Some(button), None) => self.valid_state_button(state, button),
            (None, Some(editor)) => self.valid_state_input(state, editor),
            _ => false,
        }
    }

    fn valid_state_input(&self, state: &StringState, input: &StateInput) -> bool {
        let root = &self.page.root;
        let update = &input.update;
        let attribute = |span: &SourceSpan| {
            inside(&input.span, span)
                && input.tag_span.end < span.start
                && span.end < input.span.end
        };
        let label = &input.label_span;
        // label_span 只含字符串原值，前面还须容纳属性名与等号。
        let label_start = label
            .start
            .saturating_sub("accessibilityLabel=".len() as u32);
        let prop = |span: &SourceSpan, inner: &SourceSpan| {
            attribute(span)
                && (span.end <= label_start || label.end <= span.start)
                && inside(span, inner)
                && span.start < inner.start
                && inner.end < span.end
        };
        state.initial.is_empty()
            && state.initial_span.end.checked_sub(state.initial_span.start) == Some(2)
            && root.tag_span.end < input.span.start
            && input.span.end <= state.text.span.start
            && inside(&root.span, &input.span)
            && inside(&input.span, &input.tag_span)
            && input.span.start < input.tag_span.start
            && self.imported(&input.span, &input.import_span)
            && attribute(label)
            && input.tag_span.end < label_start
            && input
                .label
                .chars()
                .any(|c| !c.is_whitespace() && c != '\u{feff}')
            && quoted(label, &input.label)
            && prop(&input.value_span, &input.read_span)
            && prop(&input.change_span, &input.handler_span)
            && (input.value_span.end <= input.change_span.start
                || input.change_span.end <= input.value_span.start)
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
