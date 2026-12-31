//! 每个原父项先分配一个键，子项只引用所属父项的键。按实际列集合生成有界的父、子写入。
use nowui_ir::{ApiPlan, Create, Field, FieldKind, Insert, Model, quote_identifier as quote};
use serde_json::Value;
use std::collections::HashSet;
use tokio_postgres::types::Type;
use uuid::Uuid;

use super::{
    Error, Grant, Result, Trace,
    access::allow,
    db::{Bindings, BoundSql, json_value},
    decimal, field,
    input::{self, Object},
    model, primary_key,
    trace::Statement,
    write::{Change, Created, Groups, MAX_GROUPS, Write},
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

    fn row(
        &self,
        grant: &Grant,
        groups: &mut Groups,
        index: usize,
        key: Uuid,
        generated: String,
        Object(mut row): Object<'_>,
    ) -> Result<()> {
        let mut mask = Vec::new();
        let mut values = vec![Value::String(generated)];
        for (i, source) in self.spec.values.iter().enumerate() {
            let Some(raw) = row.remove(&source.input) else {
                if source.optional {
                    continue;
                }
                return Err(Error::Input);
            };
            let column = self.columns[i];
            allow(&grant.write, self.table, column)?;
            mask.push(i);
            values.push(input::request_value(
                column,
                raw,
                source.input_constraint.as_deref(),
            )?);
        }
        if !row.is_empty() {
            return Err(Error::Input);
        }
        groups.entry(mask).or_default().push(Change {
            index,
            key,
            version: 1,
            values,
        });
        if groups.len() > MAX_GROUPS {
            return Err(Error::Limit);
        }
        Ok(())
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
        || c.result.is_empty()
        || c.result.len() > 63
        || c.result.contains('\0')
        || c.parent.values.iter().any(|v| v.input == c.child.items)
        || path.kind != FieldKind::Text
        || c.path.prefix.contains('\0')
        || path
            .max_length
            .is_none_or(|max| c.path.prefix.chars().count() + 36 > max as usize)
        || c.foreign_key.model != c.child.model
        || c.foreign_key.via.is_some()
        || fk.kind != FieldKind::Reference
        || fk.references.as_ref() != Some(&c.parent.model)
    {
        return Err(Error::Plan);
    }
    Ok(())
}

pub(super) fn prepare<'a>(
    plan: &ApiPlan,
    c: &'a Create,
    grant: &Grant,
    rows: &[&str],
    trace: &mut Trace,
) -> Result<(Vec<Write>, Created<'a>)> {
    let (parent, child) = targets(plan, c)?;
    let mut parents = Vec::new();
    let mut children = Vec::new();
    let mut paths: Vec<_> = (0..rows.len()).map(|i| vec![i]).collect();
    for (i, raw) in rows.iter().enumerate() {
        let mut item = input::object(raw)?;
        let nested = item.0.remove(&c.child.items).ok_or(Error::Input)?;
        let items = input::items(nested, c.child.min_items, c.child.max_items)?;
        if paths.len() + items.len() > c.max_total_items as usize {
            return Err(Error::Limit);
        }
        parents.push(item);
        for (j, entry) in items.into_iter().enumerate() {
            paths.push(vec![i, j]);
            children.push((i, entry));
        }
    }
    trace.input_count = paths.len();
    trace.input_paths = Some(paths);

    for target in [&parent, &child] {
        if !grant.create.contains(&target.table.name) {
            return Err(Error::Forbidden);
        }
        allow(&grant.write, target.table, target.generated)?;
    }
    allow(&grant.read, parent.table, parent.key)?;
    allow(&grant.join, parent.table, parent.key)?;
    allow(&grant.join, child.table, child.generated)?;

    // 每个原项仅分配一次。生成键冲突时在任何写入之前终止。
    let mut ids: Vec<_> = (0..trace.input_count).map(|_| Uuid::new_v4()).collect();
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(Error::Database);
    }
    let child_ids = ids.split_off(parents.len());
    let mut parent_groups = Groups::new();
    let mut child_groups = Groups::new();
    for (i, item) in parents.into_iter().enumerate() {
        let key = ids[i];
        let path = format!("{}{key}", c.path.prefix);
        parent.row(grant, &mut parent_groups, i, key, path, item)?;
    }
    for (j, (i, raw)) in children.into_iter().enumerate() {
        child.row(
            grant,
            &mut child_groups,
            ids.len() + j,
            child_ids[j],
            ids[i].to_string(),
            input::object(raw)?,
        )?;
    }
    if parent_groups.len() + child_groups.len() > MAX_GROUPS {
        return Err(Error::Limit);
    }
    let mut batches = Vec::new();
    for (target, groups) in [(parent, parent_groups), (child, child_groups)] {
        for (mask, items) in groups {
            batches.push(target.batch(mask, items)?);
        }
    }
    let result = Created {
        result: &c.result,
        key: &c.parent.key,
        ids,
    };
    Ok((batches, result))
}
