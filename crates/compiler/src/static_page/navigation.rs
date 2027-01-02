//! 同一对已核页面。导航仅挂在语义点击上，实际历史与退栈由各端维护。
use super::{Error, File, quoted};
use nowui_ir::{
    SourceSpan,
    client::{Attribute, AttributeValue, Button, Content, PageSite},
};

pub(super) struct Action<'a> {
    segment: &'a str,
    button: &'a Button,
    param: &'a SourceSpan,
    read: &'a SourceSpan,
    key: String,
    value: String,
    label: String,
    disabled: Flag<'a>,
    loading: Flag<'a>,
}

#[derive(Clone, Copy, Default)]
struct Flag<'a> {
    value: bool,
    source: Option<&'a SourceSpan>,
}

impl Flag<'_> {
    fn literal(self, file: &mut File, name: &'static str) {
        self.emit(file, name, if self.value { "true" } else { "false" });
    }

    fn emit(self, file: &mut File, name: &'static str, text: &str) {
        if let Some(span) = self.source {
            file.mark(name, span, text);
        } else {
            file.contents.push_str(text);
        }
    }
}

// 两端共享普通单段。排除框架入口、主包目录和保留设备名，不解码或改写路径。
pub(super) fn segment(path: &str) -> Option<&str> {
    let name = path.strip_prefix('/')?;
    if name.len() > 63
        || !name.as_bytes().first()?.is_ascii_lowercase()
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        || matches!(
            name,
            "api"
                | "app"
                | "pages"
                | "page"
                | "route"
                | "layout"
                | "action"
                | "index"
                | "public"
                | "static"
                | "con"
                | "prn"
                | "aux"
                | "nul"
        )
        || matches!(
            name.as_bytes(),
            [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        )
    {
        return None;
    }
    Some(name)
}

// 参数名只用作查询键，不能和对象或异步参数的内建属性冲突。
fn supported_key(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| b.is_ascii_alphanumeric())
        && !matches!(
            name,
            "then"
                | "catch"
                | "finally"
                | "constructor"
                | "prototype"
                | "hasOwnProperty"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "toString"
                | "toLocaleString"
                | "valueOf"
        )
}

impl<'a> Action<'a> {
    pub(super) fn from_button(
        button: &'a Button,
        path: &'a str,
        to: &'a PageSite,
        body: &'a Content,
        target: super::Target,
    ) -> Result<Self, Error<'a>> {
        let segment = segment(path).ok_or(Error {
            span: &to.path_span,
            reason: "目标路径须为 / 后一个非保留段，以小写字母开头，限 1 至 63 个小写字母或数字",
        })?;
        let arg = &button.navigation.parameter;
        if !supported_key(&arg.name) {
            return Err(Error {
                span: &arg.span,
                reason: "目标端不支持该导航参数名",
            });
        }
        if button.value.contains('\0') || arg.value.contains('\0') {
            return Err(Error {
                span: if button.value.contains('\0') {
                    &button.value_span
                } else {
                    &arg.value_span
                },
                reason: "按钮或导航参数不能保留空字符",
            });
        }
        if target == super::Target::WeChat {
            super::check_wechat_value(&arg.value, &arg.value_span)?;
        }
        let mut action = Self {
            segment,
            button,
            param: &to.parameter.as_ref().expect("已核参数").span,
            read: &body.reference.as_ref().expect("已核读取").expression_span,
            key: quoted(&arg.name),
            value: quoted(&arg.value),
            label: quoted(&button.value),
            disabled: Flag::default(),
            loading: Flag::default(),
        };
        // CheckedPlan 只允许单层静态展开，后写的同名属性覆盖先前值。
        for attr in button.named.iter().flat_map(|n| &n.attributes) {
            let properties = match attr {
                Attribute::Spread { properties, .. } => properties.as_slice(),
                Attribute::Property(_) => std::slice::from_ref(attr),
            };
            for item in properties {
                let Attribute::Property(p) = item else {
                    unreachable!("已核单层属性展开")
                };
                if let AttributeValue::Boolean(value) = p.value {
                    let flag = Flag {
                        value,
                        source: Some(&p.value_span),
                    };
                    match p.name.as_str() {
                        "disabled" => action.disabled = flag,
                        "loading" => action.loading = flag,
                        _ => unreachable!("已核按钮属性"),
                    }
                }
            }
        }
        Ok(action)
    }

    fn call(&self, file: &mut File, method: &str, url: &str) {
        let n = &self.button.navigation;
        file.mark("navigation", &n.span, method);
        file.contents.push_str(url);
        file.mark("argument", &n.parameter.span, &self.key);
        file.contents.push_str(r#" + "=" + encodeURIComponent("#);
        file.mark("value", &n.parameter.value_span, &self.value);
        file.contents.push(')');
    }

    fn check_key(&self, file: &mut File) {
        file.mark("parameter", self.param, &self.key);
        file.contents.push_str(") || typeof args[");
        file.mark("parameter", self.param, &self.key);
    }

    fn read(&self, file: &mut File) {
        file.mark("read", self.read, &format!("args[{}]", self.key));
    }
}

pub(super) fn browser(action: Action<'_>, files: &mut Vec<File>) {
    let Action {
        segment,
        disabled,
        loading,
        button,
        ..
    } = action;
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
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState, useTransition } from "react"

export default function Action() {
  const router = useRouter()
  const active = useRef(false)
  const [pending, start] = useTransition()
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { setReady(true) }, [])
  useEffect(() => { if (!pending) active.current = false }, [pending])
  function "#,
    );
    super::button_handler(&mut js, &button.handler_span, "navigate", |js| {
        disabled.literal(js, "disabled");
        js.contents.push_str(" || !ready || active.current");
    });
    js.contents.push_str(
        r#"active.current = true
    setFailed(false)
    start(() => {
      try {
        "#,
    );
    action.call(&mut js, "router.push", &format!(r#"("/{segment}?" + "#));
    js.contents.push_str(
        r#")
      } catch {
        active.current = false
        setFailed(true)
      }
    })
  }
  return <>
    <button className="leaf" disabled={"#,
    );
    disabled.literal(&mut js, "disabled");
    js.contents.push_str(" || !ready || pending} aria-busy={");
    loading.literal(&mut js, "loading");
    js.contents.push_str(" || pending} onClick={");
    js.mark("event", &button.handler_span, "navigate");
    js.contents.push_str("}>{");
    js.mark("text", &button.value_span, &action.label);
    js.contents.push_str(
        r#"}</button>
    {failed && <span role="alert">无法打开页面</span>}
  </>
}"#,
    );
    let mut detail = File::new(
        format!("app/{segment}/page.jsx"),
        r#"import { notFound } from "next/navigation"

export default async function Detail({ searchParams }) {
  const args = await searchParams
  if (Object.keys(args).length !== 1 || !Object.hasOwn(args, "#,
    );
    action.check_key(&mut detail);
    detail.contents.push_str(
        r#"] !== "string") notFound()
  return <main className="root"><span className="leaf">{"#,
    );
    action.read(&mut detail);
    detail.contents.push_str("}</span></main>\n}");
    files.extend([js, detail]);
}

pub(super) fn wechat(action: Action<'_>, files: &mut Vec<File>) {
    let Action {
        segment,
        disabled,
        loading,
        button,
        ..
    } = action;
    files.push(File::new(
        "app.json",
        format!(r#"{{"pages":["pages/home/index"],"subpackages":[{{"root":"{segment}","pages":["index"]}}]}}"#),
    ));
    files.push(File::new("pages/home/index.json", "{}"));
    let mut wxml = File::new(
        "pages/home/index.wxml",
        r#"<view class="root"><button class="leaf" hover-class="pressed" disabled="{{"#,
    );
    disabled.emit(&mut wxml, "disabled", "disabled");
    wxml.contents.push_str(r#"}}" loading="{{"#);
    loading.emit(&mut wxml, "loading", "loading");
    wxml.contents.push_str(r#"}}" bindtap=""#);
    wxml.mark("event", &button.handler_span, "navigate");
    wxml.contents.push_str(r#"">{{"#);
    wxml.mark("text", &button.value_span, "label");
    wxml.contents.push_str("}}</button></view>");
    let mut js = File::new("pages/home/index.js", "Page({\n  data: { disabled: ");
    disabled.literal(&mut js, "disabled");
    js.contents.push_str(", loading: ");
    loading.literal(&mut js, "loading");
    js.contents.push_str(", label: ");
    js.mark("text", &button.value_span, &action.label);
    js.contents.push_str(" },\n  ");
    js.mark("event", &button.handler_span, "navigate");
    js.contents
        .push_str("() {\n    if (!this.visible || this.opening || this.data.");
    disabled.emit(&mut js, "disabled", "disabled");
    js.contents.push_str(
        r#") return
    const attempt = { accepted: false, hidden: false }
    this.opening = attempt
    const success = () => {
      if (this.opening !== attempt) return
      attempt.accepted = true
      if (attempt.hidden && this.visible) this.opening = null
    }
    const fail = () => {
      if (this.opening !== attempt || attempt.accepted) return
      this.opening = null
      const notice = { title: "无法打开页面", icon: "none" }
      if (this.visible) wx.showToast(notice)
      else this.openFailure = notice
    }
    try {
      "#,
    );
    action.call(
        &mut js,
        "wx.navigateTo",
        &format!(r#"({{ url: "/{segment}/index?" + "#),
    );
    js.contents.push_str(
        r#", success, fail })
    } catch {
      // 宿主可能已接收本次调用。保留原票，等明确回调或页面卸载。
      if (this.opening === attempt && !attempt.accepted && this.visible) {
        wx.showToast({ title: "打开结果待确认", icon: "none" })
      }
    }
  },
  onHide() {
    this.visible = false
    if (this.opening) this.opening.hidden = true
  },
  onShow() {
    if (this.retired) return
    this.visible = true
    const attempt = this.opening
    if (attempt && attempt.hidden && attempt.accepted) this.opening = null
    const notice = this.openFailure
    if (notice) {
      this.openFailure = null
      wx.showToast(notice)
    }
  },
  onUnload() {
    this.retired = true
    this.visible = false
    this.opening = null
    this.openFailure = null
  }
})"#,
    );
    let mut display = File::new(
        format!("{segment}/index.wxml"),
        r#"<view class="root"><text class="leaf">{{"#,
    );
    display.mark("read", action.read, "value");
    display.contents.push_str("}}</text></view>");
    let mut detail = File::new(format!("{segment}/index.js"), super::WECHAT_VALUE_GUARD);
    detail.contents.push_str(
        r#"
Page({
  onLoad(args) {
    if (!args || Object.keys(args).length !== 1 || !Object.prototype.hasOwnProperty.call(args, "#,
    );
    action.check_key(&mut detail);
    detail.contents.push_str(
        r#"] !== "string") {
      wx.showToast({ title: "页面参数无效", icon: "none" })
      return
    }
    let value
    try {
      value = decodeURIComponent("#,
    );
    action.read(&mut detail);
    detail.contents.push_str(
        r#")
    } catch {
      wx.showToast({ title: "页面参数解码失败", icon: "none" })
      return
    }
    const patch = { value }
    if (!fits(patch)) {
      wx.showToast({ title: "文字过长，暂时无法回显", icon: "none" })
      return
    }
    this.setData(patch)
  }
})"#,
    );
    files.extend([
        wxml,
        js,
        File::new(format!("{segment}/index.json"), "{}"),
        display,
        detail,
    ]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_segment_is_safe_for_routes_and_output_directories() {
        for path in [
            "", "/", "//a", "a", "/a/b", "/.", "/..", "/a%2fb", "/a?b", "/a#b", "/A", "/1",
            "/a\\b", "/[x]", "/_next", "/api", "/pages", "/action", "/con", "/lpt9", "/com1",
        ] {
            assert_eq!(segment(path), None, "{path}");
        }
        assert_eq!(segment("/a2"), Some("a2"));
        assert!(segment(&format!("/{}", "a".repeat(63))).is_some());
        assert!(segment(&format!("/{}", "a".repeat(64))).is_none());
    }

    #[test]
    fn query_key_is_one_literal_name() {
        for key in [
            "",
            "a&b",
            "a=b",
            "a#b",
            "a%26b",
            "__proto__",
            "then",
            "hasOwnProperty",
        ] {
            assert!(!supported_key(key));
        }
        for key in ["key", "value2", "Then"] {
            assert!(supported_key(key));
        }
    }
}
