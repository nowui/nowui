//! 只绑定已解码的创建输入。宿主核准文件、映射、工作表与原项归属，
//! 读取器在解压和解码前另限资源。这里不执行公式、不展开稀疏坐标、不补默认值。
use crate::{Action, AtomicCommand, Create, Field, FieldKind, InsertValue, ModelWrite};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SheetSource<'a> {
    pub file_revision: &'a str,
    pub mapping_revision: &'a str,
    pub sheet_id: &'a str,
}

/// 每张表的绝对行列上限（从 1 计），以及含表头在内的实格数和解码原文字节预算。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_row: u32,
    pub max_column: u32,
    pub cells: usize,
    pub bytes: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Layer {
    Parent,
    Child,
}

/// 下标从零开始，不按工作表行号、显示值或处理次序推断。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Item {
    Parent(u32),
    Child(u32, u32),
}

#[derive(PartialEq, Eq)]
pub struct ColumnMap<'a> {
    pub header: &'a str,
    /// 完整请求路径，含父数组及适用的子数组。
    pub path: &'a str,
    pub field_id: &'a str,
    pub kind: FieldKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Value<'a> {
    Inline(&'a str),
    Shared(&'a str),
    /// 保留数字原文。安全范围和局部限制仍交给原请求校验。
    Number(&'a str),
    Boolean(bool),
    Formula,
    Unsupported,
}

impl Value<'_> {
    fn matches(self, kind: FieldKind) -> bool {
        match (kind, self) {
            (FieldKind::Text, Self::Inline(_) | Self::Shared(_))
            | (FieldKind::Boolean, Self::Boolean(_)) => true,
            // 不能把数值格里的 null 交给可空字段，也不能先取浮点近似值。
            (FieldKind::Integer, Self::Number(raw)) => {
                let digits = raw.strip_prefix('-').unwrap_or(raw);
                !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
            }
            _ => false,
        }
    }
}

#[derive(PartialEq, Eq)]
pub struct Cell<'a> {
    pub column: u32,
    pub value: Value<'a>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Site<'a> {
    pub source: SheetSource<'a>,
    pub row: u32,
    /// 整行错误或无对应表头时不虚构列号。
    pub column: Option<u32>,
    pub item: Option<Item>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Problem {
    Source,
    Limit,
    Header,
    Mapping,
    Missing,
    Duplicate,
    Type,
    Path,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SheetError<'a> {
    pub site: Site<'a>,
    pub problem: Problem,
}

impl<'a> Site<'a> {
    fn error(self, problem: Problem) -> SheetError<'a> {
        SheetError {
            site: self,
            problem,
        }
    }
    fn at(self, column: u32) -> Self {
        Self {
            column: Some(column),
            ..self
        }
    }
}

pub struct BoundCell<'a, 'v> {
    pub site: Site<'a>,
    pub header_row: u32,
    pub field: &'a Field,
    pub input: &'a InsertValue,
    pub value: Value<'v>,
}

pub struct CreateSheet<'a> {
    source: SheetSource<'a>,
    layer: Layer,
    create: &'a Create,
    columns: BTreeMap<u32, (&'a Field, &'a InsertValue)>,
    limits: Limits,
    header_row: u32,
    last_row: u32,
    items: BTreeSet<Item>,
}

impl Limits {
    fn check<'a>(&mut self, site: Site<'a>, cells: &[Cell<'_>]) -> Result<(), SheetError<'a>> {
        if site.row == 0
            || site.row > self.max_row
            || cells.len() > self.max_column as usize
            || cells.len() > self.cells
        {
            return Err(site.error(Problem::Limit));
        }
        self.cells -= cells.len();
        for cell in cells {
            let at = site.at(cell.column);
            if cell.column == 0 || cell.column > self.max_column {
                return Err(at.error(Problem::Limit));
            }
            let size = match cell.value {
                Value::Inline(s) | Value::Shared(s) | Value::Number(s) => s.len(),
                Value::Boolean(_) => 0,
                Value::Formula | Value::Unsupported => return Err(at.error(Problem::Type)),
            };
            self.bytes = self
                .bytes
                .checked_sub(size)
                .ok_or(at.error(Problem::Limit))?;
        }
        Ok(())
    }
}

fn header_columns<'a, 'v>(
    site: Site<'a>,
    headers: &[Cell<'v>],
) -> Result<BTreeMap<&'v str, u32>, SheetError<'a>> {
    let mut names = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for header in headers {
        let at = site.at(header.column);
        let (Value::Inline(name) | Value::Shared(name)) = header.value else {
            return Err(at.error(Problem::Header));
        };
        if name.is_empty()
            || !seen.insert(header.column)
            || names.insert(name, header.column).is_some()
        {
            return Err(at.error(Problem::Header));
        }
    }
    Ok(names)
}

impl<'a> CreateSheet<'a> {
    /// command 取自已核计划的 atomic_command。每张表只要求本层必填输入。
    pub fn bind(
        command: &AtomicCommand<'a>,
        layer: Layer,
        source: SheetSource<'a>,
        mut limits: Limits,
        header_row: u32,
        headers: &[Cell<'_>],
        mapping: &[ColumnMap<'_>],
    ) -> Result<Self, SheetError<'a>> {
        let site = Site {
            source,
            row: header_row,
            column: None,
            item: None,
        };
        if [
            source.file_revision,
            source.mapping_revision,
            source.sheet_id,
        ]
        .iter()
        .any(|s| s.is_empty())
        {
            return Err(site.error(Problem::Source));
        }
        limits.check(site, headers)?;
        let Action::Create(create) = &command.root.action else {
            return Err(site.error(Problem::Mapping));
        };
        let write = command
            .writes
            .iter()
            .find(|w| {
                matches!(
                    (layer, w.site),
                    (Layer::Parent, ModelWrite::CreateParent(_))
                        | (Layer::Child, ModelWrite::CreateChild(_))
                )
            })
            .ok_or(site.error(Problem::Mapping))?;
        let insert = match layer {
            Layer::Parent => &create.parent,
            Layer::Child => &create.child,
        };
        if write.model.module_id != command.root.provider_id()
            || write.model.name != insert.model
            || mapping.is_empty()
            || mapping.len() > insert.values.len()
        {
            return Err(site.error(Problem::Mapping));
        }
        let names = header_columns(site, headers)?;
        let mut columns = BTreeMap::new();
        let mut mapped = BTreeSet::new();
        for m in mapping {
            let &column = names.get(m.header).ok_or(site.error(Problem::Header))?;
            let at = site.at(column);
            let mut path = m.path.split('.');
            if path.next() != Some(&create.parent.items)
                || layer == Layer::Child && path.next() != Some(&create.child.items)
            {
                return Err(at.error(Problem::Mapping));
            }
            let name = path
                .next()
                .filter(|_| path.next().is_none())
                .ok_or(at.error(Problem::Mapping))?;
            let input = insert
                .values
                .iter()
                .find(|v| v.input == name)
                .ok_or(at.error(Problem::Mapping))?;
            let field = write
                .model
                .fields
                .iter()
                .find(|f| {
                    f.name == input.field
                        && f.id == m.field_id
                        && f.kind == m.kind
                        && f.sensitive.is_none()
                })
                .ok_or(at.error(Problem::Mapping))?;
            if !matches!(
                field.kind,
                FieldKind::Text | FieldKind::Boolean | FieldKind::Integer
            ) {
                return Err(at.error(Problem::Type));
            }
            if !mapped.insert(&input.input) || columns.insert(column, (field, input)).is_some() {
                return Err(at.error(Problem::Duplicate));
            }
        }
        if insert
            .values
            .iter()
            .any(|v| !v.optional && !mapped.contains(&v.input))
        {
            return Err(site.error(Problem::Missing));
        }
        Ok(Self {
            source,
            layer,
            create,
            columns,
            limits,
            header_row,
            last_row: header_row,
            items: BTreeSet::new(),
        })
    }

    /// 仅传已选列的实格。返回原格与原声明供逐项核值，跨表归组、总量和实际列组合仍由创建入口核实。
    pub fn row<'v>(
        &mut self,
        row: u32,
        item: Item,
        cells: &[Cell<'v>],
    ) -> Result<Vec<BoundCell<'a, 'v>>, SheetError<'a>> {
        let site = Site {
            source: self.source,
            row,
            column: None,
            item: Some(item),
        };
        self.limits.check(site, cells)?;
        let c = self.create;
        let valid = match (self.layer, item) {
            (Layer::Parent, Item::Parent(i)) => i < c.parent.max_items,
            (Layer::Child, Item::Child(i, j)) => i < c.parent.max_items && j < c.child.max_items,
            _ => false,
        };
        if !valid || row <= self.last_row {
            return Err(site.error(Problem::Path));
        }
        if self.items.len() >= c.max_total_items as usize {
            return Err(site.error(Problem::Limit));
        }
        if !self.items.insert(item) {
            return Err(site.error(Problem::Duplicate));
        }
        self.last_row = row;
        let mut result = Vec::with_capacity(cells.len().min(self.columns.len()));
        let mut seen = BTreeSet::new();
        for cell in cells {
            let at = site.at(cell.column);
            let &(field, input) = self
                .columns
                .get(&cell.column)
                .ok_or(at.error(Problem::Mapping))?;
            if !seen.insert(cell.column) {
                return Err(at.error(Problem::Duplicate));
            }
            if !cell.value.matches(field.kind) {
                return Err(at.error(Problem::Type));
            }
            result.push(BoundCell {
                site: at,
                header_row: self.header_row,
                field,
                input,
                value: cell.value,
            });
        }
        for (&col, (_, input)) in &self.columns {
            if !input.optional && !seen.contains(&col) {
                return Err(site.at(col).error(Problem::Missing));
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: Site<'static> = Site {
        source: SheetSource {
            file_revision: "f",
            mapping_revision: "m",
            sheet_id: "s",
        },
        row: 2,
        column: None,
        item: None,
    };
    fn cell(column: u32, value: Value<'_>) -> Cell<'_> {
        Cell { column, value }
    }

    #[test]
    fn number_cells_are_never_coerced() {
        for raw in ["", "null", " 0", "1.0000000000000001", "1e-400"] {
            assert!(!Value::Number(raw).matches(FieldKind::Integer));
        }
        assert!(Value::Number("-8").matches(FieldKind::Integer));
        assert!(!Value::Inline("0").matches(FieldKind::Integer));
    }

    #[test]
    fn headers_keep_original_coordinates_and_text() {
        let a = header_columns(
            HEADER,
            &[cell(4, Value::Shared("x")), cell(1, Value::Inline(" x"))],
        )
        .unwrap();
        assert_eq!(a["x"], 4);
        assert_eq!(a[" x"], 1);
        for second in [cell(3, Value::Shared("x")), cell(1, Value::Inline("y"))] {
            let col = second.column;
            let err = header_columns(HEADER, &[cell(1, Value::Inline("x")), second]).unwrap_err();
            assert_eq!(err.site, HEADER.at(col));
            assert_eq!(err.problem, Problem::Header);
        }
    }

    #[test]
    fn limits_apply_before_sparse_expansion_and_across_rows() {
        let mut limits = Limits {
            max_row: 10,
            max_column: 5,
            cells: 2,
            bytes: 4,
        };
        let far = Site {
            row: u32::MAX,
            ..HEADER
        };
        assert_eq!(limits.check(far, &[]).unwrap_err().problem, Problem::Limit);
        let mut sparse = limits;
        let err = sparse
            .check(HEADER, &[cell(u32::MAX, Value::Boolean(false))])
            .unwrap_err();
        assert_eq!(err.site, HEADER.at(u32::MAX));
        limits
            .check(HEADER, &[cell(1, Value::Shared("😀"))])
            .unwrap();
        let next = Site { row: 3, ..HEADER };
        let mut copy = limits;
        assert_eq!(
            copy.check(next, &[cell(4, Value::Number("0"))])
                .unwrap_err()
                .site,
            next.at(4)
        );
        limits.check(next, &[cell(4, Value::Inline(""))]).unwrap();
        assert_eq!(
            limits
                .check(next, &[cell(1, Value::Boolean(false))])
                .unwrap_err()
                .problem,
            Problem::Limit
        );
    }
}
