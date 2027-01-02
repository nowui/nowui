//! 同一对页面必须同时具备打开和参数读取。等待结果时还要核对守卫、回填与交付。
use super::{Input, Page, has_label, inside, list::separate, literal, state, width};
use nowui_ir::{
    SourceSpan,
    client::{Button, FinishButton, Parameter, RouteAction, RouteResult, StringState},
};

fn action(page: &Page, decl: &SourceSpan, name: &SourceSpan) -> bool {
    inside(&page.setup_span, decl) && inside(decl, name) && decl.end < page.render_span.start
}

impl Input {
    pub(super) fn valid_navigation(&self, target: &Page) -> bool {
        let home = &self.page.root;
        let Some(parameter) = &target.parameter else {
            return false;
        };
        if !self.valid_page(target)
            || target.destination.is_some()
            || target.path == self.page.path
            || target.span.file == self.page.span.file
            || !inside(&target.span, &parameter.span)
            || !inside(&target.setup_span, &parameter.binding_span)
        {
            return false;
        }

        // 两页的内容都已核对互斥，依据目标结果声明配对，不按字段名猜测用途。
        let (button, element, read) = if let Some(result) = &target.result {
            let (Some(state), Some(done)) = (&home.state, &target.root.finish) else {
                return false;
            };
            let Some(route) = &state.route_action else {
                return false;
            };
            if !self.waiting(state, route, result)
                || !self.finishing(target, parameter, result, done)
            {
                return false;
            }
            let label = &done.label;
            (
                &route.button,
                (&done.span, &done.tag_span, &done.import_span),
                (
                    &label.expression_span,
                    &label.receiver_span,
                    &label.field_span,
                ),
            )
        } else {
            let (Some(button), Some(text)) = (home.button.as_deref(), &target.root.reference)
            else {
                return false;
            };
            if !super::button::valid_action(&self.page, button) {
                return false;
            }
            (
                button,
                (&text.span, &text.tag_span, &text.import_span),
                (&text.expression_span, &text.receiver_span, &text.field_span),
            )
        };
        let (span, tag, import) = element;
        let (expression, receiver, field) = read;
        let binding = match (&parameter.destructure_span, receiver) {
            (Some(pattern), None) => {
                inside(&target.setup_span, pattern)
                    && inside(pattern, &parameter.binding_span)
                    && field == expression
            }
            (None, Some(receiver)) => inside(expression, receiver) && receiver.end <= field.start,
            _ => false,
        };
        binding
            && inside(&target.root.span, span)
            && target.root.tag_span.end <= span.start
            && self.imported(span, import)
            && inside(span, tag)
            && tag.end <= expression.start
            && inside(span, expression)
            && inside(expression, field)
            && self.valid_open(button, parameter)
    }

    fn valid_open(&self, button: &Button, parameter: &Parameter) -> bool {
        let home = &self.page.root;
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
            && inside(&button.click_span, &button.handler_span);

        click
            && self.imported(&nav.span, &nav.import_span)
            && self.valid_source(&nav.target_import_span)
            && nav.target_import_span.file == nav.span.file
            && !self.imported(&nav.span, &nav.target_import_span)
            && inside(&nav.span, &nav.route_span)
            && nav.route_span.end <= arg.span.start
            && inside(&nav.span, &arg.span)
            && inside(&arg.span, &arg.value_span)
            && !arg.name.is_empty()
            && arg.name == parameter.name
    }

    fn waiting(&self, state: &StringState, route: &RouteAction, result: &RouteResult) -> bool {
        let button = &route.button;
        let nav = &button.navigation;
        let update = &route.update;
        let init = state.form.is_none()
            && state.input.is_none()
            && state.button.is_none()
            && button.named.is_none()
            && self.valid_state_read(
                &state.span,
                &state.import_span,
                &state.binding_span,
                &state.setter_span,
                (&state.initial, &state.initial_span),
                &state.text,
            )
            && button.span.end <= state.text.span.start;
        let wait = action(&self.page, &route.action_span, &route.action_name_span)
            && (state.span.end < route.action_span.start
                || route.action_span.end < state.binding_span.start)
            && inside(&route.action_span, &route.binding_span)
            && route.action_name_span.end < route.binding_span.start
            && route.binding_span.end < route.await_span.start
            && inside(&route.action_span, &route.await_span)
            && inside(&route.await_span, &nav.span)
            && route.await_span.start < nav.span.start
            && route.await_span.end == nav.span.end
            && state::quoted(&nav.parameter.value_span, &nav.parameter.value)
            && has_label(&nav.parameter.value);
        let guard = inside(&route.action_span, &route.guard_span)
            && route.await_span.end < route.guard_span.start
            && inside(&route.guard_span, &route.guard_receiver_span)
            && route.guard_span.start == route.guard_receiver_span.start
            && inside(&route.guard_span, &route.outcome_span)
            && width(&route.outcome_span, "outcome")
            && route.guard_receiver_span.end < route.outcome_span.start
            && route.outcome_span.end < route.confirmed_span.start
            && inside(&route.guard_span, &route.confirmed_span)
            && route.guard_span.end == route.confirmed_span.end
            && state::quoted(&route.confirmed_span, "confirmed");
        init && wait
            && guard
            && route.guard_span.end < update.span.start
            && inside(&route.action_span, &update.span)
            && state::member_read(update, "value")
            && update.member_span.end < route.field_span.start
            && inside(&update.argument_span, &route.field_span)
            && update.argument_span.end == route.field_span.end
            && width(&route.field_span, &result.name)
    }

    fn finishing(
        &self,
        target: &Page,
        parameter: &Parameter,
        result: &RouteResult,
        finish: &FinishButton,
    ) -> bool {
        let call = &finish.call;
        let arg = &call.argument;
        // 声明和读取可分别转义，只有声明处保留了原标记。
        let token = result.raw_name.as_deref().unwrap_or(&result.name);
        !result.name.is_empty()
            && result.name == arg.name
            && inside(&target.span, &result.span)
            && result.span.end < target.setup_span.start
            && parameter.span.end < target.setup_span.start
            && separate(&parameter.span, &result.span)
            && separate(&target.path_span, &result.span)
            && inside(&result.span, &result.name_span)
            && result.name_span.start == result.span.start
            && result.name_span.end < result.span.end
            && (result.name_span.end - result.name_span.start) as usize
                == token.encode_utf16().count()
            && width(&result.name_span, &result.name)
            && action(target, &finish.action_span, &finish.action_name_span)
            && parameter.binding_span.end < finish.action_span.start
            && inside(&finish.action_span, &call.span)
            && finish.action_name_span.end < call.span.start
            && self.imported(&call.span, &call.import_span)
            && inside(&call.span, &arg.span)
            && inside(&arg.span, &arg.value_span)
            && arg.value_span.start > arg.span.start
            && arg.value_span.end == arg.span.end
            && state::quoted(&arg.value_span, &arg.value)
            && inside(&finish.span, &finish.click_span)
            && inside(&finish.click_span, &finish.handler_span)
            && finish.tag_span.end <= finish.click_span.start
            && finish.click_span.end < finish.label.expression_span.start
    }
}
