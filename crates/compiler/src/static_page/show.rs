//! 公开工程只绑定本次端构建。原查询、实装和逐次授权由独立宿主持有。
use super::{File, Project, Target, quoted};
use crate::client::CurrentShow;
use nowui_ir::client::Show;

/// 宿主须按原实例和原帧独立遮蔽。微信还须保证迟到的物理写入排空前不放开新帧。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Capability {
    Mask,
    DrainWrites,
}

/// 仅由可信构建侧提供。按本次端计划和原查询核当前安装能力，不接受应用脚本或配置开关。
/// bind 只准备未公开的接线结果，失败或最终复核不通过时随任务丢弃。
/// 宿主须固定此处借出的实装操作与查询输入，在发送前按同一实例复核授权与原件。
pub struct ShowHost<'a, T> {
    pub target: Target,
    pub client_build: &'a str,
    pub generation: &'a str,
    /// 宿主实际持有的前端原件、原安装投影和准备交给读取器的 show，均取原编码字节。
    pub frontend: &'a [u8],
    pub candidate: &'a [u8],
    pub show: &'a [u8],
    /// 列表还须固定宿主实际采用的行键、正文及分页上限。单值读取没有这一项。
    pub columns: Option<&'a [u8]>,
    pub operation_id: &'a str,
    pub palette: &'a [u8],
    pub available: &'a dyn Fn(&CurrentShow<'_>, View<'_>, Capability) -> bool,
    pub bind: &'a mut dyn FnMut(&CurrentShow<'_>, View<'_>, Project) -> Option<T>,
}

#[derive(Clone, Copy)]
pub enum View<'a> {
    Text(&'a Show),
    List(&'a nowui_ir::client::ShowList),
}

pub(super) fn browser(view: View<'_>, build: &str, files: &mut Vec<File>) {
    let (state, hook, operation, query) = match view {
        View::Text(s) => (
            &s.span,
            &s.hook_span,
            &s.query.operation_span,
            &s.query.span,
        ),
        View::List(s) => (
            &s.span,
            &s.hook_span,
            &s.query.operation_span,
            &s.query.span,
        ),
    };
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
    js.mark("state", state, "useRef");
    js.contents.push_str(
        r#"(null)
  const away = useRef(false)
  const attach = useContext(ShowHost)
  useLayoutEffect(() => {
    const owner = element.current
    if (!owner) return
    const doc = owner.ownerDocument
    const win = doc.defaultView
    let alive = true, display, frame, slot
    const mounted = () => alive && element.current === owner
    const visible = () => mounted() && owner.isConnected &&
      !away.current && !doc.prerendering && doc.visibilityState === "visible"
    function clear() {
      frame = undefined
"#,
    );
    match view {
        View::Text(show) => {
            js.contents.push_str("      owner.textContent = ");
            js.mark("initial", &show.initial_span, &quoted(&show.initial));
        }
        View::List(show) => {
            js.contents.push_str("      if (owner.firstChild) ");
            js.mark("initial", &show.list.array_span, "owner.replaceChildren()");
        }
    }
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
    match view {
        View::Text(show) => {
            js.mark("update", &show.update.setter_span, "owner.textContent");
            js.contents.push_str(" = value");
        }
        View::List(show) => paint_list(&mut js, show),
    }
    js.contents.push_str(
        r#"
      queueMicrotask(() => {
        if (frame === next && display === next.display && visible() && live()) confirmed()
      })
      return true
    }
    function "#,
    );
    js.mark("show", hook, "sync");
    js.contents.push_str(
        r#"() {
      if (!mounted()) return
      if (!visible()) {
        display = undefined
        clear()
        slot?.hide()
        return
      }
      if (typeof attach !== "function" || display) return
      display = {}
      if (!slot) slot = "#,
    );
    js.mark("operation", operation, "attach");
    js.contents.push('(');
    js.contents.push_str(&quoted(build));
    js.contents.push_str(
        r#", owner, paint)
      if (visible()) "#,
    );
    js.mark("query", query, "slot?.show()");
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
  return <"#,
    );
    match view {
        View::Text(show) => {
            js.contents.push_str(r#"span className="leaf" ref={"#);
            js.mark("read", &show.text.expression_span, "element");
        }
        View::List(show) => {
            js.mark("list", &show.list.tag_span, "ol");
            js.contents
                .push_str(r#" className="rows" role="list" ref={element"#);
        }
    }
    js.contents.push_str("} />\n}");
    files.push(js)
}

// 宿主按原键核准整页，只交冻结的正文数组。空页也走同一次确认，遮蔽清空不触发确认。
fn paint_list(js: &mut File, show: &nowui_ir::client::ShowList) {
    js.contents.push_str(
        r#"if (!Array.isArray(value) || !Object.isFrozen(value)) return false
      const nodes = []
      for (const text of "#,
    );
    js.mark("items", &show.list.items_span, "value");
    js.contents.push_str(
        r#") {
        if (typeof text !== "string") return false
        const node = doc.createElement("li")
        node.className = "leaf"
        node.textContent = "#,
    );
    js.mark("read", &show.list.text.expression_span, "text");
    js.contents.push_str(
        r#"
        nodes.push(node)
      }
      if (frame !== next || display !== next.display || !visible()) return false
      "#,
    );
    js.mark("update", &show.update.setter_span, "owner.replaceChildren");
    js.contents.push_str("(...nodes)");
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
  function live(next) {
    try { return typeof next.live === "function" && next.live() === true }
    catch { return false }
  }
  function flush(released = false) {
    if (state.writing || !state.queued || pages.get(page) !== state) return
    const next = state.queued
    state.queued = undefined
    if (released && next.confirmed && (!live(next) || next.display !== state.display)) return
    const slot = state.slot
    const write = {}
    state.writing = write
    function finish(applied) {
      if (pages.get(page) !== state || state.writing !== write) return
      state.writing = undefined
      if (applied && !state.queued && next.display === state.display && next.confirmed) next.confirmed()
      flush(true)
      if (!state.writing) state.display?.resume?.()
    }
    // setData 内可同步换挂载或回调，返回前不释放原写，也不提前询证。
    let returned = false, acknowledged = false, failed = false
    try {
      "#,
    );
    js.mark("update", &show.update.setter_span, "page.setData");
    js.contents.push_str(
        r#"({value: next.value}, () => {
        if (returned) finish(true)
        else acknowledged = true
      })
    } catch { failed = true }
    returned = true
    if (acknowledged) return finish(true)
    if (pages.get(page) !== state) return
    function inquire() {
      // 宿主也可同步重入。同一写入仅询证一次，排空不能代替显示确认。
      write.handoff = undefined
      const ticket = Object.freeze({})
      const release = proof => { if (proof === ticket) finish(false) }
      try {
        if (failed) slot?.uncertain?.(ticket, release)
        else slot?.handoff?.(ticket, release)
      } catch { /* 证明不可用时继续遮蔽并等待原回调。 */ }
    }
    // 换挂载已在等待时，后发的清空也须按原挂载核对。
    if (failed || state.display?.resume) inquire()
    else write.handoff = inquire
  }
  function paint(value, confirmed, live) {
    if (pages.get(page) !== state || !state.slot || state.paint !== paint) return false
    if (confirmed && (!state.display || typeof confirmed !== "function" || typeof live !== "function")) return false
    state.queued = {value, confirmed, live, display: state.display}
    flush()
    return true
  }
  state.paint = paint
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
    if (!pages.has(this)) pages.set(this, {})
  },
  "#,
    );
    js.mark("show", &show.hook_span, "onShow");
    js.contents.push_str(
        r#"() {
    const state = pages.get(this)
    if (!state || state.display) return
    const display = {}
    state.display = display
    const attach = getApp().showHost
    const current = () => pages.get(this) === state && state.display === display
    const start = () => {
      display.resume = undefined
      if (!current()) return
      if (state.slot && state.attach !== attach) {
        const old = state.slot
        state.slot = undefined
        state.paint = undefined
        old.dispose()
        if (!current()) return
      }
      if (!state.slot && typeof attach === "function") {
        const slot = connect(this, state, attach)
        if (!current()) return slot?.dispose()
        state.attach = attach
        state.slot = slot
      }
      "#,
    );
    js.mark("query", &show.query.span, "state.slot?.show()");
    js.contents.push_str(
        r#"
    }
    // 排空证明属于原挂载。换挂载须先等原写及遮蔽清空终止，再释放原槽。
    if (state.writing && state.attach !== attach) {
      display.resume = () => {
        if (getApp().showHost === attach) start()
      }
      state.writing.handoff?.()
    } else start()
  },
  onHide() {
    const state = pages.get(this)
    if (!state) return
    state.display = undefined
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

#[cfg(test)]
fn test_show() -> Show {
    use serde_json::{from_value, json};

    // 仅供生成模板。原始位置和批准由编译入口独立核对。
    let s = json!({"file":"main.tsx","start":0,"end":1});
    let import = json!({"importSpan":s,"bindingSpan":s});
    from_value(json!({
        "span":s,"importSpan":s,"initial":"","initialSpan":s,"bindingSpan":s,"setterSpan":s,"hookSpan":s,
        "query":{"providerApplicationId":"","buildId":"","candidateId":"","operationId":"","name":"",
            "span":s,"requestSpan":s,"operationSpan":s,"requestImport":import,"operationImport":import,
            "awaitSpan":s,"resultSpan":s,"input":{"name":"","span":s,"nameSpan":s,"value":"","valueSpan":s}},
        "update":{"span":s,"setterSpan":s,"expressionSpan":s,"receiverSpan":s,"object":"","objectSpan":s,
            "field":"","fieldSpan":s,"kind":"text","fallback":"","fallbackSpan":s},
        "text":{"span":s,"tagSpan":s,"importSpan":s,"expressionSpan":s}
    })).unwrap()
}

#[test]
fn browser_tracks_history_while_host_is_absent() {
    let mut files = vec![];
    browser(View::Text(&test_show()), "build", &mut files);
    let (_, rest) = files[1].contents.split_once("  useLayoutEffect(").unwrap();
    let (effect, _) = rest.split_once(", [attach])").unwrap();
    let test = r#"
import assert from "node:assert/strict"
const win = new EventTarget()
const doc = Object.assign(new EventTarget(), {defaultView: win, visibilityState: "visible", prerendering: true})
const element = {current: {ownerDocument: doc, isConnected: true}}
const away = {current: false}
let reads = 0, cleanup
const host = () => ({show() { reads++ }, hide() {}, dispose() {}})
function bind(attach) {
  cleanup?.()
  cleanup = (EFFECT)()
}
const event = name => win.dispatchEvent(new Event(name))
bind(host)
await Promise.resolve()
assert.equal(reads, 0)
doc.prerendering = false
doc.dispatchEvent(new Event("prerenderingchange"))
assert.equal(reads, 1)

event("pagehide")
bind(null)
event("pageshow")
bind(host)
await Promise.resolve()
assert.equal(reads, 2)

bind(null)
event("pagehide")
bind(host)
await Promise.resolve()
assert.equal(reads, 2)
event("pageshow")
event("pageshow")
assert.equal(reads, 3)
cleanup()
"#;
    let status = std::process::Command::new("node")
        .args([
            "--input-type=module",
            "--eval",
            &test.replace("EFFECT", effect),
        ])
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(test)]
fn check_wechat(test: &str) {
    let mut files = vec![];
    wechat(&test_show(), "build", &mut files);
    let page = files
        .iter()
        .find(|f| f.path == "pages/home/index.js")
        .unwrap();
    let status = std::process::Command::new("node")
        .args([
            "--input-type=module",
            "--eval",
            &test.replace("PAGE_SOURCE", &page.contents),
        ])
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn wechat_changes_mount_after_the_original_write_drains() {
    check_wechat(
        r#"
import assert from "node:assert/strict"
const app = {}, writes = [], events = []
let page, oldPaint, drain
function Page(options) { page = options }
function getApp() { return app }
PAGE_SOURCE
page.setData = (_, done) => {
  writes.push(done)
  if (writes.length === 1) throw Error("unknown")
}
function mount(_, owner, paint) {
  oldPaint = paint
  return {
    show() { paint("a", () => events.push("old"), () => true) },
    hide() { paint("") },
    dispose() { events.push("dispose") },
    uncertain(ticket, release) { drain = valid => release(valid ? ticket : {}) }
  }
}
app.showHost = mount
page.onLoad()
page.onShow()
page.onHide()
app.showHost = () => {
  page.onHide()
  app.showHost = (_, owner, paint) => ({
    show() { events.push("show"); paint("b", () => events.push("new"), () => true) },
    hide() { events.push("hide") }
  })
  page.onShow()
}
page.onShow()
page.onShow()
drain(false)
assert.equal(writes.length, 1)
drain(true)
assert.deepEqual(events, [])
writes[1]()
assert.deepEqual(events, ["dispose", "show"])
writes[0]()
writes[2]()
assert.equal(oldPaint(""), false)
page.onHide()
assert.deepEqual(events, ["dispose", "show", "new", "hide"])
assert.equal(writes.length, 3)
"#,
    );
}

#[test]
fn wechat_handoff_checks_each_outstanding_write_once() {
    check_wechat(
        r#"
import assert from "node:assert/strict"
for (const mode of ["waiting", "reentrant", "throw"]) {
  let page, writing = false
  const app = {}, writes = [], checks = [], events = []
  function Page(options) { page = options }
  function getApp() { return app }
  PAGE_SOURCE
  function switchMount() {
    page.onHide()
    app.showHost = () => ({ show() { events.push("show") } })
    page.onShow()
  }
  page.setData = ({value}, ack) => {
    writing = true
    writes.push({value, ack})
    if (writes.length === 1 && mode !== "waiting") switchMount()
    writing = false
    if (writes.length === 1 && mode === "throw") throw Error()
  }
  function check(ticket, release, reason) {
    checks.push({ticket, release, reason, writing})
    if (checks.length === 1) switchMount()
  }
  app.showHost = (_, owner, paint) => ({
    show() { paint("a", () => events.push("confirmed"), () => true) },
    hide() { if (writes.length === 1) paint("") },
    dispose() { events.push("dispose") },
    handoff(ticket, release) { check(ticket, release, "handoff") },
    uncertain(ticket, release) { check(ticket, release, "error") }
  })
  page.onLoad()
  page.onShow()
  if (mode === "waiting") {
    assert.equal(checks.length, 0)
    switchMount()
  }
  assert.deepEqual(checks.map(c => c.reason), [mode === "throw" ? "error" : "handoff"])
  const [first] = checks
  first.release(first.ticket)
  assert.deepEqual(writes.map(w => w.value), ["a", ""])
  assert.deepEqual(checks.map(c => c.writing), [false, false])
  const clear = checks[1]
  assert.equal(clear.reason, "handoff")
  writes[0].ack()
  clear.release(first.ticket)
  assert.deepEqual(events, [])
  clear.release(clear.ticket)
  writes[1].ack()
  assert.deepEqual(events, ["dispose", "show"])
}
"#,
    );
}
