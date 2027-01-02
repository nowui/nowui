//! 同一字段的两次读取分属草稿和提交参数。正文读取仍由外层状态核对。
use super::{
    Input, has_label, inside,
    list::row_property,
    literal,
    state::{boolean, member_read, member_update, quoted},
    width,
};
use nowui_ir::{
    SourceSpan,
    client::{FormBranches, FormEditor, FormSubmitter, StateForm, StringState},
};

// 属性可换序。原值前要留出属性名和赋值符号，不能与另一个属性或直接子项重叠。
fn attributes<const N: usize>(
    tag: &SourceSpan,
    child: &SourceSpan,
    mut props: [(&SourceSpan, &str); N],
) -> bool {
    props.sort_unstable_by_key(|(span, _)| span.start);
    // 标签名后需要分隔。前一属性的右引号可紧接后一属性。
    let mut end = tag.end.saturating_add(1);
    for (span, prefix) in props {
        if span.file != tag.file || end > span.start.saturating_sub(prefix.len() as u32) {
            return false;
        }
        end = span.end;
    }
    end < child.start
}

fn conditional(form: &StateForm, branches: &FormBranches) -> bool {
    let update = &form.update;
    let arg = &update.argument_span;
    let yes = &branches.when_true;
    let no = &branches.when_false;
    member_read(update, &form.name)
        && inside(arg, &yes.value_span)
        && inside(arg, &no.value_span)
        && update.member_span.end < yes.value_span.start
        && yes.value_span.end < no.value_span.start
        && no.value_span.end == arg.end
        && quoted(&yes.value_span, &yes.value)
        && quoted(&no.value_span, &no.value)
}

impl Input {
    fn valid_submitter(&self, form: &StateForm, submitter: &FormSubmitter) -> bool {
        let column = &submitter.column;
        let button = &submitter.button;
        form.draft_span.end < column.span.start
            && self.component_tag(
                &form.callback_span,
                &column.span,
                &column.tag_span,
                &column.import_span,
            )
            && column.tag_span.end < form.item.span.start
            && form.item.span.end <= button.span.start
            && self.component_tag(
                &column.span,
                &button.span,
                &button.tag_span,
                &button.import_span,
            )
            && button.span.end < column.span.end
            && attributes(
                &button.tag_span,
                &button.value_span,
                [(&button.type_span, "type=")],
            )
            && quoted(&button.type_span, "submit")
            && has_label(&button.value)
            && literal(&button.span, &button.value_span, &button.value)
            && button.value_span.end < button.span.end
    }

    pub(super) fn valid_form(&self, state: &StringState, form: &StateForm) -> bool {
        let root = &self.page.root;
        let item = &form.item;
        let input = match form.editor() {
            Some(FormEditor::Input(input, value))
                if !value.contains(['\r', '\n'])
                    && quoted(&form.value_span, value)
                    && member_update(&form.update, &form.name) =>
            {
                input
            }
            Some(FormEditor::Switch(control, value, branches))
                if boolean(&form.value_span, value) && conditional(form, branches) =>
            {
                control
            }
            _ => return false,
        };
        self.component_tag(&root.span, &form.span, &form.tag_span, &form.import_span)
            && root.tag_span.end < form.span.start
            && form.span.end <= state.text.span.start
            && attributes(
                &form.tag_span,
                &form.callback_span,
                [
                    (&form.initial_span, "initialValues={"),
                    (&form.submit_span, "onSubmit={"),
                ],
            )
            && has_label(&form.name)
            && form.name != "__proto__"
            && row_property(
                &form.initial_span,
                &form.name,
                &form.name_span,
                &form.value_span,
            )
            && inside(&form.submit_span, &form.parameter_span)
            && form.parameter_span.end < form.update.span.start
            && inside(&form.submit_span, &form.update.span)
            && form.update.span.end == form.submit_span.end
            && inside(&form.span, &form.callback_span)
            && form.callback_span.end < form.span.end
            && inside(&form.callback_span, &form.draft_span)
            && form.draft_span.end < item.span.start
            && form
                .submitter
                .as_deref()
                .is_none_or(|s| self.valid_submitter(form, s))
            && self.component_tag(
                &form.callback_span,
                &item.span,
                &item.tag_span,
                &item.import_span,
            )
            && attributes(
                &item.tag_span,
                &input.span,
                [(&item.field_span, "field={"), (&item.label_span, "label=")],
            )
            && inside(&item.field_span, &item.receiver_span)
            && item.receiver_span.start == item.field_span.start
            && item
                .member_span
                .start
                .saturating_sub(item.receiver_span.end)
                >= ".fields.".len() as u32
            && inside(&item.field_span, &item.member_span)
            && width(&item.member_span, &form.name)
            && item.member_span.end == item.field_span.end
            && has_label(&item.label)
            && quoted(&item.label_span, &item.label)
            && self.component_tag(&item.span, &input.span, &input.tag_span, &input.import_span)
            && input.tag_span.end < input.span.end
            && input.span.end < item.span.end
    }
}
