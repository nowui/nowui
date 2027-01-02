//! 受控开关、单一字符串状态的更新和正文回显。用户编辑值只在当前页面实例中传递。
use super::{Error, File, Target, quoted};
use nowui_ir::client::{StateButton, StateInput, StringState, SwitchInput};

pub(super) fn check<'a>(
    s: &'a StringState,
    b: &'a StateButton,
    target: Target,
) -> Result<(), Error<'a>> {
    for (value, span) in [
        (&s.initial, &s.initial_span),
        (&b.value, &b.value_span),
        (&b.update.value, &b.update.value_span),
    ] {
        if value.contains('\0') {
            return Err(Error {
                span,
                reason: "状态页不能保留空字符",
            });
        }
    }
    if matches!(target, Target::Browser) && s.initial.contains('\r') {
        return Err(Error {
            span: &s.initial_span,
            reason: "HTML 首屏不能原样保留回车符",
        });
    }
    Ok(())
}

pub(super) fn browser(s: &StringState, b: &StateButton, files: &mut Vec<File>) {
    files.push(File::new(
        "app/page.jsx",
        r#"import Action from "./Action"
export default function Home() {
  return <main className="root"><Action /></main>
}"#,
    ));
    let mut js = File::new(
        "app/Action.jsx",
        r#""use client"
import { useState, useEffect } from "react"

export default function Action() {
  const [value, setValue] = "#,
    );
    js.mark("state", &s.span, "useState");
    js.contents.push('(');
    js.mark("initial", &s.initial_span, &quoted(&s.initial));
    js.contents.push_str(
        r#")
  const [ready, setReady] = useState(false)
  useEffect(() => { setReady(true) }, [])
  function "#,
    );
    super::button_handler(&mut js, &b.handler_span, "change", |js| {
        js.contents.push_str("!ready")
    });
    js.mark("update", &b.update.setter_span, "setValue");
    js.contents.push('(');
    js.mark("value", &b.update.value_span, &quoted(&b.update.value));
    js.contents.push_str(
        r#")
  }
  return <>
    <span className="leaf">{"#,
    );
    js.mark("read", &s.text.expression_span, "value");
    js.contents.push_str(
        r#"}</span>
    <button className="leaf" disabled={!ready} onClick={"#,
    );
    js.mark("event", &b.handler_span, "change");
    js.contents.push_str("}>{");
    js.mark("text", &b.value_span, &quoted(&b.value));
    js.contents.push_str("}</button>\n  </>\n}");
    files.push(js)
}

pub(super) fn editor_page() -> File {
    File::new(
        "app/page.jsx",
        r#"import Editor from "./Editor"
export default function Home() {
  return <main className="root"><Editor /></main>
}"#,
    )
}

pub(super) fn switch(state: &SwitchInput, files: &mut Vec<File>) {
    let input = &state.input;
    files.push(editor_page());
    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useEffect, useState } from "react"

export default function Editor() {
  const [value, setValue] = "#,
    );
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    js.mark("initial", &state.initial_span, &state.initial.to_string());
    js.contents.push_str(
        r#")
  const [ready, setReady] = useState(false)
  useEffect(() => { setReady(true) }, [])
  const disabled = !ready"#,
    );
    if let Some(disabled) = &input.disabled {
        js.contents.push_str(" || ");
        js.mark(
            "disabled",
            &disabled.value_span,
            &disabled.value.to_string(),
        );
    }
    js.contents.push_str("\n  return <");
    js.mark("input", &input.tag_span, "input");
    js.contents
        .push_str(r#" type="checkbox" role="switch" aria-label={"#);
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str("} checked={");
    js.mark("read", &input.read_span, "value");
    js.contents.push_str(
        r#"} disabled={disabled} onChange={event => {
    if (disabled || event.currentTarget.disabled || !event.isTrusted) return
    if (event.defaultPrevented || event.nativeEvent.defaultPrevented) return
    "#,
    );
    js.mark("event", &input.handler_span, "setValue");
    js.contents
        .push_str("(event.currentTarget.checked)\n  }} />\n}");
    files.push(js);
}

// 接管时只读原节点。重新赋写 value 或重建输入框会丢掉提前输入及选区。
pub(super) fn editor(state: &StringState, input: &StateInput, files: &mut Vec<File>) {
    files.push(editor_page());
    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useLayoutEffect, useRef, useState } from "react"

export default function Editor() {
  const [value, setValue] = "#,
    );
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    js.mark("initial", &state.initial_span, &quoted(&state.initial));
    js.contents.push_str(
        r#")
  const field = useRef(null)
  useLayoutEffect(() => {
    const early = field.current.value
    if (early !== "") setValue(early)
  }, [])
  function "#,
    );
    js.mark("event", &input.handler_span, "change");
    js.contents.push_str("(event) {\n    const ");
    js.mark("parameter", &input.parameter_span, "next");
    js.contents.push_str(" = event.currentTarget.value\n    ");
    js.mark("update", &input.update.setter_span, "setValue");
    js.contents.push('(');
    js.mark("argument", &input.update.argument_span, "next");
    js.contents.push_str(")\n  }\n  return <>\n    <");
    js.mark("input", &input.tag_span, "input");
    js.contents
        .push_str(r#" ref={field} type="text" aria-label={"#);
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str("} value={");
    js.mark("read", &input.read_span, "value");
    js.contents.push_str("} onChange={");
    js.mark("event", &input.handler_span, "change");
    js.contents.push_str("} />\n    <span className=\"leaf\">{");
    js.mark("read", &state.text.expression_span, "value");
    js.contents.push_str("}</span>\n  </>\n}");
    files.push(js)
}

pub(super) fn wechat(s: &StringState, b: &StateButton, files: &mut Vec<File>) {
    files.push(File::new("app.json", r#"{"pages":["pages/home/index"]}"#));
    files.push(File::new("pages/home/index.json", "{}"));
    let mut wxml = File::new(
        "pages/home/index.wxml",
        r#"<view class="root"><text class="leaf">{{"#,
    );
    wxml.mark("read", &s.text.expression_span, "value");
    wxml.contents
        .push_str(r#"}}</text><button class="leaf" hover-class="pressed" bindtap=""#);
    wxml.mark("event", &b.handler_span, "change");
    wxml.contents.push_str(r#"">{{"#);
    wxml.mark("text", &b.value_span, "label");
    wxml.contents.push_str("}}</button></view>");
    // 单实例只有一个可写值、一个更新目标。隐藏不取消在途更新，卸载使旧确认失效。
    let mut js = File::new(
        "pages/home/index.js",
        "const instances = new WeakMap()\n\nPage({\n  data: { ",
    );
    js.mark("state", &s.span, "value");
    js.contents.push_str(": ");
    js.mark("initial", &s.initial_span, &quoted(&s.initial));
    js.contents.push_str(", label: ");
    js.mark("text", &b.value_span, &quoted(&b.value));
    js.contents.push_str(" },\n  ");
    js.mark("event", &b.handler_span, "change");
    js.contents.push_str(
        r#"() {
    const state = instances.get(this)
    if (!state || !state.visible || state.pending) return
    const value = "#,
    );
    js.mark("value", &b.update.value_span, &quoted(&b.update.value));
    js.contents.push_str(
        r#"
    if (state.value === value) return
    const patch = { value }
    state.pending = patch
    try {
      "#,
    );
    js.mark("update", &b.update.setter_span, "this.setData");
    js.contents.push_str(r#"(patch, () => {
        if (instances.get(this) !== state || state.pending !== patch) return
        state.value = value
        state.pending = null
      })
    } catch {
      // 宿主可能已接收，不能从 this.data 或异常推断是否已显示。
      if (instances.get(this) === state && state.pending === patch && state.visible) {
        wx.showToast({ title: "更新结果待确认", icon: "none" })
      }
    }
  },
  onShow() {
    const state = instances.get(this)
    if (state === undefined) instances.set(this, { visible: true, value: this.data.value, pending: null })
    else if (state) state.visible = true
  },
  onHide() {
    const state = instances.get(this)
    if (state) state.visible = false
  },
  onUnload() { instances.set(this, null) }
})"#);
    files.extend([wxml, js]);
}

// 原生输入只在挂载时取空初值。用户草稿的唯一消费者是正文，不能把迟到的
// 回显写回编辑器，也不从 input 事件推断选词已确认或触发表单提交。
pub(super) fn wechat_editor(s: &StringState, input: &StateInput, files: &mut Vec<File>) {
    files.push(File::new("app.json", r#"{"pages":["pages/home/index"]}"#));
    files.push(File::new("pages/home/index.json", "{}"));
    let mut view = File::new("pages/home/index.wxml", r#"<view class="root"><"#);
    view.mark("input", &input.tag_span, "input");
    view.contents
        .push_str(r#" type="text" maxlength="{{-1}}" value="{{"#);
    view.mark("read", &input.read_span, "initial");
    view.contents
        .push_str(r#"}}" aria-label="{{label}}" bindinput=""#);
    view.mark("event", &input.handler_span, "change");
    view.contents.push_str(r#""/><text class="leaf">{{"#);
    view.mark("read", &s.text.expression_span, "value");
    view.contents.push_str("}}</text></view>");

    let mut js = File::new("pages/home/index.js", "const pages = new WeakMap()\nconst ");
    js.mark("state", &s.span, "initial");
    js.contents.push_str(" = ");
    js.mark("initial", &s.initial_span, &quoted(&s.initial));
    js.contents.push_str(
        r#"
// 按完整 JSON 的 UTF-8 字节检查单次回显，超限不截断原稿。
const limit = 1024 * 1024

function fits(patch) {
  if (patch.value.length > limit) return false
  let bytes = 0
  for (const c of JSON.stringify(patch)) {
    const code = c.codePointAt(0)
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (bytes > limit) return false
  }
  return true
}

function warn(state, title) {
  if (!state.display || state.display.warning === title) return
  state.display.warning = title
  wx.showToast({ title, icon: "none" })
}

function flush(page, state) {
  if (!state.display) return
  if (state.uncertain) return warn(state, "回显结果待确认")
  if (state.writing) return
  if (state.draft === state.applied) {
    state.display.warning = undefined
    return
  }
  const value = state.draft
  const patch = { value }
  if (!fits(patch)) return warn(state, "文字过长，暂时无法回显")
  state.display.warning = undefined
  state.writing = patch
  try {
    page.setData(patch, () => {
      if (pages.get(page) !== state || state.writing !== patch) return
      state.writing = undefined
      state.uncertain = false
      state.applied = value
      flush(page, state)
    })
  } catch {
    // 抛错仍可能已受理。保留最新草稿，未收到原票回调前不跨过这笔写入。
    if (pages.get(page) === state && state.writing === patch) {
      state.uncertain = true
      warn(state, "回显结果待确认")
    }
  }
}

function update(page, state, text) {
  if (state.draft === text) return
  state.draft = text
  flush(page, state)
}

Page({
  data: { initial, value: initial, label: "#,
    );
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str(" },\n  ");
    js.mark("event", &input.handler_span, "change");
    js.contents.push_str(
        r#"(event) {
    const state = pages.get(this)
    const display = state && state.display
    if (!display) return
    const revision = ++display.revision
    const "#,
    );
    js.mark("parameter", &input.parameter_span, "next");
    js.contents.push_str(
        r#" = event?.detail?.value
    if (state.display !== display || revision !== display.revision || typeof next !== "string") return
    "#,
    );
    js.mark("update", &input.update.setter_span, "update");
    js.contents.push_str("(this, state, ");
    js.mark("argument", &input.update.argument_span, "next");
    js.contents.push_str(
        r#")
  },
  onShow() {
    if (!pages.has(this)) pages.set(this, { draft: initial, applied: initial })
    const state = pages.get(this)
    if (!state || state.display) return
    state.display = { revision: 0 }
    flush(this, state)
  },
  onHide() {
    const state = pages.get(this)
    if (state) state.display = undefined
  },
  onUnload() {
    const state = pages.get(this)
    if (state) state.display = undefined
    pages.set(this, null)
  }
})"#,
    );
    files.extend([view, js]);
}
