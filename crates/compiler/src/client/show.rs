//! 同次首显读取只保留静态绑定。实际安装与生命周期由受信前端、宿主分别复核。
use super::{Input, inside, state::quoted};
use crate::candidate::{Approval, Candidate};
use nowui_ir::{
    SourceSpan,
    client::{ListUpdate, Show, ShowImport, ShowList, ShowQuery, ShowUpdate},
};

/// 受信构建宿主提供的原计划、批准范围与同一安装代次。
/// current 每次都须从权威来源重新读取批准和安装，无法核实时返回 None。
pub struct ShowProjection<'a> {
    pub plan: &'a [u8],
    pub scope: &'a [u8],
    pub approval: &'a Approval,
    pub generation: &'a str,
    pub current: &'a mut dyn FnMut() -> Option<(Approval, String)>,
}

fn separate(a: &SourceSpan, b: &SourceSpan) -> bool {
    a.file != b.file || a.end <= b.start || b.end <= a.start
}

fn identifier(span: &SourceSpan, name: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= name.encode_utf16().count()
}

fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit() && !b.is_ascii_uppercase(),
        })
}

impl Input {
    fn top_level(&self, span: &SourceSpan) -> bool {
        let page = &self.page;
        separate(span, &self.entry)
            && (span.file != page.span.file
                || span.end <= page.declaration.start
                || page.span.end <= span.start)
    }

    fn valid_import(&self, site: &ShowImport, name: &str) -> bool {
        let path = &site.import_span;
        let binding = &site.binding_span;
        let page = &self.page;
        let outside = |s: &SourceSpan| {
            s.file == page.span.file
                && self.valid_source(s)
                && self.top_level(s)
                && self.sdk.references.iter().all(|r| separate(s, &r.span))
        };
        outside(path)
            && outside(binding)
            && binding.end < path.start
            && quoted(path, "@project/api")
            && identifier(binding, name)
    }

    fn valid_imports<I>(&self, q: &ShowQuery<I>) -> bool {
        let r = &q.request_import;
        let op = &q.operation_import;
        self.sdk.references.iter().all(|r| self.top_level(&r.span))
            && self.valid_import(r, "request")
            && self.valid_import(op, &q.name)
            && separate(&r.binding_span, &op.binding_span)
            && (r.import_span == op.import_span
                || r.import_span.end < op.binding_span.start
                || op.import_span.end < r.binding_span.start)
    }

    fn valid_hook<I>(
        &self,
        state: &SourceSpan,
        hook: &SourceSpan,
        q: &ShowQuery<I>,
        input: &SourceSpan,
        write: &SourceSpan,
    ) -> bool {
        let p = &self.page;
        self.valid_imports(q)
            && inside(&p.setup_span, hook)
            && state.end < hook.start
            && separate(hook, &p.render_span)
            && inside(hook, &q.result_span)
            && hook.start < q.result_span.start
            && q.result_span.end < q.await_span.start
            && inside(hook, &q.await_span)
            && q.await_span.end <= write.start
            && inside(hook, write)
            && write.end < hook.end
            && request(q, input)
    }

    pub(super) fn valid_show_list(&self, show: &ShowList, approved: &Candidate<'_>) -> bool {
        let p = &self.page;
        let list = &show.list;
        let initial = &list.array_span;
        let input = &show.query.input.span;
        let setter = &show.setter_span;
        self.target == crate::candidate::Target::Web
            && *approved.target == self.target
            && approved.consumer_project_id == self.application.id
            && approved.show_list_columns(show).is_some()
            && p.path == "/"
            && list.rows.is_empty()
            && self.valid_list_read(list)
            && inside(&p.setup_span, &show.span)
            && self.imported(&show.span, &show.import_span)
            && inside(&p.setup_span, setter)
            && list.source_span.end < setter.start
            && setter.end < show.span.start
            && inside(&show.span, initial)
            && show.span.start < initial.start
            && initial.end < show.span.end
            && initial.end - initial.start >= 2
            && self.valid_hook(
                &show.span,
                &show.hook_span,
                &show.query,
                input,
                &show.update.span,
            )
            && input.end - input.start >= 2
            && list_update(&show.update)
    }

    pub(super) fn valid_show(&self, show: &Show, approved: &Candidate<'_>) -> bool {
        let p = &self.page;
        let q = &show.query;
        let u = &show.update;
        *approved.target == self.target
            && approved.consumer_project_id == self.application.id
            && approved.allows_show(show)
            && self.valid_state_read(
                &show.span,
                &show.import_span,
                &show.binding_span,
                &show.setter_span,
                (&show.initial, &show.initial_span),
                &show.text,
            )
            && separate(&self.entry, &p.span)
            && separate(&p.path_span, &p.setup_span)
            && p.setup_span.start < show.binding_span.start
            && p.root.span.start < p.root.tag_span.start
            && show.text.span.start < show.text.tag_span.start
            && show.text.expression_span.end < show.text.span.end
            && show.text.span.end < p.root.span.end
            && self.valid_hook(&show.span, &show.hook_span, q, &q.input.span, &u.span)
            && valid_input(&q.input)
            && update(u)
    }
}

fn request<I>(q: &ShowQuery<I>, input: &SourceSpan) -> bool {
    inside(&q.await_span, &q.span)
        && q.span.start - q.await_span.start >= 6
        && q.span.end == q.await_span.end
        && inside(&q.span, &q.request_span)
        && q.request_span.start == q.span.start
        && q.request_span.end < q.operation_span.start
        && inside(&q.span, &q.operation_span)
        && q.operation_span.end < input.start
        && inside(&q.span, input)
        && input.end < q.span.end
}

fn list_update(update: &ListUpdate) -> bool {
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
        && identifier(&update.member_span, "list")
        && arg.end == update.member_span.end
}

fn valid_input(input: &nowui_ir::client::ShowInput) -> bool {
    inside(&input.span, &input.name_span)
        && identifier(&input.name_span, &input.name)
        && input.span.start < input.name_span.start
        && input.name_span.end < input.value_span.start
        && inside(&input.span, &input.value_span)
        && input.value_span.end < input.span.end
        && uuid(&input.value)
        && quoted(&input.value_span, &input.value)
}

fn update(u: &ShowUpdate) -> bool {
    let expr = &u.expression_span;
    inside(&u.span, &u.setter_span)
        && u.setter_span.start == u.span.start
        && u.setter_span.end < expr.start
        && inside(&u.span, expr)
        && expr.end < u.span.end
        && inside(expr, &u.receiver_span)
        && u.receiver_span.start == expr.start
        && u.receiver_span.end < u.object_span.start
        && inside(expr, &u.object_span)
        && identifier(&u.object_span, &u.object)
        && u.object_span.end.saturating_add(2) <= u.field_span.start
        && inside(expr, &u.field_span)
        && identifier(&u.field_span, &u.field)
        && u.field_span.end.saturating_add(2) <= u.fallback_span.start
        && inside(expr, &u.fallback_span)
        && u.fallback_span.end == expr.end
        && u.fallback.is_empty()
        && quoted(&u.fallback_span, &u.fallback)
}
