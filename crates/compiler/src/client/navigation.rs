//! 核对一次点击、一个导航实参和一个目标页面的参数读取，三处必须同时存在。
use super::{Input, Page, inside, literal};

impl Input {
    pub(super) fn valid_navigation(&self, target: &Page) -> bool {
        let home = &self.page.root;
        let (Some(button), Some(parameter), Some(text)) = (
            home.button.as_deref(),
            target.parameter.as_ref(),
            target.root.reference.as_deref(),
        ) else {
            return false;
        };
        if !home.texts.is_empty()
            || !self.valid_page(target)
            || target.destination.is_some()
            || target.path == self.page.path
            || target.span.file == self.page.span.file
            || !target.root.texts.is_empty()
            || target.root.button.is_some()
        {
            return false;
        }

        let nav = &button.navigation;
        let arg = &nav.parameter;
        let click = inside(&home.span, &button.span)
            && home.tag_span.end <= button.span.start
            && self.imported(&button.span, &button.import_span)
            && inside(&button.span, &button.tag_span)
            && inside(&button.span, &button.click_span)
            && button.tag_span.end <= button.click_span.start
            && button.click_span.end <= button.value_span.start
            && literal(&button.span, &button.value_span, &button.value)
            && inside(&button.click_span, &button.handler_span)
            && super::button::valid_action(&self.page, button);

        let call = self.imported(&nav.span, &nav.import_span)
            && self.valid_source(&nav.target_import_span)
            && nav.target_import_span.file == nav.span.file
            && !self.imported(&nav.span, &nav.target_import_span)
            && inside(&nav.span, &nav.route_span)
            && nav.route_span.end <= arg.span.start
            && inside(&nav.span, &arg.span)
            && inside(&arg.span, &arg.value_span)
            && !arg.name.is_empty()
            && arg.name == parameter.name;

        let binding = match (&parameter.destructure_span, &text.receiver_span) {
            (Some(pattern), None) => {
                inside(&target.setup_span, pattern)
                    && inside(pattern, &parameter.binding_span)
                    && text.field_span == text.expression_span
            }
            (None, Some(receiver)) => {
                inside(&text.expression_span, receiver) && receiver.end <= text.field_span.start
            }
            _ => false,
        };
        let read = binding
            && inside(&target.span, &parameter.span)
            && inside(&target.setup_span, &parameter.binding_span)
            && inside(&target.root.span, &text.span)
            && target.root.tag_span.end <= text.span.start
            && self.imported(&text.span, &text.import_span)
            && inside(&text.span, &text.tag_span)
            && text.tag_span.end <= text.expression_span.start
            && inside(&text.span, &text.expression_span)
            && inside(&text.expression_span, &text.field_span);
        click && call && read
    }
}
