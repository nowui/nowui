//! 同一对已核页面。导航仅挂在语义点击上，实际历史与退栈由各端维护。
use super::{Error, quoted};
use nowui_ir::client::{Attribute, AttributeValue, Button};

pub(super) struct Action {
    key: String,
    value: String,
    label: String,
    disabled: bool,
    loading: bool,
}

// 路径固定，参数名只用作查询键，不能和对象或异步参数的内建属性冲突。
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

impl Action {
    pub(super) fn from_button(button: &Button) -> Result<Self, Error<'_>> {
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

pub(super) fn browser(action: Action, put: &mut impl FnMut(&'static str, String)) {
    let Action {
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
        router.push("/detail?" + {key} + "=" + encodeURIComponent({value}))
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
        "app/detail/page.jsx",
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

pub(super) fn wechat(action: Action, put: &mut impl FnMut(&'static str, String)) {
    let Action {
        key,
        value,
        label,
        disabled,
        loading,
    } = action;
    put(
        "app.json",
        r#"{"pages":["pages/home/index"],"subpackages":[{"root":"detail","pages":["index"]}]}"#
            .into(),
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
      wx.navigateTo({{ url: "/detail/index?" + {key} + "=" + encodeURIComponent({value}), fail }})
    }} catch {{
      fail()
    }}
  }},
  onShow() {{ this.opening = null }},
  onUnload() {{ this.opening = null }}
}})"#
        ),
    );
    put("detail/index.json", "{}".into());
    put(
        "detail/index.wxml",
        r#"<view class="root"><text class="leaf">{{value}}</text></view>"#.into(),
    );
    put(
        "detail/index.js",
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
