//! 核对同页初始化、正文读取和唯一点击更新的顺序与来源。
use super::{Input, inside, literal};
use nowui_ir::{
    SourceSpan,
    client::{StateText, StringState},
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
        let root = &self.page.root;
        let text = &state.text;
        let button = &state.button;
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
        self.valid_state_read(
            &state.span,
            &state.import_span,
            &state.binding_span,
            &state.setter_span,
            (&state.initial, &state.initial_span),
            text,
        ) && click
            && write
    }
}
