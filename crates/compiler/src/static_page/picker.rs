//! 独立日期和时间选择器共用一个弹窗，只有确认时才更新页面状态。
use super::{Binding, File, Plan, Project, Target, core_modules, editor_page, quoted, render};
use crate::{Failure, client::CheckedPlan};
use nowui_ir::client::{PickerInput, PickerType};

/// 用同次构建的 Core 清单、time.js 和 parse.js 生成独立 Web 选择器。
pub fn generate_picker(
    plan: &CheckedPlan,
    palette: &[u8],
    manifest: &[u8],
    time: Vec<u8>,
    parse: Vec<u8>,
) -> Result<Project, Failure> {
    let invalid = || Failure::tool("需要 Web 选择器页面");
    let Plan::WebDocument { document, .. } = plan.plan() else {
        return Err(invalid());
    };
    let field = document.body.picker_input.as_ref().ok_or_else(invalid)?;
    let [time, parse] = core_modules(&field.core_digest, manifest, "dist/time.js", time, parse)?;
    render(
        plan,
        Target::Browser,
        palette,
        Some(Binding::Picker { time, parse }),
    )
    .map_err(Into::into)
}

pub(super) fn browser(
    route: &str,
    state: &PickerInput,
    time: &str,
    parse: &str,
    files: &mut Vec<File>,
) {
    let input = &state.input;
    let clock = matches!(state.parse.name, PickerType::TimeOnly);
    editor_page(route, files);
    files.extend([
        File::new("app/core/dist/time.js", time),
        File::new("app/core/dist/parse.js", parse),
        File::new(
            "app/ui/time.mjs",
            include_str!("../../../../packages/ui/time.mjs"),
        ),
        File::new(
            "app/ui/dialog.mjs",
            include_str!("../../../../packages/ui/dialog.mjs"),
        ),
        File::new(
            "app/web/dialog.mjs",
            include_str!("../../../../packages/web/dialog.mjs"),
        ),
        File::new(
            "app/web/picker.mjs",
            include_str!("../../../../packages/web/picker.mjs"),
        ),
    ]);
    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useLayoutEffect, useRef, useState } from "react"
import * as core from "./core/dist/time.js"
import { webDialogWindow } from "./web/dialog.mjs"
import { bindPicker } from "./web/picker.mjs"

const label = "#,
    );
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str(if clock {
        "\nconst parsed = core.TimeOnly.parse("
    } else {
        "\nconst parsed = core.DateOnly.parse("
    });
    js.mark(
        "literal",
        &state.parse.literal_span,
        &quoted(&state.parse.literal),
    );
    js.contents
        .push_str(")\nif (!parsed.ok || parsed.value.toString() !== ");
    js.mark("initial", &state.initial_span, &quoted(&state.initial));
    js.contents.push_str(
        r#") throw new Error("选择器初值与 Core 不符")

export default function Editor() {
  const [value, setValue] = "#,
    );
    js.mark("state", &state.span, "useState");
    js.contents.push_str(
        r#"(parsed.value)
  const trigger = useRef(null), box = useRef(null), field = useRef(null)
  const exact = useRef(null), confirm = useRef(null), cancel = useRef(null)
  const dialogs = useRef(null)
  useLayoutEffect(() => {
    const button = trigger.current
    if (typeof box.current.showModal !== "function") return
    const win = webDialogWindow(button.ownerDocument, t => t === button && t === trigger.current)
    dialogs.current = win
    return () => {
      dialogs.current = null
      button.disabled = true
      win.stop()
    }
  }, [])
  useLayoutEffect(() => {
    const win = dialogs.current
    if (!win) return
    const lifetime = new AbortController()
    const nodes = { trigger: trigger.current, box: box.current, field: field.current,
      exact: exact.current, confirm: confirm.current, cancel: cancel.current }
    const source = Object.freeze({ kind: "#,
    );
    js.contents.push_str(if clock {
        r#""TimePicker""#
    } else {
        r#""DatePicker""#
    });
    js.contents.push_str(", value: ");
    js.mark("read", &input.read_span, "value");
    js.contents.push_str(
        r#" })
    const snapshot = Object.freeze({ source })
    let sent = false
    const current = t => !sent && !lifetime.signal.aborted && dialogs.current === win &&
      t === nodes.trigger && t === trigger.current && t.isConnected
    const bound = bindPicker(core, win, nodes, source, lifetime.signal, {
      current: t => current(t) ? snapshot : undefined,
      commit(t, previous, next) {
        if (!current(t) || previous !== source || t.disabled) return false
        sent = true
        "#,
    );
    js.mark("event", &input.handler_span, "setValue");
    js.contents.push_str(
        r#"(next)
        return true
      }
    })
    nodes.trigger.disabled = bound !== true
    return () => lifetime.abort()
  }, [value])
  return <>
    <"#,
    );
    js.mark("input", &input.tag_span, "button");
    js.contents.push_str(r#" type="button" ref={trigger} disabled aria-haspopup="dialog" aria-describedby="current" className="leaf">{label}</button>
    <bdi id="current" dir="ltr">{value.toString()}</bdi>
    <dialog ref={box} aria-labelledby="title">
      <h2 id="title" className="leaf">{label}</h2>
"#);
    js.contents.push_str(if clock {
        r#"      <label lang="zh-Hans">时分<input type="time" step="60" ref={field} disabled /></label>
      <label lang="zh-Hans">完整时间<input type="text" dir="ltr" ref={exact} disabled aria-describedby="format" /></label>
      <p id="format" lang="zh-Hans">请填写时、分、秒和六位小数，例如 <bdi dir="ltr">09:30:00.000000</bdi>。只改时分会保留秒和小数。</p>
"#
    } else {
        r#"      <input type="date" ref={field} aria-labelledby="title" disabled />
"#
    });
    js.contents.push_str(
        r#"      <footer lang="zh-Hans">
        <button type="button" ref={cancel}>取消</button>
        <button type="button" ref={confirm} disabled>确认</button>
      </footer>
    </dialog>
  </>
}"#,
    );
    files.push(js)
}
