//! 公开工程只绑定本次端构建。原查询、实装和逐次授权由独立宿主持有。
use super::{File, Project, Target, quoted};
use crate::client::CurrentShow;
use nowui_ir::client::Show;

/// 宿主须按原实例和原帧独立遮蔽。微信还须保证迟到的物理写入排空前不放开新帧。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Capability {
    Mask,
    DrainWrites,
}

/// 仅由可信构建侧提供。按本次端计划和原查询核当前安装能力，不接受应用脚本或配置开关。
/// bind 只准备未公开的接线结果，失败或最终复核不通过时随任务丢弃。
/// 宿主须固定此处借出的实装操作与查询输入，在发送前按同一实例复核授权与原件。
pub(crate) struct ShowHost<'a, T> {
    pub target: Target,
    pub client_build: &'a str,
    pub generation: &'a str,
    /// 宿主实际持有的前端原件、原安装投影和准备交给读取器的 show，均取原编码字节。
    pub frontend: &'a [u8],
    pub candidate: &'a [u8],
    pub show: &'a [u8],
    pub operation_id: &'a str,
    pub palette: &'a [u8],
    pub available: &'a dyn Fn(&CurrentShow<'_>, &Show, Capability) -> bool,
    pub bind: &'a mut dyn FnMut(&CurrentShow<'_>, &Show, Project) -> Option<T>,
}

pub(super) fn browser(show: &Show, build: &str, files: &mut Vec<File>) {
    files.push(File::new(
        "app/page.jsx",
        r#"import Read from "./Read"
export default function Home() {
  return <main className="root"><Read /></main>
}"#,
    ));
    let mut js = File::new(
        "app/Read.jsx",
        r#""use client"
import { createContext, useContext, useLayoutEffect, useRef } from "react"

export const ShowHost = createContext(null)

export default function Read() {
  const element = "#,
    );
    js.mark("state", &show.span, "useRef");
    js.contents.push_str(
        r#"(null)
  const away = useRef(false)
  const attach = useContext(ShowHost)
  useLayoutEffect(() => {
    const owner = element.current
    if (!owner || typeof attach !== "function") return
    const doc = owner.ownerDocument
    const win = doc.defaultView
    let alive = true, display, frame, slot
    const mounted = () => alive && element.current === owner
    const visible = () => mounted() && owner.isConnected &&
      !away.current && !doc.prerendering && doc.visibilityState === "visible"
    function clear() {
      frame = undefined
      owner.textContent = "#,
    );
    js.mark("initial", &show.initial_span, &quoted(&show.initial));
    js.contents.push_str(
        r#"
    }
    function paint(value, confirmed, live) {
      if (!mounted()) return false
      if (!confirmed) {
        if (!frame?.live()) clear()
        return
      }
      if (!display || !visible() || typeof live !== "function") return false
      const next = frame = { display, live }
      "#,
    );
    js.mark("update", &show.update.setter_span, "owner.textContent");
    js.contents.push_str(
        r#" = value
      queueMicrotask(() => {
        if (frame === next && display === next.display && visible() && live()) confirmed()
      })
      return true
    }
    function "#,
    );
    js.mark("show", &show.hook_span, "sync");
    js.contents.push_str(
        r#"() {
      if (!mounted()) return
      if (!visible()) {
        display = undefined
        clear()
        slot?.hide()
        return
      }
      if (display) return
      display = {}
      if (!slot) slot = "#,
    );
    js.mark("operation", &show.query.operation_span, "attach");
    js.contents.push('(');
    js.contents.push_str(&quoted(build));
    js.contents.push_str(
        r#", owner, paint)
      if (visible()) "#,
    );
    js.mark("query", &show.query.span, "slot?.show()");
    js.contents.push_str(
        r#"
    }
    function leave() { if (mounted()) { away.current = true; sync() } }
    function enter() { if (mounted()) { away.current = false; sync() } }
    doc.addEventListener("visibilitychange", sync)
    doc.addEventListener("prerenderingchange", sync)
    win.addEventListener("pagehide", leave)
    win.addEventListener("pageshow", enter)
    queueMicrotask(() => { if (alive) sync() })
    return () => {
      alive = false
      display = undefined
      clear()
      doc.removeEventListener("visibilitychange", sync)
      doc.removeEventListener("prerenderingchange", sync)
      win.removeEventListener("pagehide", leave)
      win.removeEventListener("pageshow", enter)
      slot?.dispose()
    }
  }, [attach])
  return <span className="leaf" ref={"#,
    );
    js.mark("read", &show.text.expression_span, "element");
    js.contents.push_str("} />\n}");
    files.push(js)
}

pub(super) fn wechat(show: &Show, build: &str, files: &mut Vec<File>) {
    files.push(File::new("app.json", r#"{"pages":["pages/home/index"]}"#));
    files.push(File::new("pages/home/index.json", "{}"));
    let mut view = File::new(
        "pages/home/index.wxml",
        r#"<view class="root"><text class="leaf">{{"#,
    );
    view.mark("read", &show.text.expression_span, "value");
    view.contents.push_str("}}</text></view>");
    let mut js = File::new(
        "pages/home/index.js",
        r#"const pages = new WeakMap()
function connect(page, state, attach) {
  let writing, queued
  function live(next) {
    try { return typeof next.live === "function" && next.live() === true }
    catch { return false }
  }
  function flush(released = false) {
    if (writing || !queued || pages.get(page) !== state) return
    const next = queued
    queued = undefined
    if (released && next.confirmed && !live(next)) return
    writing = next
    "#,
    );
    js.mark("update", &show.update.setter_span, "page.setData");
    js.contents.push_str(
        r#"({value: next.value}, () => {
      if (pages.get(page) !== state || writing !== next) return
      writing = undefined
      if (!queued && state.visible && next.confirmed) next.confirmed()
      flush(true)
    })
  }
  function paint(value, confirmed, live) {
    if (pages.get(page) !== state) return false
    if (confirmed && (!state.visible || typeof confirmed !== "function" || typeof live !== "function")) return false
    queued = {value, confirmed, live}
    flush()
    return true
  }
  return "#,
    );
    js.mark("operation", &show.query.operation_span, "attach");
    js.contents.push('(');
    js.contents.push_str(&quoted(build));
    js.contents.push_str(
        r#", page, paint)
}

Page({
  data: { "#,
    );
    js.mark("state", &show.span, "value");
    js.contents.push_str(": ");
    js.mark("initial", &show.initial_span, &quoted(&show.initial));
    js.contents.push_str(
        r#" },
  onLoad() {
    if (!pages.has(this)) pages.set(this, {visible: false})
  },
  "#,
    );
    js.mark("show", &show.hook_span, "onShow");
    js.contents.push_str(
        r#"() {
    const state = pages.get(this)
    if (!state || state.visible) return
    state.visible = true
    if (!state.slot) {
      const attach = getApp().showHost
      if (typeof attach === "function") state.slot = connect(this, state, attach)
    }
    if (pages.get(this) === state && state.visible) "#,
    );
    js.mark("query", &show.query.span, "state.slot?.show()");
    js.contents.push_str(
        r#"
  },
  onHide() {
    const state = pages.get(this)
    if (!state) return
    state.visible = false
    state.slot?.hide()
  },
  onUnload() {
    const state = pages.get(this)
    pages.set(this, null)
    state?.slot?.dispose()
  }
})"#,
    );
    files.extend([js, view]);
}
