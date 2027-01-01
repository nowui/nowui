//! 固定列和原行均已核对。只输出显式选择的单元格，不把行键附加到 DOM。
use super::{Error, File, browser_text};
use nowui_ir::client::StaticTable;

pub(super) fn browser<'a>(table: &'a StaticTable, page: &mut File) -> Result<(), Error<'a>> {
    page.contents.push('<');
    page.mark("table", &table.tag_span, "table");
    page.contents.push_str("><thead><tr>");
    for col in &table.columns {
        page.contents.push('<');
        page.mark("column", &col.col_key_span, "th");
        page.contents.push_str(r#" scope="col" className="leaf">{"#);
        page.mark(
            "title",
            &col.title_span,
            &browser_text(&col.title, &col.title_span)?,
        );
        page.contents.push_str("}</th>");
    }
    page.contents.push_str("</tr></thead><tbody>");
    for row in &table.rows {
        page.contents.push('<');
        page.mark("row", &row.span, "tr");
        page.contents.push('>');
        for cell in &row.cells {
            page.contents.push('<');
            page.mark("cell", &cell.field_span, "td");
            page.contents.push_str(r#" className="leaf">{"#);
            page.mark(
                "text",
                &cell.text_span,
                &browser_text(&cell.text, &cell.text_span)?,
            );
            page.contents.push_str("}</td>");
        }
        page.contents.push_str("</tr>");
    }
    page.contents.push_str("</tbody></table>");
    Ok(())
}
