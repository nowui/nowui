//! 表头与单元格按同一列序配对。原行可以按任意顺序书写字段。
use super::{
    Input, inside,
    list::{row_field, separate},
    state::quoted,
};
use nowui_ir::client::StaticTable;
use std::collections::HashSet;

impl Input {
    pub(super) fn valid_table(&self, table: &StaticTable) -> bool {
        let cols = &table.columns_span;
        let count = table.columns.len();
        // 页身份、Page、Table、各列表头和每行及其单元格。
        if !(1..=509).contains(&count)
            || table.rows.is_empty()
            || table.rows.len() > (512 - 3 - count) / (count + 1)
            || table.row_key.is_empty()
            || table.row_key == "__proto__"
            || !self.valid_collection(
                (&table.span, &table.tag_span, &table.import_span),
                (&table.items_span, &table.source_span, &table.array_span),
                (&table.key_span, &table.row_key),
            )
            || table.items_span.end.max(table.key_span.end) >= table.span.end
            || !inside(&table.span, cols)
            || table.tag_span.end >= cols.start
            || cols.end >= table.span.end
            || !separate(cols, &table.items_span)
            || !separate(cols, &table.key_span)
        {
            return false;
        }
        let mut bytes = 0;
        let mut names = HashSet::new();
        let mut end = cols.start;
        for col in &table.columns {
            let key = &col.col_key_span;
            let title = &col.title_span;
            bytes += col.title.len();
            if bytes > 49_152
                || col.col_key.is_empty()
                || col.col_key == "__proto__"
                || !names.insert(&col.col_key)
                || !col
                    .title
                    .chars()
                    .any(|c| !c.is_whitespace() && c != '\u{feff}')
                || !inside(cols, &col.span)
                || col.span.start <= end
                || col.span.end >= cols.end
                || !inside(&col.span, key)
                || !inside(&col.span, title)
                || key.start.min(title.start) <= col.span.start
                || key.end.max(title.end) >= col.span.end
                || !separate(key, title)
                || !quoted(key, &col.col_key)
                || !quoted(title, &col.title)
            {
                return false;
            }
            end = col.span.end;
        }
        valid_rows(table, bytes)
    }
}

fn valid_rows(table: &StaticTable, mut bytes: usize) -> bool {
    let mut keys = HashSet::new();
    let mut fields = Vec::with_capacity(table.columns.len() + 1);
    let mut end = table.array_span.start;
    for row in &table.rows {
        bytes += row.key.len();
        if row.cells.len() != table.columns.len()
            || row.key.is_empty()
            || !keys.insert(&row.key)
            || !inside(&table.array_span, &row.span)
            || row.span.start <= end
            || row.span.end >= table.array_span.end
            || !row_field(
                &row.span,
                &table.row_key,
                &row.key_field_span,
                &row.key,
                &row.key_span,
            )
        {
            return false;
        }
        fields.clear();
        fields.push((row.key_field_span.start, row.key_span.end));
        for (col, cell) in table.columns.iter().zip(&row.cells) {
            bytes += cell.text.len();
            if bytes > 49_152 || col.col_key != cell.field {
                return false;
            }
            if cell.field == table.row_key {
                // 显式展示行键时必须来自该行同一处赋值。
                if cell.text != row.key
                    || cell.field_span != row.key_field_span
                    || cell.text_span != row.key_span
                {
                    return false;
                }
            } else {
                if !row_field(
                    &row.span,
                    &cell.field,
                    &cell.field_span,
                    &cell.text,
                    &cell.text_span,
                ) {
                    return false;
                }
                fields.push((cell.field_span.start, cell.text_span.end));
            }
        }
        fields.sort_unstable();
        if fields.windows(2).any(|pair| pair[0].1 >= pair[1].0) {
            return false;
        }
        end = row.span.end;
    }
    true
}
