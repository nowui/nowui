//! 同次前端已核实各处符号。重读时区分声明顺序、属性顺序与真正的写入顺序。
use super::{
    Input, has_label, inside,
    list::separate,
    literal,
    state::{boolean, quoted, state_write},
};
use nowui_ir::{
    SourceSpan,
    client::{Dialog, DialogAction, DialogPanel},
};

fn disjoint(mut ranges: [(u32, u32); 4]) -> bool {
    ranges.sort_unstable();
    ranges.windows(2).all(|pair| pair[0].1 <= pair[1].0)
}

fn binding(attr: &SourceSpan, id: &SourceSpan, prefix: &str) -> bool {
    inside(attr, id) && id.start - attr.start >= prefix.len() as u32 && id.end < attr.end
}

fn decision(action: &DialogAction, setup: &SourceSpan, render: &SourceSpan) -> bool {
    let decl = &action.declaration_span;
    let name = &action.name_span;
    let close = &action.close;
    inside(setup, decl)
        && decl.end <= render.start
        && inside(decl, name)
        && decl.start < name.start
        && name.end < close.span.start
        && state_write(decl, close)
        && close.span.end < decl.end
        && !close.value
        && boolean(&close.value_span, false)
}

fn attributes(panel: &DialogPanel) -> bool {
    let open = &panel.open_span;
    let title = &panel.title_span;
    let yes = &panel.confirm;
    let no = &panel.cancel;
    let title_start = title.start.saturating_sub("title=".len() as u32);
    [open, title, &yes.span, &no.span].iter().all(|at| {
        inside(&panel.span, at) && panel.tag_span.end < at.start && at.end < panel.text.span.start
    }) && panel.tag_span.end < title_start
        && has_label(&panel.title)
        && quoted(title, &panel.title)
        && binding(open, &panel.read_span, "open={")
        && binding(&yes.span, &yes.handler_span, "onConfirm={")
        && binding(&no.span, &no.handler_span, "onCancel={")
        && disjoint([
            (open.start, open.end),
            (title_start, title.end),
            (yes.span.start, yes.span.end),
            (no.span.start, no.span.end),
        ])
}

impl Input {
    pub(super) fn valid_dialog(&self, dialog: &Dialog) -> bool {
        let p = &self.page;
        let open = &dialog.open;
        let result = &dialog.result;
        let button = &dialog.button;
        let text = &dialog.text;
        let panel = &dialog.panel;
        let body = &panel.text;
        let yes = &panel.confirm;
        let no = &panel.cancel;
        let Some(update) = &yes.update else {
            return false;
        };
        let states = !open.initial
            && boolean(&open.initial_span, false)
            && self.valid_initializer(
                &open.span,
                &open.import_span,
                &open.binding_span,
                &open.setter_span,
                &open.initial_span,
            )
            && self.valid_state_read(
                &result.span,
                &result.import_span,
                &result.binding_span,
                &result.setter_span,
                (&result.initial, &result.initial_span),
                text,
            )
            && [
                &open.import_span,
                &result.import_span,
                &button.import_span,
                &text.import_span,
            ]
            .iter()
            .all(|s| separate(s, &p.span));
        let actions = decision(yes, &p.setup_span, &p.render_span)
            && decision(no, &p.setup_span, &p.render_span)
            && no.update.is_none()
            && state_write(&yes.declaration_span, update)
            && yes.name_span.end < update.span.start
            && update.span.end < yes.close.span.start
            && quoted(&update.value_span, &update.value)
            && disjoint([
                (open.binding_span.start, open.span.end),
                (result.binding_span.start, result.span.end),
                (yes.declaration_span.start, yes.declaration_span.end),
                (no.declaration_span.start, no.declaration_span.end),
            ]);
        states
            && actions
            && p.root.tag_span.end < button.span.start
            && self.valid_state_button(button)
            && button.update.value
            && boolean(&button.update.value_span, true)
            && button.span.end <= text.span.start
            && text.span.end <= panel.span.start
            && self.component_tag(
                &p.root.span,
                &panel.span,
                &panel.tag_span,
                &panel.import_span,
            )
            && attributes(panel)
            && self.component_tag(&panel.span, &body.span, &body.tag_span, &body.import_span)
            && body.tag_span.end < body.value_span.start
            && literal(&body.span, &body.value_span, &body.value)
    }
}
