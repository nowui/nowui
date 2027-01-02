//! 双状态受控弹窗。只有实际打开后的宿主可以交付决定。
use super::{Error, File, browser_text, button_handler, quoted, state};
use nowui_ir::client::{Dialog, DialogState, StateUpdate};

fn init<T>(js: &mut File, state: &DialogState<T>, value: &str) {
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    js.mark("initial", &state.initial_span, value);
    js.contents.push_str(")\n");
}

fn write<T>(js: &mut File, update: &StateUpdate<T>, setter: &str, value: &str) {
    js.mark("update", &update.setter_span, setter);
    js.contents.push('(');
    js.mark("value", &update.value_span, value);
    js.contents.push(')');
}

pub(super) fn browser<'a>(dialog: &'a Dialog, files: &mut Vec<File>) -> Result<(), Error<'a>> {
    let button = &dialog.button;
    let panel = &dialog.panel;
    let yes = &panel.confirm;
    let no = &panel.cancel;
    let update = yes.update.as_ref().expect("已核确认先更新结果");
    let initial = browser_text(&dialog.result.initial, &dialog.result.initial_span)?;
    let trigger = browser_text(&button.value, &button.value_span)?;
    let title = browser_text(&panel.title, &panel.title_span)?;
    let body = browser_text(&panel.text.value, &panel.text.value_span)?;
    if update.value.contains('\0') {
        return Err(Error {
            span: &update.value_span,
            reason: "弹窗结果不能保留空字符",
        });
    }
    files.extend([
        state::editor_page(),
        File::new(
            "app/ui/dialog.mjs",
            include_str!("../../../../packages/ui/dialog.mjs"),
        ),
        File::new(
            "app/web/dialog.mjs",
            include_str!("../../../../packages/web/dialog.mjs"),
        ),
    ]);
    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useLayoutEffect, useRef, useState } from "react"
import { webDialogWindow } from "./web/dialog.mjs"

export default function Editor() {
  const [open, setOpen] = "#,
    );
    init(&mut js, &dialog.open, &dialog.open.initial.to_string());
    js.contents.push_str("  const [result, setResult] = ");
    init(&mut js, &dialog.result, &initial);
    js.contents.push_str(r#"  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const trigger = useRef(null), box = useRef(null), owner = useRef(null)
  const confirm = useRef(null), cancel = useRef(null)

  useLayoutEffect(() => {
    const button = trigger.current, panel = box.current
    if (typeof panel.showModal !== "function") return
    const doc = button.ownerDocument
    const slot = { button, view: null }
    slot.win = webDialogWindow(doc, t => owner.current === slot && t === button && t === trigger.current)
    owner.current = slot
    function moved(event) {
      if (slot.view && panel.open && !panel.contains(event.target)) slot.win.focusChanged()
    }
    doc.addEventListener("focusin", moved)
    setReady(true)
    return () => {
      owner.current = null
      doc.removeEventListener("focusin", moved)
      slot.win.stop()
    }
  }, [])

  function "#);
    button_handler(&mut js, &button.handler_span, "show", |js| {
        js.contents.push_str(
            "!ready || open || event.currentTarget !== owner.current?.button || owner.current.view",
        )
    });
    js.contents.push_str("setFailed(false)\n    ");
    write(
        &mut js,
        &button.update,
        "setOpen",
        &button.update.value.to_string(),
    );
    js.contents.push_str("\n  }\n  function ");
    js.mark("event", &yes.name_span, "accept");
    js.contents.push_str("() {\n    ");
    write(&mut js, update, "setResult", &quoted(&update.value));
    js.contents.push_str("\n    ");
    write(&mut js, &yes.close, "setOpen", &yes.close.value.to_string());
    js.contents.push_str("\n  }\n  function ");
    js.mark("event", &no.name_span, "dismiss");
    js.contents.push_str("() {\n    ");
    write(&mut js, &no.close, "setOpen", &no.close.value.to_string());
    js.contents.push_str(
        r#"
  }

  useLayoutEffect(() => {
    const slot = owner.current
    if (!slot) return
    const props = { open: "#,
    );
    js.mark("read", &panel.read_span, "open");
    js.contents.push_str(", onConfirm: ");
    js.mark("event", &yes.handler_span, "accept");
    js.contents.push_str(", onCancel: ");
    js.mark("event", &no.handler_span, "dismiss");
    js.contents.push_str(
        r#" }
    if (slot.view) {
      slot.view.update(props)
      if (!props.open || !box.current.open) slot.view = null
    } else if (props.open) {
      const nodes = { box: box.current, confirm: confirm.current, cancel: cancel.current }
      try {
        slot.view = slot.win.open(slot.button, nodes, props)
      } catch {
        slot.view = null
      }
    }
    if (props.open && owner.current === slot && !slot.view) {
      setOpen(false)
      setFailed(true)
    }
  })

  return <>
    <"#,
    );
    js.mark("button", &button.tag_span, "button");
    js.contents.push_str(r#" type="button" className="leaf" ref={trigger} disabled={!ready} aria-haspopup="dialog" onClick={"#);
    js.mark("event", &button.handler_span, "show");
    js.contents.push_str("}>{");
    js.mark("text", &button.value_span, &trigger);
    js.contents.push_str(
        r#"}</button>
    {failed && <span lang="zh-Hans" role="alert">弹窗未能打开，请重试。</span>}
    <span className="leaf">{"#,
    );
    js.mark("read", &dialog.text.expression_span, "result");
    js.contents.push_str("}</span>\n    <");
    js.mark("dialog", &panel.tag_span, "dialog");
    js.contents.push_str(
        r#" ref={box} aria-labelledby="title" aria-describedby="message">
      <h2 className="leaf" id="title">{"#,
    );
    js.mark("title", &panel.title_span, &title);
    js.contents.push_str(
        r#"}</h2>
      <p className="leaf" id="message">{"#,
    );
    js.mark("text", &panel.text.value_span, &body);
    js.contents.push_str(
        r#"}</p>
      <footer lang="zh-Hans">
        <button type="button" ref={cancel}>取消</button>
        <button type="button" ref={confirm}>确认</button>
      </footer>
    </dialog>
  </>
}"#,
    );
    files.push(js);
    Ok(())
}
