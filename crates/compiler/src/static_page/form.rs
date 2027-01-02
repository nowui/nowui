//! 唯一字段由 Form 托管。页面状态只接收提交快照，不保存编辑中的草稿。
use super::{Error, File, browser_text, quoted};
use nowui_ir::client::{FormEditor, StateForm, StringState};

pub(super) fn browser<'a>(
    state: &'a StringState,
    form: &'a StateForm,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let item = &form.item;
    let submitter = form.submitter.as_deref();
    let update = &form.update;
    let initial = browser_text(&state.initial, &state.initial_span)?;
    let (input, value, branches, mount) = match form.editor() {
        Some(FormEditor::Input(input, draft)) => (
            input,
            browser_text(draft, &form.value_span)?,
            None,
            "mountTextForm",
        ),
        Some(FormEditor::Switch(input, checked, branches)) => (
            input,
            checked.to_string(),
            Some(branches),
            "mountSwitchForm",
        ),
        None => {
            return Err(Error {
                span: &form.tag_span,
                reason: "浏览器表单需要单个已绑定的编辑器",
            });
        }
    };
    let label = browser_text(&item.label, &item.label_span)?;
    let key = quoted(&form.name);

    files.extend([
        super::state::editor_page(),
        File::new(
            "app/ui/form.mjs",
            include_str!("../../../../packages/ui/form.mjs"),
        ),
        File::new(
            "app/ui/editor.mjs",
            include_str!("../../../../packages/ui/editor.mjs"),
        ),
        File::new(
            "app/ui/number.mjs",
            include_str!("../../../../packages/ui/number.mjs"),
        ),
        File::new(
            "app/web/form.mjs",
            include_str!("../../../../packages/web/form.mjs"),
        ),
    ]);
    let mut js = File::new(
        "app/Editor.jsx",
        format!(
            r#""use client"
import {{ useLayoutEffect, useRef, useState }} from "react"
import {{ {mount} }} from "./web/form.mjs"

const name = "#
        ),
    );
    js.mark("fieldName", &form.name_span, &key);
    js.contents.push_str("\nconst original = ");
    js.mark("fieldInitial", &form.value_span, &value);
    js.contents
        .push_str("\n\nexport default function Editor() {\n  const [shown, setShown] = ");
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    js.mark("initial", &state.initial_span, &initial);
    js.contents.push_str(&format!(
        r#")
  const field = useRef(null)
  const submitter = useRef(null)
  useLayoutEffect(() => {{
    const lifetime = new AbortController()
    {mount}(field.current, submitter.current, lifetime.signal, name, original,
      "#,
    ));
    js.mark("parameter", &form.parameter_span, "values");
    js.contents.push_str(" => ");
    js.mark("update", &update.setter_span, "setShown");
    js.contents.push('(');
    js.mark("receiver", &update.receiver_span, "values");
    js.contents.push('[');
    js.mark("argument", &update.member_span, &key);
    js.contents.push(']');
    if let Some(branches) = branches {
        // 两支仅在提交后写入文本节点，可保留回车。同文也分别标出原字符串。
        for (op, role, branch) in [
            (" ? ", "whenTrue", &branches.when_true),
            (" : ", "whenFalse", &branches.when_false),
        ] {
            if branch.value.contains('\0') {
                return Err(Error {
                    span: &branch.value_span,
                    reason: "状态页不能保留空字符",
                });
            }
            js.contents.push_str(op);
            js.mark(role, &branch.value_span, &quoted(&branch.value));
        }
    }
    js.contents.push(')');
    if branches.is_none() && submitter.is_some() {
        js.contents.push_str(", true");
    }
    js.contents.push_str(
        r#")
    return () => lifetime.abort()
  }, [])
  return <>
    <"#,
    );
    js.mark("form", &form.tag_span, "form");
    if let Some(action) = submitter {
        js.contents.push_str(" className=\"");
        js.mark("column", &action.column.tag_span, "column");
        js.contents.push('"');
    }
    js.contents.push_str(">\n      <");
    js.mark("item", &item.tag_span, "label");
    js.contents.push_str("><span className=\"leaf\">{");
    js.mark("label", &item.label_span, &label);
    js.contents.push_str("}</span><");
    js.mark("input", &input.tag_span, "input");
    // 开关与按钮都等宿主接管。文本框仍允许提前输入，保留原节点和选区。
    js.contents.push_str(if branches.is_some() {
        " type=\"checkbox\" role=\"switch\" ref={field} defaultChecked={original} disabled"
    } else {
        " type=\"text\" ref={field} defaultValue={original}"
    });
    js.contents.push_str(" /></label>\n      <");
    if let Some(action) = submitter {
        let b = &action.button;
        let caption = browser_text(&b.value, &b.value_span)?;
        js.mark("button", &b.tag_span, "button");
        js.contents.push_str(" ref={submitter} type=");
        js.mark("submitType", &b.type_span, "\"submit\"");
        js.contents.push_str(" disabled className=\"leaf\">{");
        js.mark("text", &b.value_span, &caption);
        js.contents.push_str("}</button>");
    } else {
        js.contents
            .push_str("button ref={submitter} type=\"submit\" hidden disabled />");
    }
    js.contents
        .push_str("\n    </form>\n    <span className=\"leaf\">{");
    js.mark("read", &state.text.expression_span, "shown");
    js.contents.push_str("}</span>\n  </>\n}");
    files.push(js);
    Ok(())
}
