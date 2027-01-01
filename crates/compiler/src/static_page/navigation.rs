//! 同一对已核页面。导航仅挂在语义点击上，实际历史与退栈由各端维护。
use super::{Error, quoted};
use nowui_ir::{
    SourceSpan,
    client::{Attribute, AttributeValue, Button},
};

pub(super) struct Action<'a> {
    segment: &'a str,
    key: String,
    value: String,
    label: String,
    disabled: bool,
    loading: bool,
}

// 两端共享普通单段。排除框架入口、主包目录和保留设备名，不解码或改写路径。
fn segment(path: &str) -> Option<&str> {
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
        span: &'a SourceSpan,
    ) -> Result<Self, Error<'a>> {
        let segment = segment(path).ok_or(Error {
            span,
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
        let mut action = Self {
            segment,
            key: quoted(&arg.name),
            value: quoted(&arg.value),
            label: quoted(&button.value),
            disabled: false,
            loading: false,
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
                if let AttributeValue::Boolean(v) = p.value {
                    match p.name.as_str() {
                        "disabled" => action.disabled = v,
                        "loading" => action.loading = v,
                        _ => unreachable!("已核按钮属性"),
                    }
                }
            }
        }
        Ok(action)
    }
}

pub(super) fn browser(action: Action<'_>, put: &mut impl FnMut(&str, String)) {
    let Action {
        segment,
        key,
        value,
        label,
        disabled,
        loading,
    } = action;
    put(
        "app/page.jsx",
        r#"import Action from "./Action"
export default function Home() {
  return <main className="root"><Action /></main>
}"#
        .into(),
    );
    put(
        "app/Action.jsx",
        format!(
            r#""use client"
import {{ useRouter }} from "next/navigation"
import {{ useEffect, useRef, useState, useTransition }} from "react"

export default function Action() {{
  const router = useRouter()
  const active = useRef(false)
  const [pending, start] = useTransition()
  const [failed, setFailed] = useState(false)
  useEffect(() => {{ if (!pending) active.current = false }}, [pending])
  function navigate() {{
    if ({disabled} || active.current) return
    active.current = true
    setFailed(false)
    start(() => {{
      try {{
        router.push("/{segment}?" + {key} + "=" + encodeURIComponent({value}))
      }} catch {{
        active.current = false
        setFailed(true)
      }}
    }})
  }}
  return <>
    <button className="leaf" disabled={{{disabled} || pending}} aria-busy={{{loading} || pending}} onClick={{navigate}}>{{{label}}}</button>
    {{failed && <span role="alert">无法打开页面</span>}}
  </>
}}"#
        ),
    );
    // Next 会将同名的多个查询值交付为数组，不能从中任选一项。
    put(
        &format!("app/{segment}/page.jsx"),
        format!(
            r#"import {{ notFound }} from "next/navigation"

export default async function Detail({{ searchParams }}) {{
  const args = await searchParams
  if (Object.keys(args).length !== 1 || !Object.hasOwn(args, {key}) || typeof args[{key}] !== "string") notFound()
  return <main className="root"><span className="leaf">{{args[{key}]}}</span></main>
}}"#
        ),
    );
}

pub(super) fn wechat(action: Action<'_>, put: &mut impl FnMut(&str, String)) {
    let Action {
        segment,
        key,
        value,
        label,
        disabled,
        loading,
    } = action;
    put(
        "app.json",
        format!(
            r#"{{"pages":["pages/home/index"],"subpackages":[{{"root":"{segment}","pages":["index"]}}]}}"#
        ),
    );
    put("pages/home/index.json", "{}".into());
    put("pages/home/index.wxml", r#"<view class="root"><button class="leaf" hover-class="pressed" disabled="{{disabled}}" loading="{{loading}}" bindtap="navigate">{{label}}</button></view>"#.into());
    put(
        "pages/home/index.js",
        format!(
            r#"Page({{
  data: {{ disabled: {disabled}, loading: {loading}, label: {label} }},
  navigate() {{
    if (this.opening || this.data.disabled) return
    const attempt = {{}}
    this.opening = attempt
    const fail = () => {{
      if (this.opening !== attempt) return
      this.opening = null
      wx.showToast({{ title: "无法打开页面", icon: "none" }})
    }}
    try {{
      wx.navigateTo({{ url: "/{segment}/index?" + {key} + "=" + encodeURIComponent({value}), fail }})
    }} catch {{
      fail()
    }}
  }},
  onShow() {{ this.opening = null }},
  onUnload() {{ this.opening = null }}
}})"#
        ),
    );
    put(&format!("{segment}/index.json"), "{}".into());
    put(
        &format!("{segment}/index.wxml"),
        r#"<view class="root"><text class="leaf">{{value}}</text></view>"#.into(),
    );
    put(
        &format!("{segment}/index.js"),
        format!(
            r#"Page({{
  onLoad(args) {{
    if (args && Object.keys(args).length === 1 && Object.prototype.hasOwnProperty.call(args, {key}) && typeof args[{key}] === "string") {{
      try {{
        this.setData({{ value: decodeURIComponent(args[{key}]) }})
        return
      }} catch {{}}
    }}
    wx.showToast({{ title: "无法打开页面", icon: "none" }})
  }}
}})"#
        ),
    );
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
