//! 把已解码的工作表核对为一个创建请求。宿主负责核准原文件、读取范围和映射，
//! 另行确认读取结束。预览不分配业务键，不取得执行权限，也不确认整份文件已读完。
use super::{Error, MAX_REQUEST_BYTES, Trace, create, input};
use nowui_ir::{
    Action, ApiPlan, Create,
    sheet::{
        BoundCell, Cell, ColumnMap, CreateSheet, Item, Layer, Limits, SheetError, SheetSource,
        Site, Value,
    },
};
use serde_json::{Map, Value as Json, value::RawValue};
use std::collections::{BTreeMap, BTreeSet};

#[derive(PartialEq, Eq)]
pub struct Row<'a> {
    pub number: u32,
    pub item: Item,
    pub cells: &'a [Cell<'a>],
}

#[derive(PartialEq, Eq)]
pub struct Sheet<'a> {
    pub source: SheetSource<'a>,
    pub layer: Layer,
    pub limits: Limits,
    pub header_row: u32,
    pub headers: &'a [Cell<'a>],
    pub mapping: &'a [ColumnMap<'a>],
    pub rows: &'a [Row<'a>],
}

/// 原项清单由调用方独立给出。每个父项都须有子项数，空组明确填零。
pub struct Batch<'a> {
    pub file_revision: &'a str,
    pub mapping_revision: &'a str,
    pub child_counts: &'a [u32],
    pub sheets: &'a [Sheet<'a>],
}

/// 仅在当前核准范围内使用。正文按父子下标归组，实格按读取顺序保留原始位置和类型。
pub struct Preview<'a> {
    pub body: String,
    pub cells: Vec<BoundCell<'a, 'a>>,
}

#[derive(Debug)]
pub enum Issue<'a> {
    Sheet(SheetError<'a>),
    Row(Site<'a>, Error),
    Missing(Item),
    Batch(Error),
}

fn decode(cell: &BoundCell<'_, '_>, bytes: &mut usize) -> super::Result<Json> {
    let raw = match cell.value {
        Value::Inline(s) | Value::Shared(s) => {
            serde_json::to_string(s).map_err(|_| Error::Input)?
        }
        Value::Number(n) => n.to_owned(),
        Value::Boolean(b) => b.to_string(),
        Value::Formula | Value::Unsupported => return Err(Error::Input),
    };
    *bytes = bytes.checked_sub(raw.len()).ok_or(Error::Limit)?;
    let raw = RawValue::from_string(raw).map_err(|_| Error::Input)?;
    input::request_value(cell.field, &raw, cell.input.input_constraint.as_deref())
}

fn check_counts(c: &Create, counts: &[u32]) -> super::Result<usize> {
    let mut total = counts.len();
    if total < c.parent.min_items as usize || total > c.parent.max_items as usize {
        return Err(Error::Input);
    }
    for &count in counts {
        if !(c.child.min_items..=c.child.max_items).contains(&count) {
            return Err(Error::Input);
        }
        total += count as usize;
        if total > c.max_total_items as usize {
            return Err(Error::Limit);
        }
    }
    Ok(total)
}

// 按独立清单逐个取回。缺少父项或子项时保留缺失路径，不虚构工作表坐标。
fn arrange<'a>(
    c: &Create,
    counts: &[u32],
    mut rows: BTreeMap<Item, Map<String, Json>>,
) -> Result<String, Issue<'a>> {
    let mut parents = Vec::with_capacity(counts.len());
    for (index, &count) in counts.iter().enumerate() {
        let i = index as u32;
        let parent = Item::Parent(i);
        let mut fields = rows.remove(&parent).ok_or(Issue::Missing(parent))?;
        let mut children = Vec::with_capacity(count as usize);
        for j in 0..count {
            let child = Item::Child(i, j);
            children.push(Json::Object(
                rows.remove(&child).ok_or(Issue::Missing(child))?,
            ));
        }
        fields.insert(c.child.items.clone(), Json::Array(children));
        parents.push(fields);
    }
    serde_json::to_string(&BTreeMap::from([(&c.parent.items, parents)]))
        .map_err(|_| Issue::Batch(Error::Input))
}

/// plan 须为宿主已验证构建并装载的原件。只接受直接创建根。
pub fn preview<'a>(
    plan: &'a ApiPlan,
    application: &str,
    operation: &str,
    batch: &Batch<'a>,
) -> Result<Preview<'a>, Issue<'a>> {
    let command = plan
        .atomic_command(application, operation)
        .ok_or(Issue::Batch(Error::Plan))?;
    let Action::Create(c) = &command.root.action else {
        return Err(Issue::Batch(Error::Plan));
    };
    if !command.root.service_calls.is_empty() || command.root.access.is_some() {
        return Err(Issue::Batch(Error::Plan));
    }
    create::validate(plan, c).map_err(Issue::Batch)?;
    let total = check_counts(c, batch.child_counts).map_err(Issue::Batch)?;
    if batch.sheets.len() > input::MAX_ITEMS {
        return Err(Issue::Batch(Error::Limit));
    }
    let limit = MAX_REQUEST_BYTES.min(plan.max_request_bytes as usize);
    let mut bytes = limit;
    let mut sheets = BTreeSet::new();
    let mut rows = BTreeMap::new();
    let mut cells = Vec::new();
    for sheet in batch.sheets {
        let source = sheet.source;
        if source.file_revision != batch.file_revision
            || source.mapping_revision != batch.mapping_revision
            || !sheets.insert(source.sheet_id)
        {
            return Err(Issue::Batch(Error::Conflict));
        }
        let mut limits = sheet.limits;
        limits.bytes = limits.bytes.min(limit);
        let mut bound = CreateSheet::bind(
            &command,
            sheet.layer,
            source,
            limits,
            sheet.header_row,
            sheet.headers,
            sheet.mapping,
        )
        .map_err(Issue::Sheet)?;
        for row in sheet.rows {
            let site = Site {
                source,
                row: row.number,
                column: None,
                item: Some(row.item),
            };
            if rows.contains_key(&row.item) {
                return Err(Issue::Row(site, Error::Conflict));
            }
            let expected = match row.item {
                Item::Parent(i) => (i as usize) < batch.child_counts.len(),
                Item::Child(i, j) => batch.child_counts.get(i as usize).is_some_and(|&n| j < n),
            };
            if !expected || rows.len() == total {
                return Err(Issue::Row(site, Error::Input));
            }
            let mut fields = Map::new();
            for cell in bound
                .row(row.number, row.item, row.cells)
                .map_err(Issue::Sheet)?
            {
                let value = decode(&cell, &mut bytes).map_err(|e| Issue::Row(cell.site, e))?;
                fields.insert(cell.input.input.clone(), value);
                cells.push(cell);
            }
            rows.insert(row.item, fields);
        }
    }

    let body = arrange(c, batch.child_counts, rows)?;
    if body.len() > limit {
        return Err(Issue::Batch(Error::Limit));
    }
    // 沿用原入口核对整个原子请求，包括两层共用的实际列组合上限。
    let mut trace = Trace::start(&plan.build_id, operation);
    let request = input::split(&command.root.action, &body, &mut trace).map_err(Issue::Batch)?;
    create::draft(plan, c, &request.rows, &mut trace).map_err(Issue::Batch)?;
    Ok(Preview { body, cells })
}

mod controlled;
pub use controlled::{PreviewApproval, ReadState, controlled_preview};

#[cfg(feature = "sheet-reader")]
pub mod xlsx;
