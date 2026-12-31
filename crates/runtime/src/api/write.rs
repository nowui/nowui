use nowui_ir::{Command, Field, FieldKind, Model, quote_identifier as quote};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use tokio_postgres::{Transaction, types::Type};

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    db::{Bindings, BoundSql, Lease},
    field, input, model,
    trace::Statement,
};

struct Change {
    index: usize,
    key: uuid::Uuid,
    version: i64,
    values: Vec<Value>,
}

type Groups = BTreeMap<Vec<usize>, Vec<Change>>;

struct Update<'a> {
    model: &'a Model,
    key: &'a Field,
    version: &'a Field,
    columns: Vec<&'a Field>,
}

impl<'a> Update<'a> {
    fn new(model: &'a Model, cmd: &Command) -> Result<Self> {
        let key = field(model, &cmd.key.field)?;
        let version = field(model, &cmd.version.field)?;
        if key.kind != FieldKind::PrimaryKey || version.kind != FieldKind::Version {
            return Err(Error::Plan);
        }
        let columns = cmd
            .set
            .iter()
            .map(|a| field(model, &a.field))
            .collect::<Result<Vec<_>>>()?;
        if columns.iter().any(|f| {
            matches!(
                f.kind,
                FieldKind::PrimaryKey | FieldKind::Version | FieldKind::Reference
            )
        }) {
            return Err(Error::Plan);
        }
        Ok(Self {
            model,
            key,
            version,
            columns,
        })
    }

    fn groups(&self, cmd: &Command, grant: &Grant, items: &[&str]) -> Result<Groups> {
        let allowed = grant.keys(self.model)?;
        allow(&grant.filter, self.model, self.key)?;
        allow(&grant.filter, self.model, self.version)?;
        let mut seen = HashSet::new();
        let mut groups = Groups::new();
        for (index, raw) in items.iter().enumerate() {
            let input::Object(mut row) = input::object(raw)?;
            let key = input::value(self.key, row.remove(&cmd.key.input).ok_or(Error::Input)?)?;
            let key = input::key(key.as_str().ok_or(Error::Input)?)?;
            if !allowed.contains(&key) {
                return Err(Error::Forbidden);
            }
            if !seen.insert(key) {
                return Err(Error::Input);
            }
            let version = input::version(row.remove(&cmd.version.input).ok_or(Error::Input)?)?;
            if version == i64::MAX {
                return Err(Error::Conflict);
            }
            let mut mask = Vec::new();
            let mut values = Vec::new();
            for (i, assignment) in cmd.set.iter().enumerate() {
                if let Some(raw) = row.remove(&assignment.input) {
                    let column = self.columns[i];
                    allow(&grant.write, self.model, column)?;
                    mask.push(i);
                    values.push(input::value(column, raw)?);
                }
            }
            if mask.is_empty() || !row.is_empty() {
                return Err(Error::Input);
            }
            groups.entry(mask).or_default().push(Change {
                index,
                key,
                version,
                values,
            });
            if groups.len() > 16 {
                return Err(Error::Limit);
            }
        }
        Ok(groups)
    }

    fn statement(&self, mask: &[usize], changes: &[Change]) -> Result<BoundSql> {
        let key = quote(&self.key.column);
        let version = quote(&self.version.column);
        let mut bindings = Bindings::default();
        let keys: Vec<_> = changes.iter().map(|r| r.key).collect();
        let versions: Vec<_> = changes.iter().map(|r| r.version).collect();
        let mut args = vec![
            bindings.push_array(keys, Type::UUID_ARRAY),
            bindings.push_array(versions, Type::INT8_ARRAY),
        ];
        let mut names = vec!["k".to_owned(), "v".to_owned()];
        let mut assignments = vec![format!("{version} = t.{version} + 1")];
        let mut returning = Vec::new();
        for (i, &column_index) in mask.iter().enumerate() {
            let column = self.columns[column_index];
            let values: Vec<_> = changes.iter().map(|r| &r.values[i]).collect();
            args.push(bindings.array(column, &values)?);
            names.push(format!("c{i}"));
            let name = quote(&column.column);
            assignments.push(format!("{name} = s.c{i}"));
            returning.push(format!("t.{name}"));
        }
        // 每个绑定数组都从同一组原项按相同顺序生成，缺省列不出现在 SET 中。
        let sql = format!(
            "UPDATE {} AS t SET {} FROM unnest({}) AS s({})
                WHERE t.{key} = s.k AND t.{version} = s.v
                RETURNING t.{key}, t.{version}, json_build_array({})",
            quote(&self.model.table),
            assignments.join(", "),
            args.join(", "),
            names.join(", "),
            returning.join(", ")
        );
        let statement = Statement {
            kind: "update",
            condition_indexes: None,
            columns: mask.iter().map(|&i| self.columns[i].name.clone()).collect(),
            input_indexes: changes.iter().map(|r| r.index).collect(),
            matched_indexes: Vec::new(),
            parameter_count: bindings.parameter_count(),
            binding_element_count: bindings.element_count(),
            row_count: None,
        };
        Ok(BoundSql {
            sql,
            args: bindings,
            statement,
        })
    }

    async fn apply(&self, tx: &Transaction<'_>, groups: Groups, trace: &mut Trace) -> Result<()> {
        for (mask, changes) in groups {
            let batch = self.statement(&mask, &changes)?;
            trace.record(batch.statement);
            trace.driver_call_count += 1;
            let rows = tx.query_typed(&batch.sql, &batch.args.params()).await?;
            trace.rows(rows.len());
            let mut expected: HashMap<_, _> = changes.iter().map(|r| (r.key, r)).collect();
            let statement = trace.statements.last_mut().ok_or(Error::Plan)?;
            for row in rows {
                let id: uuid::Uuid = row.try_get(0)?;
                let original = expected.remove(&id).ok_or(Error::Conflict)?;
                if row.try_get::<_, i64>(1)? != original.version + 1
                    || row.try_get::<_, Value>(2)?.as_array() != Some(&original.values)
                {
                    return Err(Error::Conflict);
                }
                statement.matched_indexes.push(original.index);
            }
            statement.matched_indexes.sort_unstable();
            if !expected.is_empty() {
                return Err(Error::Conflict);
            }
        }
        Ok(())
    }
}

impl Api {
    pub(super) fn update_sql(
        &self,
        cmd: &Command,
        grant: &Grant,
        items: &[&str],
    ) -> Result<Vec<BoundSql>> {
        let update = Update::new(model(&self.plan, &cmd.model)?, cmd)?;
        update
            .groups(cmd, grant, items)?
            .into_iter()
            .map(|(mask, changes)| update.statement(&mask, &changes))
            .collect()
    }

    pub(super) async fn update(
        &self,
        cmd: &Command,
        grant: &Grant,
        items: &[&str],
        trace: &mut Trace,
    ) -> Result<()> {
        let update = Update::new(model(&self.plan, &cmd.model)?, cmd)?;
        let groups = update.groups(cmd, grant, items)?;
        trace.group_count = Some(groups.len());
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn.client().transaction().await?;
        trace.outcome = Outcome::Failed;
        if let Err(error) = update.apply(&tx, groups, trace).await {
            tx.rollback().await?;
            conn.release();
            trace.outcome = Outcome::RolledBack;
            return Err(error);
        }
        // 提交发出后，超时或断线都不能再把它当作已回滚。
        trace.outcome = Outcome::Unknown;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        trace.outcome = Outcome::Committed;
        conn.release();
        Ok(())
    }
}
