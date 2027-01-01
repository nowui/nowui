//! 核对同一次固定集合、直接行参数和逐项原值。展示只读取正文。
use super::{Input, has_label, inside, state::quoted};
use nowui_ir::{
    SourceSpan,
    client::{ListRow, StaticIndexList, StaticList, TextReference},
};
use std::collections::HashSet;

fn width(span: &SourceSpan, name: &str) -> bool {
    span.start < span.end && (span.end - span.start) as usize >= name.encode_utf16().count()
}

pub(super) fn separate(a: &SourceSpan, b: &SourceSpan) -> bool {
    a.end < b.start || b.end < a.start
}

impl Input {
    pub(super) fn valid_list(&self, list: &StaticList) -> bool {
        !list.rows.is_empty() && self.valid_list_read(list) && valid_rows(list, &mut 0)
    }

    pub(super) fn valid_index_list(&self, index: &StaticIndexList) -> bool {
        let root = &self.page.root;
        if index.sections.is_empty()
            || !self.collection_tag(&root.span, &index.span, &index.tag_span, &index.import_span)
            || index.span.start <= root.tag_span.end
            || index.span.end >= root.span.end
        {
            return false;
        }
        let mut nodes = 3;
        let mut bytes = 0;
        let mut end = index.tag_span.end;
        let mut values = HashSet::new();
        let mut declarations = Vec::new();
        for part in &index.sections {
            let list = &part.list;
            let (value, label) = (&part.value_span, &part.label_span);
            nodes += 2 + list.rows.len();
            bytes += part.value.len() + part.label.len();
            if nodes > 512
                || bytes > 49_152
                || !has_label(&part.value)
                || !values.insert(&part.value)
                || !has_label(&part.label)
                || !self.collection_tag(&index.span, &part.span, &part.tag_span, &part.import_span)
                || part.span.start <= end
                || part.span.end >= index.span.end
                || !inside(&part.span, value)
                || !inside(&part.span, label)
                || !separate(value, label)
                || part.tag_span.end >= value.start.min(label.start)
                || !quoted(value, &part.value)
                || !quoted(label, &part.label)
                || !inside(&part.span, &list.span)
                || list.span.end >= part.span.end
                || list.span.start <= value.end.max(label.end)
                || !self.valid_list_read(list)
                || part.empty_type_span.is_some() != list.rows.is_empty()
                || part.empty_type_span.as_ref().is_some_and(|ty| {
                    !inside(&self.page.setup_span, ty)
                        || list.source_span.end >= ty.start
                        || ty.end >= list.array_span.start
                        || !width(&list.array_span, "[]")
                })
                || !valid_rows(list, &mut bytes)
            {
                return false;
            }
            if list.source_span != list.array_span {
                declarations.push(part);
            }
            end = part.span.end;
        }
        // 段可以重排或复用同一原数组，但不同声明的范围不可交叠。
        declarations.sort_unstable_by_key(|part| part.list.source_span.start);
        declarations.windows(2).all(|pair| {
            let (a, b) = (pair[0], pair[1]);
            a.list.array_span.end < b.list.source_span.start
                || (a.empty_type_span == b.empty_type_span && same_array(&a.list, &b.list))
        })
    }

    fn collection_tag(
        &self,
        outer: &SourceSpan,
        span: &SourceSpan,
        name: &SourceSpan,
        import: &SourceSpan,
    ) -> bool {
        inside(outer, span)
            && inside(span, name)
            && span.start < name.start
            && self.imported(span, import)
            && separate(import, &self.page.span)
    }

    pub(super) fn valid_collection(
        &self,
        (span, tag, import): (&SourceSpan, &SourceSpan, &SourceSpan),
        (items, source, array): (&SourceSpan, &SourceSpan, &SourceSpan),
        (key, name): (&SourceSpan, &str),
    ) -> bool {
        let page = &self.page;
        let root = &page.root;
        let collection = if source == array {
            items == array
        } else {
            inside(&page.setup_span, source)
                && inside(&page.setup_span, array)
                && source.start > page.setup_span.start
                && source.end < array.start
                && array.end < page.render_span.start
        };
        collection
            && (self.entry.file != page.span.file || separate(&self.entry, &page.span))
            && separate(&page.path_span, &page.setup_span)
            && root.span.start < root.tag_span.start
            && separate(&root.import_span, &page.span)
            && self.collection_tag(&root.span, span, tag, import)
            && root.tag_span.end < span.start
            && span.end < root.span.end
            && inside(span, items)
            && inside(span, key)
            && separate(items, key)
            && tag.end < items.start.min(key.start)
            && quoted(key, name)
    }

    pub(super) fn valid_list_read(&self, list: &StaticList) -> bool {
        self.valid_collection(
            (&list.span, &list.tag_span, &list.import_span),
            (&list.items_span, &list.source_span, &list.array_span),
            (&list.key_span, &list.row_key),
        ) && list.items_span.end.max(list.key_span.end) < list.callback_span.start
            && self.valid_row_read(
                &list.span,
                &list.callback_span,
                &list.row_span,
                &list.text,
                &list.text_field,
            )
    }

    pub(super) fn valid_row_read(
        &self,
        collection: &SourceSpan,
        callback: &SourceSpan,
        row: &SourceSpan,
        text: &TextReference,
        field: &str,
    ) -> bool {
        let Some(receiver) = &text.receiver_span else {
            return false;
        };
        inside(collection, callback)
            && callback.end < collection.end
            && inside(callback, row)
            && row.end < text.span.start
            && self.collection_tag(callback, &text.span, &text.tag_span, &text.import_span)
            && text.span.end == callback.end
            && inside(&text.span, &text.expression_span)
            && text.tag_span.end < text.expression_span.start
            && text.expression_span.end < text.span.end
            && inside(&text.expression_span, receiver)
            && receiver.start == text.expression_span.start
            && receiver.end < text.field_span.start
            && inside(&text.expression_span, &text.field_span)
            && text.expression_span.end == text.field_span.end
            && width(&text.field_span, field)
    }
}

pub(super) fn row_field(
    row: &SourceSpan,
    name: &str,
    field: &SourceSpan,
    value: &str,
    span: &SourceSpan,
) -> bool {
    row_property(row, name, field, span) && quoted(span, value)
}

pub(super) fn row_property(
    row: &SourceSpan,
    name: &str,
    field: &SourceSpan,
    span: &SourceSpan,
) -> bool {
    inside(row, field)
        && row.start < field.start
        && width(field, name)
        && field.end < span.start
        && inside(row, span)
        && span.end < row.end
}

fn same_array(a: &StaticList, b: &StaticList) -> bool {
    // 按原列位置比较，两个列表可用不同列作键。
    a.source_span == b.source_span
        && a.array_span == b.array_span
        && a.rows.len() == b.rows.len()
        && a.rows.iter().zip(&b.rows).all(|(first, second)| {
            first.span == second.span && ordered(a, first) == ordered(b, second)
        })
}

type Column<'a> = (&'a str, &'a SourceSpan, &'a SourceSpan, &'a str);

fn ordered<'a>(list: &'a StaticList, row: &'a ListRow) -> [Column<'a>; 2] {
    let key = (
        list.row_key.as_str(),
        &row.key_field_span,
        &row.key_span,
        row.key.as_str(),
    );
    let text = (
        list.text_field.as_str(),
        &row.text_field_span,
        &row.text_span,
        row.text.as_str(),
    );
    if key.1.start < text.1.start {
        [key, text]
    } else {
        [text, key]
    }
}

fn valid_rows(list: &StaticList, bytes: &mut usize) -> bool {
    // 页身份、Page、List 和每行一个 Text 共用一页的预算。
    if list.rows.len() > 509
        || list.row_key == list.text_field
        || [&list.row_key, &list.text_field]
            .iter()
            .any(|s| s.is_empty() || *s == "__proto__")
    {
        return false;
    }
    let mut seen = HashSet::new();
    let mut end = list.array_span.start;
    for row in &list.rows {
        *bytes += row.key.len() + row.text.len();
        if *bytes > 49_152
            || row.key.is_empty()
            || !seen.insert(&row.key)
            || !inside(&list.array_span, &row.span)
            || row.span.start <= end
            || row.span.end >= list.array_span.end
            || !row_field(
                &row.span,
                &list.row_key,
                &row.key_field_span,
                &row.key,
                &row.key_span,
            )
            || !row_field(
                &row.span,
                &list.text_field,
                &row.text_field_span,
                &row.text,
                &row.text_span,
            )
            || !(row.key_span.end < row.text_field_span.start
                || row.text_span.end < row.key_field_span.start)
        {
            return false;
        }
        end = row.span.end;
    }
    true
}
