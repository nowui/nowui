//! 只绑定本次控件使用的精确数值模块。编辑原文与选区属于原生输入框。
use super::{Binding, File, Plan, Project, Target, quoted, render};
use crate::{Failure, client::CheckedPlan};
use nowui_ir::{client::NumberInput, digest_bytes};

/// 用工具同次发射的 Core 清单和两个实现生成独立 Browser 数值页。
pub fn generate_number(
    plan: &CheckedPlan,
    palette: &[u8],
    manifest: &[u8],
    decimal: Vec<u8>,
    parse: Vec<u8>,
) -> Result<Project, Failure> {
    let invalid = || Failure::tool("数值实现与本次编译的 Core 清单不符");
    let Plan::WebDocument { document, .. } = plan.plan() else {
        return Err(invalid());
    };
    let field = document.body.number_input.as_ref().ok_or_else(invalid)?;
    if digest_bytes(manifest).map_err(|_| invalid())? != field.core_digest {
        return Err(invalid());
    }
    let index: serde_json::Value = serde_json::from_slice(manifest).map_err(|_| invalid())?;
    let module = |path: &str, bytes: Vec<u8>| {
        let hash = digest_bytes(&bytes).map_err(|_| invalid())?;
        if index["files"][path] != hash {
            return Err(invalid());
        }
        String::from_utf8(bytes).map_err(|_| invalid())
    };
    let binding = Binding::Number {
        decimal: module("dist/decimal.js", decimal)?,
        parse: module("dist/parse.js", parse)?,
    };
    render(plan, Target::Browser, palette, Some(binding)).map_err(Into::into)
}

pub(super) fn browser(
    route: &str,
    state: &NumberInput,
    decimal: &str,
    parse: &str,
    files: &mut Vec<File>,
) {
    let input = &state.input;
    let (page, parent) = if route == "/" {
        ("app/page.jsx".to_owned(), ".")
    } else {
        (format!("app{route}/page.jsx"), "..")
    };
    files.push(File::new(
        page,
        format!(
            r#"import Editor from "{parent}/Editor"
export default function Home() {{
  return <main className="root"><Editor /></main>
}}"#
        ),
    ));
    files.extend([
        File::new("app/core/dist/decimal.js", decimal),
        File::new("app/core/dist/parse.js", parse),
        File::new(
            "app/ui/number.mjs",
            include_str!("../../../../packages/ui/number.mjs"),
        ),
        File::new(
            "app/ui/editor.mjs",
            include_str!("../../../../packages/ui/editor.mjs"),
        ),
        File::new(
            "app/web/number.mjs",
            include_str!("../../../../packages/web/number.mjs"),
        ),
    ]);

    let mut js = File::new(
        "app/Editor.jsx",
        r#""use client"
import { useLayoutEffect, useRef, useState } from "react"
import { mountNumber } from "./web/number.mjs"

const label = "#,
    );
    js.mark(
        "accessibilityLabel",
        &input.label_span,
        &quoted(&input.label),
    );
    js.contents.push_str(
        r#"
const messages = {
  incomplete: "请补全小数",
  format: "请输入有效数字",
  limit: "数字超出可表示范围"
}

export default function Editor() {
  const [value, setValue] = "#,
    );
    js.mark("state", &state.span, "useState");
    js.contents.push('(');
    js.mark("initial", &state.initial_span, "null");
    js.contents.push_str(
        r#")
  const [problem, setProblem] = useState()
  const field = useRef(null)
  useLayoutEffect(() => {
    const lifetime = new AbortController()
    mountNumber(field.current, lifetime.signal, {
      accessibilityLabel: label, value: "#,
    );
    js.mark("read", &input.read_span, "value");
    js.contents.push_str(", onChange: ");
    js.mark("event", &input.handler_span, "setValue");
    js.contents.push_str(
        r#"
    }, setProblem)
    return () => lifetime.abort()
  }, [])
  return <>
    <"#,
    );
    js.mark("input", &input.tag_span, "input");
    js.contents.push_str(r#" type="text" ref={field} defaultValue="" aria-label={label}
      aria-invalid={problem ? true : undefined} aria-describedby="number-message" />
    <span className="leaf" id="number-message" lang="zh-Hans" role="status">{messages[problem]}</span>
  </>
}"#);
    files.push(js);
}
