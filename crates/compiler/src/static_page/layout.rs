//! 正文和布局共用文字编码及定位。仅当父轴有有限来源时才分配剩余量。
use super::{Error, File, Target, quoted};
use nowui_ir::client::{Content, Layout, Text};

pub(super) fn style(tree: &Layout, target: Target, css: &mut String) {
    if matches!(target, Target::Browser) {
        css.push_str("body{margin:0}");
    }
    if matches!(tree, Layout::Wrap(_)) {
        // 整项放不下先换行。单项超过父宽时才在正文内折行。
        css.push_str(concat!(
            ".wrap{display:flex;flex-wrap:wrap;align-items:baseline;align-content:flex-start}",
            ".wrap>.leaf{flex:0 0 auto;min-width:0;max-width:100%}"
        ));
        return;
    }
    if let Layout::Column(column) = tree
        && column
            .children
            .iter()
            .any(|c| matches!(c, Layout::Expanded(_)))
    {
        css.push_str(match target {
            Target::Browser => "html,body,.root,.root>.column{height:100%}",
            Target::WeChat => "page,.root,.root>.column{height:100%}",
        });
    }
    css.push_str(concat!(
        ".row,.column,.expanded{display:flex;flex:0 0 auto}",
        ".row{flex-direction:row;align-items:baseline}",
        ".column,.expanded{flex-direction:column}",
        ".expanded{flex:1 1 0px;min-width:0;min-height:0}",
        ".expanded>.column,.expanded>.row{flex:1 1 auto;min-height:0}",
        ".leaf{flex:0 0 auto}",
        ".column>.leaf{align-self:flex-start;max-width:100%}"
    ));
}

struct Writer<'a> {
    view: &'a mut File,
    data: Option<&'a mut File>,
    index: usize,
}

pub(super) fn caption<'a>(
    text: &'a Text,
    view: &mut File,
    data: Option<&mut File>,
) -> Result<(), Error<'a>> {
    Writer {
        view,
        data,
        index: 0,
    }
    .text(text)
}

pub(super) fn emit<'a>(
    content: &'a Content,
    view: &mut File,
    data: Option<&mut File>,
) -> Result<(), Error<'a>> {
    let mut writer = Writer {
        view,
        data,
        index: 0,
    };
    match (
        content.layout.as_deref(),
        content.texts.as_slice(),
        &content.reference,
    ) {
        (Some(tree), [], None) => writer.node(
            tree,
            Bounds {
                width: true,
                height: true,
            },
        ),
        (None, texts, None) if !texts.is_empty() => texts.iter().try_for_each(|t| writer.text(t)),
        _ => Err(Error {
            span: &content.tag_span,
            reason: "静态根页需要直接文本或单个布局根",
        }),
    }
}

#[derive(Clone, Copy)]
struct Bounds {
    width: bool,
    height: bool,
}

impl Writer<'_> {
    fn text<'a>(&mut self, t: &'a Text) -> Result<(), Error<'a>> {
        if t.value.contains('\0') {
            return Err(Error {
                span: &t.value_span,
                reason: "静态页不能保留空字符",
            });
        }
        if let Some(js) = self.data.as_deref_mut() {
            let name = format!("v{}", self.index);
            if self.index > 0 {
                js.contents.push(',');
            }
            self.index += 1;
            js.contents.push_str(&name);
            js.contents.push(':');
            js.mark("text", &t.value_span, &quoted(&t.value));
            self.view.contents.push_str(r#"<text class="leaf">{{"#);
            self.view.mark("text", &t.value_span, &name);
            self.view.contents.push_str("}}</text>");
        } else {
            self.view.contents.push_str(r#"<span className="leaf">{"#);
            self.view.mark("text", &t.value_span, &quoted(&t.value));
            self.view.contents.push_str("}</span>");
        }
        Ok(())
    }

    // CheckedPlan 已核树的深度、总量和直接父子关系。列沿横轴拉伸，
    // 行按基线排列；主轴只有弹性项能把父级分配的剩余量交给其子树。
    fn node<'a>(&mut self, node: &'a Layout, bounds: Bounds) -> Result<(), Error<'a>> {
        let (kind, container, finite) = match node {
            Layout::Text(t) => return self.text(t),
            Layout::Row(c) => ("row", c, bounds.width),
            Layout::Column(c) => ("column", c, bounds.height),
            Layout::Wrap(c) => ("wrap", c, bounds.width),
            Layout::Expanded(c) => ("expanded", c, true),
        };
        let (open, close) = if self.data.is_some() {
            (r#"<view class=""#, "</view>")
        } else {
            (r#"<div className=""#, "</div>")
        };
        self.view.contents.push_str(open);
        self.view.mark(kind, &container.tag_span, kind);
        self.view.contents.push_str("\">");
        for child in &container.children {
            if let Layout::Expanded(c) = child
                && !finite
            {
                return Err(Error {
                    span: &c.tag_span,
                    reason: "当前目标无法证明该主轴有可分配的有限剩余量",
                });
            }
            let grow = matches!(child, Layout::Expanded(_));
            let assigned = match node {
                Layout::Row(_) => Bounds {
                    width: grow,
                    height: false,
                },
                Layout::Column(_) => Bounds {
                    width: bounds.width,
                    height: grow,
                },
                Layout::Wrap(_) | Layout::Expanded(_) => bounds,
                Layout::Text(_) => unreachable!(),
            };
            self.node(child, assigned)?;
        }
        self.view.contents.push_str(close);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nowui_ir::{SourceSpan, client::Container};

    fn site(start: u32) -> SourceSpan {
        SourceSpan {
            file: "page.tsx".into(),
            start,
            end: start + 1,
        }
    }

    fn wrap(start: u32, child: Layout) -> Container {
        Container {
            span: site(start),
            tag_span: site(start),
            import_span: site(0),
            children: vec![child],
        }
    }

    #[test]
    fn column_stretches_a_row_but_an_intrinsic_row_does_not() {
        let nested = || {
            let leaf = Layout::Text(Text {
                span: site(4),
                tag_span: site(4),
                import_span: site(0),
                value: "x".into(),
                value_span: site(5),
            });
            Layout::Row(wrap(2, Layout::Expanded(wrap(3, leaf))))
        };
        let mut page = File::new("page.jsx", "");
        let mut writer = Writer {
            view: &mut page,
            data: None,
            index: 0,
        };
        let root = Bounds {
            width: true,
            height: true,
        };
        writer
            .node(&Layout::Column(wrap(1, nested())), root)
            .unwrap();
        let row = Layout::Row(wrap(1, nested()));
        assert_eq!(writer.node(&row, root).unwrap_err().span, &site(3));
    }
}
