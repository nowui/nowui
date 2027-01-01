//! 固定行序只在本次受检列表内有效。宿主按原键建窗，视图只接收正文。
use super::{Binding, CheckedPlan, Error, File, Plan, Project, Target, quoted, render};
use crate::Failure;
use nowui_ir::client::StaticList;

/// 仅限可信接线方。current 须核同一次实装及任职、原票确认、物理页遮蔽和排空、整帧绑定，
/// 全部可用才返回该实例的单次写入字节预算。bind 只准备未发布的接线结果。
pub(crate) struct Host<'a, T> {
    pub client_build: &'a str,
    pub list: &'a [u8],
    pub palette: &'a [u8],
    pub current: &'a dyn Fn(&CheckedPlan, &StaticList) -> Option<u32>,
    pub bind: &'a mut dyn FnMut(&CheckedPlan, &StaticList, Project) -> Option<T>,
}

#[allow(
    dead_code,
    reason = "仅供内部宿主接线，普通生成和 CLI 不提供行窗口能力"
)]
pub(crate) fn prepare<T>(plan: &CheckedPlan, host: Host<'_, T>) -> Result<T, Failure> {
    let Plan::AppNavigation { build_id, root, .. } = plan.plan() else {
        return Err(Failure::configuration("微信行窗口要求 App 计划"));
    };
    let list = root
        .content
        .list
        .as_deref()
        .ok_or_else(|| Failure::configuration("缺少固定只读列表"))?;
    if host.client_build != build_id
        || host.list
            != serde_json::to_vec(list).map_err(|_| Failure::tool("无法编码固定只读列表"))?
    {
        return Err(Failure::configuration("行窗口宿主与本次端构建或原列表不符"));
    }
    let unavailable = || Failure::configuration("无法核实本次行窗口宿主接线或写入预算");
    let current = || (host.current)(plan, list).filter(|&n| n > 0);
    let budget = current().ok_or_else(unavailable)?;
    let project = render(
        plan,
        Target::WeChat,
        host.palette,
        Some(Binding::Rows {
            build: build_id,
            budget,
        }),
    )?;
    let bound = (host.bind)(plan, list, project).ok_or_else(unavailable)?;
    if current() != Some(budget) {
        return Err(unavailable());
    }
    Ok(bound)
}

// 每行直接展开为静态子项，不发原键，也不把位置或显示文案生成实例键。
pub(super) fn browser<'a>(list: &'a StaticList, page: &mut File) -> Result<(), Error<'a>> {
    page.contents.push('<');
    page.mark("list", &list.tag_span, "ol");
    page.contents.push_str(r#" className="rows" role="list">"#);
    for row in &list.rows {
        if row.text.contains(['\0', '\r']) {
            return Err(Error {
                span: &row.text_span,
                reason: "HTML 首屏不能原样保留空字符或回车符",
            });
        }
        page.contents.push('<');
        page.mark("read", &list.text.expression_span, "li");
        page.contents.push_str(r#" className="leaf">{"#);
        page.mark("text", &row.text_span, &quoted(&row.text));
        page.contents.push_str("}</li>");
    }
    page.contents.push_str("</ol>");
    Ok(())
}

// 与 viewQueue 同口径计入路径、标点和 JSON 转义。多项分块仍由 SDK 统一负责。
fn patch_bytes(path: &str, text: &str) -> usize {
    serde_json::json!({ (path): text }).to_string().len()
}

// rowsHost 须以原物理页和同次原件接入 SDK mountRows。按原键绑定，
// 逐项核对有序正文与预算，不能把槽号或相同正文当作行身份。
pub(super) fn wechat<'a>(
    list: &'a StaticList,
    build: &str,
    budget: u32,
    files: &mut Vec<File>,
) -> Result<(), Error<'a>> {
    let mut view = File::new("pages/home/index.wxml", "<");
    view.mark("list", &list.tag_span, "view");
    view.contents.push_str(r#" class="root">"#);
    let mut js = File::new("pages/home/index.js", "const texts = Object.freeze([");
    for (index, row) in list.rows.iter().enumerate() {
        if row.text.contains('\0') {
            return Err(Error {
                span: &row.text_span,
                reason: "列表正文不能保留空字符",
            });
        }
        let path = format!("rows[{index}].text");
        if patch_bytes(&path, &row.text) > budget as usize {
            return Err(Error {
                span: &row.text_span,
                reason: "单项视图更新超过字节预算",
            });
        }
        if index != 0 {
            js.contents.push(',');
        }
        js.mark("text", &row.text_span, &quoted(&row.text));
        view.contents.push_str(r#"<text class="leaf">{{"#);
        view.mark("read", &list.text.expression_span, &path);
        view.contents.push_str("}}</text>");
    }
    view.contents.push_str("</view>");
    js.contents.push_str(
        r#"])
const pages = new WeakMap()
function leave(page, next) {
  const display = pages.get(page)
  if (display == null) return
  pages.set(page, next)
  if (display) display.slot?.close()
}

Page({
  data: {rows: []},
  onLoad() {
    if (!pages.has(this)) pages.set(this, false)
  },
  async onShow() {
    if (pages.get(this) !== false) return
    const display = {}
    pages.set(this, display)
    const attach = getApp()."#,
    );
    js.mark("rowKey", &list.key_span, "rowsHost");
    js.contents.push_str(
        r#"
    if (typeof attach !== "function") throw new Error("缺少行窗口宿主")
    const slot = attach("#,
    );
    js.contents.push_str(&quoted(build));
    js.contents.push_str(", this, ");
    js.mark("items", &list.items_span, "texts");
    js.contents.push_str(&format!(", {budget}, \"text\")\n"));
    js.contents.push_str(
        r#"    if (!slot) throw new Error("行窗口未获确认")
    if (typeof slot.close !== "function") throw new Error("行窗口无法关闭")
    display.slot = slot
    let confirmed = false
    try {
      if (pages.get(this) !== display) return
      if (slot.revision() !== 0) throw new Error("行窗口并非本次挂载")
      slot.retire()
      if (pages.get(this) !== display) return
      const task = slot.sync()
      if (!task) return
      const done = await task.done
      confirmed = pages.get(this) === display && done === "completed" && slot.revision() === 1
    } finally {
      if (!confirmed) slot.close()
    }
  },
  onHide() { leave(this, false) },
  onUnload() { leave(this, null) }
})"#,
    );
    files.extend([
        File::new("app.json", r#"{"pages":["pages/home/index"]}"#),
        File::new("pages/home/index.json", "{}"),
        js,
        view,
    ]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_size_counts_slot_digits_escaping_and_utf8() {
        let value = "🌿\\\"\n";
        let bytes = r#"{"rows[9].text":"🌿\\\"\n"}"#.len();
        assert_eq!(patch_bytes("rows[9].text", value), bytes);
        assert_eq!(patch_bytes("rows[10].text", value), bytes + 1);
    }
}
