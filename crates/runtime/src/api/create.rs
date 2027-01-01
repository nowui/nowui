//! 每个原父项先分配一个键，子项只引用所属父项的键。按实际列集合生成有界的父、子写入。
use nowui_ir::{ApiPlan, Create, Field, FieldKind, Insert, Model, quote_identifier as quote};
use serde_json::Value;
use std::collections::HashSet;
use tokio_postgres::types::Type;
use uuid::Uuid;

use super::{
    Error, Grant, Result, Trace,
    access::allow,
    command_result::Pending,
    db::{Bindings, BoundSql, json_value},
    decimal, field,
    input::{self, Object},
    model, primary_key,
    trace::Statement,
    write::{Batch, Change, Groups, MAX_GROUPS, Write},
};

struct Target<'a> {
    table: &'a Model,
    spec: &'a Insert,
    key: &'a Field,
    generated: &'a Field,
    columns: Vec<&'a Field>,
    kind: &'static str,
}

impl<'a> Target<'a> {
    fn new(
        plan: &'a ApiPlan,
        spec: &'a Insert,
        generated: &str,
        kind: &'static str,
    ) -> Result<Self> {
        let table = model(plan, &spec.model)?;
        let key = primary_key(table)?;
        let generated = field(table, generated)?;
        let mut columns = Vec::new();
        for value in &spec.values {
            columns.push(field(table, &value.field)?);
        }
        Ok(Self {
            table,
            spec,
            key,
            generated,
            columns,
            kind,
        })
    }

    fn validate(&self) -> Result<()> {
        if self.spec.key != self.key.name
            || self.spec.min_items > self.spec.max_items
            || self.spec.max_items > input::MAX_ITEMS as u32
            || self.columns.len() > 32
        {
            return Err(Error::Plan);
        }
        let mut assigned = HashSet::from([&self.generated.name]);
        let mut inputs = HashSet::new();
        for (source, column) in self.spec.values.iter().zip(&self.columns) {
            decimal::reject_non_projection(column)?;
            input::validate_constraint(column, source.input_constraint.as_deref())?;
            if !assigned.insert(&column.name)
                || !inputs.insert(&source.input)
                || column.kind.is_system()
                || matches!(column.kind, FieldKind::PrimaryKey | FieldKind::Reference)
                || source.optional && column.default.is_none()
            {
                return Err(Error::Plan);
            }
        }
        for column in &self.table.fields {
            if !column.kind.is_system()
                && column.kind != FieldKind::PrimaryKey
                && !assigned.contains(&column.name)
                && column.default.is_none()
            {
                return Err(Error::Plan);
            }
        }
        Ok(())
    }

    fn row(&self, Object(mut row): Object<'_>) -> Result<Row> {
        let mut fields = Vec::new();
        for (i, source) in self.spec.values.iter().enumerate() {
            let Some(raw) = row.remove(&source.input) else {
                if source.optional {
                    continue;
                }
                return Err(Error::Input);
            };
            fields.push((
                i,
                input::request_value(self.columns[i], raw, source.input_constraint.as_deref())?,
            ));
        }
        if !row.is_empty() {
            return Err(Error::Input);
        }
        Ok(fields)
    }

    fn batch(&self, mask: Vec<usize>, rows: Vec<Change>) -> Result<Write> {
        let mut args = Bindings::default();
        let keys = args.push_array(rows.iter().map(|r| r.key).collect(), Type::UUID_ARRAY);
        let mut params = vec![keys];
        let mut fields = vec![self.generated];
        fields.extend(mask.into_iter().map(|i| self.columns[i]));
        let mut columns = vec![self.key.name.clone()];
        let mut names = Vec::new();
        let mut returning = Vec::new();
        for (i, column) in fields.iter().enumerate() {
            let values: Vec<_> = rows.iter().map(|row| &row.values[i]).collect();
            params.push(args.array(column, &values)?);
            let name = quote(&column.column);
            returning.push(json_value(&name, column));
            names.push(name);
            columns.push(column.name.clone());
        }
        let key = quote(&self.key.column);
        let version = self
            .table
            .fields
            .iter()
            .find(|f| f.kind == FieldKind::Version)
            .ok_or(Error::Plan)?;
        // 缺省列不进 INSERT，使用已核验的数据库创建默认值。
        let sql = format!(
            "INSERT INTO {} ({key}, {}) SELECT * FROM unnest({})
            RETURNING {key}, {}, json_build_array({})",
            quote(&self.table.table),
            names.join(", "),
            params.join(", "),
            quote(&version.column),
            returning.join(", ")
        );
        let statement = Statement::write(
            self.kind,
            columns,
            rows.iter().map(|r| r.index).collect(),
            &args,
        );
        Ok(Write {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            expected: rows,
        })
    }
}

fn targets<'a>(plan: &'a ApiPlan, c: &'a Create) -> Result<(Target<'a>, Target<'a>)> {
    Ok((
        Target::new(plan, &c.parent, &c.path.field, "insertParent")?,
        Target::new(plan, &c.child, &c.foreign_key.field, "insertChild")?,
    ))
}

pub(super) fn validate(plan: &ApiPlan, c: &Create) -> Result<()> {
    let (parent, child) = targets(plan, c)?;
    parent.validate()?;
    child.validate()?;
    let path = parent.generated;
    let fk = child.generated;
    if c.parent.min_items == 0
        || !(1..=input::MAX_ITEMS as u32).contains(&c.max_total_items)
        || c.parent.min_items * (1 + c.child.min_items) > c.max_total_items
        || c.parent.values.iter().any(|v| v.input == c.child.items)
        || path.kind != FieldKind::Text
        || c.path.prefix.contains('\0')
        || path
            .max_length
            .is_none_or(|max| c.path.prefix.chars().count() + 36 > max as usize)
        || c.foreign_key.model != c.child.model
        || c.foreign_key.via.is_some()
        || fk.kind != FieldKind::Reference
        || fk.nullable
        || fk.references.as_ref() != Some(&c.parent.model)
    {
        return Err(Error::Plan);
    }
    Ok(())
}

// 先按合同解码，顺序和缺项一直保留到受理。不能把预分配的键或 SQL 分组纳入原意图。
type Row = Vec<(usize, Value)>;
pub(super) struct Draft<'a> {
    spec: &'a Create,
    parent: Target<'a>,
    child: Target<'a>,
    rows: Vec<(Row, Vec<Row>)>,
    count: usize,
}

pub(super) fn draft<'a>(
    plan: &'a ApiPlan,
    c: &'a Create,
    rows: &[&str],
    trace: &mut Trace,
) -> Result<Draft<'a>> {
    let (parent, child) = targets(plan, c)?;
    let mut paths: Vec<_> = (0..rows.len()).map(|i| vec![i]).collect();
    let mut nested_rows = Vec::with_capacity(rows.len());
    for (i, raw) in rows.iter().enumerate() {
        let mut item = input::object(raw)?;
        let nested = item.0.remove(&c.child.items).ok_or(Error::Input)?;
        let items = input::items(nested, c.child.min_items, c.child.max_items)?;
        if paths.len() + items.len() > c.max_total_items as usize {
            return Err(Error::Limit);
        }
        paths.extend((0..items.len()).map(|j| vec![i, j]));
        nested_rows.push((item, items));
    }
    let count = paths.len();
    trace.input_count = Some(count);
    trace.input_paths = Some(paths);
    let mut parsed = Vec::with_capacity(rows.len());
    let mut masks = HashSet::new();
    for (item, items) in nested_rows {
        let p = parent.row(item)?;
        let children = items
            .into_iter()
            .map(|entry| child.row(input::object(entry)?))
            .collect::<Result<Vec<_>>>()?;
        for (is_parent, row) in
            std::iter::once((true, &p)).chain(children.iter().map(|r| (false, r)))
        {
            masks.insert((is_parent, row.iter().map(|x| x.0).collect::<Vec<_>>()));
        }
        if masks.len() > MAX_GROUPS {
            return Err(Error::Limit);
        }
        parsed.push((p, children));
    }
    Ok(Draft {
        spec: c,
        parent,
        child,
        rows: parsed,
        count,
    })
}

fn change(groups: &mut Groups, index: usize, key: Uuid, generated: String, row: Row) {
    let mut values = vec![Value::String(generated)];
    let mut mask = Vec::new();
    for (column, value) in row {
        mask.push(column);
        values.push(value);
    }
    groups.entry(mask).or_default().push(Change {
        index,
        key,
        version: 1,
        values,
    });
}

impl<'a> Draft<'a> {
    pub(super) fn allocate(self) -> Result<Batch<'a>> {
        let ids: Vec<_> = (0..self.count).map(|_| Uuid::new_v4()).collect();
        if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            return Err(Error::Database);
        }
        let parent_count = self.rows.len();
        let mut index = parent_count;
        let mut parents = Groups::new();
        let mut children = Groups::new();
        for (i, (row, items)) in self.rows.into_iter().enumerate() {
            let key = ids[i];
            change(
                &mut parents,
                i,
                key,
                format!("{}{key}", self.spec.path.prefix),
                row,
            );
            for item in items {
                change(&mut children, index, ids[index], key.to_string(), item);
                index += 1;
            }
        }
        let mut batches = Vec::new();
        for (target, groups) in [(self.parent, parents), (self.child, children)] {
            for (mask, items) in groups {
                batches.push(target.batch(mask, items)?);
            }
        }
        Ok(Batch::new(
            batches,
            Some(Pending::new(&self.spec.result, ids, parent_count)),
        ))
    }

    #[cfg(feature = "security-openssl")]
    pub(super) fn digest(&self, build: &str, operation: &str) -> Result<String> {
        fn fields<'b>(target: &'b Target<'_>, row: &'b Row) -> Vec<(&'b String, &'b Value)> {
            row.iter()
                .map(|(i, v)| (&target.columns[*i].id, v))
                .collect()
        }
        let rows = self
            .rows
            .iter()
            .map(|(p, children)| {
                (
                    fields(&self.parent, p),
                    children
                        .iter()
                        .map(|r| fields(&self.child, r))
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>();
        nowui_ir::digest(&(
            "create",
            1,
            build,
            operation,
            &self.parent.table.id,
            &self.child.table.id,
            rows,
        ))
        .map_err(|_| Error::Plan)
    }

    pub(super) fn uses(&self) -> Uses {
        let columns = |target: &Target<'_>, row: &Row| {
            row.iter()
                .map(|(i, _)| target.columns[*i].id.clone())
                .collect::<Vec<_>>()
        };
        Uses {
            rows: self
                .rows
                .iter()
                .map(|(p, items)| {
                    (
                        columns(&self.parent, p),
                        items.iter().map(|r| columns(&self.child, r)).collect(),
                    )
                })
                .collect(),
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Uses {
    rows: Vec<(Vec<String>, Vec<Vec<String>>)>,
}

pub(super) fn authorize(
    plan: &ApiPlan,
    c: &Create,
    grant: &Grant,
    uses: Option<&Uses>,
) -> Result<()> {
    let (parent, child) = targets(plan, c)?;
    for target in [&parent, &child] {
        if !grant.create.contains(&target.table.name) {
            return Err(Error::Forbidden);
        }
        allow(&grant.write, target.table, target.generated)?;
    }
    allow(&grant.read, parent.table, parent.key)?;
    allow(&grant.join, parent.table, parent.key)?;
    allow(&grant.join, child.table, child.generated)?;
    let Some(uses) = uses else { return Ok(()) };
    uses.check(&parent, &child, c, grant)
}

impl Uses {
    #[cfg(feature = "security-openssl")]
    pub(super) fn len(&self) -> usize {
        self.rows.len()
    }

    fn check(
        &self,
        parent: &Target<'_>,
        child: &Target<'_>,
        c: &Create,
        grant: &Grant,
    ) -> Result<()> {
        let check = |target: &Target<'_>, cols: &[String]| -> Result<()> {
            let mut used = cols.iter().peekable();
            for (field, source) in target.columns.iter().zip(&target.spec.values) {
                if used.next_if(|id| **id == field.id).is_some() {
                    allow(&grant.write, target.table, field)?;
                } else if !source.optional {
                    return Err(Error::Protection);
                }
            }
            if used.next().is_some() {
                return Err(Error::Protection);
            }
            Ok(())
        };
        if !(c.parent.min_items..=c.parent.max_items).contains(&(self.rows.len() as u32)) {
            return Err(Error::Protection);
        }
        let mut count = self.rows.len();
        for (p, children) in &self.rows {
            count += children.len();
            if count > c.max_total_items as usize
                || !(c.child.min_items..=c.child.max_items).contains(&(children.len() as u32))
            {
                return Err(Error::Protection);
            }
            check(parent, p)?;
            for child_row in children {
                check(child, child_row)?;
            }
        }
        Ok(())
    }
}

pub(super) fn prepare<'a>(
    plan: &'a ApiPlan,
    c: &'a Create,
    grant: &Grant,
    rows: &[&str],
    trace: &mut Trace,
) -> Result<Batch<'a>> {
    let draft = draft(plan, c, rows, trace)?;
    authorize(plan, c, grant, Some(&draft.uses()))?;
    draft.allocate()
}
