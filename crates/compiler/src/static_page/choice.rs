//! 选择组按原序交给 SDK。候选键只参与绑定与选值，页面只展示标签。
use super::{Error, File, browser_text, quoted};
use nowui_ir::client::{ChoiceInput, ChoiceKind};

pub(super) fn browser<'a>(state: &'a ChoiceInput, files: &mut Vec<File>) -> Result<(), Error<'a>> {
    let input = &state.input;
    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useState } from "react"
import Choices from "./Choices"

const type = "#,
    );
    let kind = match input.kind {
        ChoiceKind::Radio => "radio",
        ChoiceKind::Checkbox => "checkbox",
    };
    js.mark("input", &input.tag_span, &quoted(kind));
    js.contents.push_str("\nconst label = ");
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str("\nconst options = [\n");
    for option in &input.options {
        js.contents.push_str("  { key: ");
        js.mark("optionKey", &option.key_span, &quoted(&option.key));
        js.contents.push_str(", label: ");
        js.mark(
            "optionLabel",
            &option.label_span,
            &browser_text(&option.label, &option.label_span)?,
        );
        js.contents.push_str(" },\n");
    }
    js.contents
        .push_str("]\n\nexport default function Editor() {\n  const [value, setValue] = ");
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    if state.initial.is_empty() {
        js.mark("initial", &state.initial_span, "[]");
    } else {
        let multiple = input.kind == ChoiceKind::Checkbox;
        if multiple {
            js.contents.push('[');
        }
        for (index, item) in state.initial.iter().enumerate() {
            if index != 0 {
                js.contents.push_str(", ");
            }
            js.mark("initial", &item.span, &quoted(&item.key));
        }
        if multiple {
            js.contents.push(']');
        }
    }
    js.contents
        .push_str(")\n  return <Choices type={type} accessibilityLabel={label}");
    if let Some(disabled) = &input.disabled {
        js.contents.push_str(" disabled={");
        js.mark(
            "disabled",
            &disabled.value_span,
            &disabled.value.to_string(),
        );
        js.contents.push('}');
    }
    js.contents.push_str("\n    value={");
    js.mark("read", &input.read_span, "value");
    js.contents.push_str("} options={");
    js.mark("options", &input.options_span, "options");
    js.contents.push_str("} onChange={");
    js.mark("event", &input.handler_span, "setValue");
    js.contents.push_str("} />\n}\n");
    files.extend([
        super::state::editor_page(),
        js,
        File::new(
            "app/Choices.jsx",
            include_str!("../../templates/browser/Choices.jsx"),
        ),
        File::new(
            "app/ui/selection.mjs",
            include_str!("../../../../packages/ui/selection.mjs"),
        ),
    ]);
    Ok(())
}
