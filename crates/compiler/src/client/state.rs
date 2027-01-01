//! 核对同页初始化、正文读取和唯一点击更新的顺序与来源。
use super::{Input, inside, literal};
use nowui_ir::{SourceSpan, client::StringState};

// 允许字符串转义，源码中的引号及原文不可短于其解码结果。
fn quoted(span: &SourceSpan, value: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= 2 + value.encode_utf16().count()
}

impl Input {
    pub(super) fn valid_state(&self, state: &StringState) -> bool {
        let p = &self.page;
        let root = &p.root;
        let text = &state.text;
        let button = &state.button;
        let update = &button.update;
        let init = inside(&p.setup_span, &state.binding_span)
            && inside(&p.setup_span, &state.setter_span)
            && inside(&p.setup_span, &state.span)
            && self.imported(&state.span, &state.import_span)
            && state.binding_span.end < state.setter_span.start
            && state.setter_span.end < state.span.start
            && state.span.end <= p.render_span.start
            && inside(&state.span, &state.initial_span)
            && state.span.start < state.initial_span.start
            && state.initial_span.end < state.span.end
            && quoted(&state.initial_span, &state.initial);
        let read = root.tag_span.end < text.span.start
            && inside(&root.span, &text.span)
            && inside(&text.span, &text.tag_span)
            && self.imported(&text.span, &text.import_span)
            && text.tag_span.end < text.expression_span.start
            && inside(&text.span, &text.expression_span);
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
        init && read && click && write
    }
}
