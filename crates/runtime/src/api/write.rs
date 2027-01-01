#[cfg(feature = "security-openssl")]
pub mod authorization;
mod collection;
mod currency;
mod locked_delete;

use nowui_ir::{
    Command, Comparison, Delete, Field, FieldKind, Model, PredicateValue, Relation,
    quote_identifier as quote,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use tokio_postgres::{IsolationLevel, Transaction, types::Type};

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    admission::Admission,
    command_result::Pending,
    db::{Bindings, BoundSql, TRANSACTION_TIME, json_value},
    decimal, field, input, model,
    trace::Statement,
};

pub(super) struct Change {
    pub index: usize,
    pub key: uuid::Uuid,
    pub version: i64,
    pub values: Vec<Value>,
}

pub(super) type Groups = BTreeMap<Vec<usize>, Vec<Change>>;
pub(super) const MAX_GROUPS: usize = 16;

// query 只包含本组实际写入的列。expected 与数据库回读结果按主键一一匹配。
pub(super) struct Write {
    pub query: BoundSql,
    pub expected: Vec<Change>,
}

enum Work<'a> {
    Groups {
        currency: Option<Box<currency::Read>>,
        groups: Vec<Write>,
    },
    LockedDelete(Box<locked_delete::Queries>),
    Collection(Box<collection::Save<'a>>),
}

pub(super) struct Batch<'a> {
    work: Work<'a>,
    pub(super) result: Option<Pending<'a>>,
}

impl<'a> Batch<'a> {
    pub(super) fn new(groups: Vec<Write>, result: Option<Pending<'a>>) -> Self {
        Self {
            work: Work::Groups {
                currency: None,
                groups,
            },
            result,
        }
    }

    // EXPLAIN 和执行使用同一批 SQL。估算包含加锁读取，但不运行它。
    pub(super) fn estimates(self) -> Result<Vec<BoundSql>> {
        let Work::Groups { currency, groups } = self.work else {
            return Err(Error::Plan);
        };
        Ok(currency
            .into_iter()
            .map(|read| read.query)
            .chain(groups.into_iter().map(|group| group.query))
            .collect())
    }
}

struct Update<'a> {
    model: &'a Model,
    key: &'a Field,
    version: &'a Field,
    precondition: Option<(&'a Field, bool)>,
    columns: Vec<&'a Field>,
}

fn precondition<'a>(table: &'a Model, cmd: &Command) -> Result<Option<(&'a Field, bool)>> {
    let Some(state) = cmd.precondition.as_deref() else {
        return Ok(None);
    };
    let PredicateValue::Boolean(value) = state.value else {
        return Err(Error::Plan);
    };
    let column = field(table, &state.field.field)?;
    if state.field.model != table.name
        || state.field.via.is_some()
        || column.kind != FieldKind::Boolean
        || column.nullable
        || state.comparison != Comparison::Equal
    {
        return Err(Error::Plan);
    }
    Ok(Some((column, value)))
}

pub(super) fn validate(table: &Model, cmd: &Command) -> Result<()> {
    precondition(table, cmd)?;
    let mut inputs = HashSet::from([&cmd.key.input, &cmd.version.input]);
    let mut fields = HashSet::new();
    for assignment in &cmd.set {
        let column = field(table, &assignment.field)?;
        input::validate_constraint(column, assignment.input_constraint.as_deref())?;
        if !inputs.insert(&assignment.input)
            || !fields.insert(&column.id)
            || column.kind.is_system()
            || matches!(column.kind, FieldKind::PrimaryKey | FieldKind::Reference)
        {
            return Err(Error::Plan);
        }
        // 现在只读旧币种。可空金额未提交时还需辨别旧金额是否为 NULL。
        if column.nullable && decimal::currency_id(column).is_some()
            || column.kind == FieldKind::Currency
                && table
                    .fields
                    .iter()
                    .any(|f| f.nullable && decimal::currency_id(f) == Some(column.id.as_str()))
        {
            return Err(Error::Plan);
        }
    }
    Ok(())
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
        Ok(Self {
            model,
            key,
            version,
            precondition: precondition(model, cmd)?,
            columns,
        })
    }

    fn check_filters(&self, grant: &Grant) -> Result<()> {
        allow(&grant.filter, self.model, self.key)?;
        allow(&grant.filter, self.model, self.version)?;
        if let Some((column, _)) = self.precondition {
            allow(&grant.filter, self.model, column)?;
        }
        Ok(())
    }

    fn groups<'c>(
        &self,
        cmd: &'c Command,
        grant: &Grant,
        items: &[&str],
        trace: &mut Trace,
    ) -> Result<(Groups, Option<Pending<'c>>)> {
        let allowed = grant.keys(self.model)?;
        self.check_filters(grant)?;
        // 写入资格不能代替读回。读回只涉及同一组已核权的原主键。
        if cmd.result.is_some() {
            allow(&grant.read, self.model, self.key)?;
            allow(&grant.read, self.model, self.version)?;
            allow(&grant.order, self.model, self.key)?;
        }
        self.group_changes(cmd, items, trace, |_, key, column| match column {
            None if allowed.contains(&key) => Ok(()),
            None => Err(Error::Forbidden),
            Some(column) => allow(&grant.write, self.model, column),
        })
    }

    fn group_changes<'c>(
        &self,
        cmd: &'c Command,
        items: &[&str],
        trace: &mut Trace,
        mut authorize: impl FnMut(usize, uuid::Uuid, Option<&Field>) -> Result<()>,
    ) -> Result<(Groups, Option<Pending<'c>>)> {
        let mut seen = HashSet::new();
        let mut prepare = |index, raw: &str| {
            let input::Object(mut row) = input::object(raw)?;
            let key = input::value(self.key, row.remove(&cmd.key.input).ok_or(Error::Input)?)?;
            let key = input::key(key.as_str().ok_or(Error::Input)?)?;
            authorize(index, key, None)?;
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
                    authorize(index, key, Some(column))?;
                    mask.push(i);
                    values.push(input::request_value(
                        column,
                        raw,
                        assignment.input_constraint.as_deref(),
                    )?);
                }
            }
            if mask.is_empty() || !row.is_empty() {
                return Err(Error::Input);
            }
            let change = Change {
                index,
                key,
                version,
                values,
            };
            Ok((mask, change))
        };
        let mut groups = Groups::new();
        let mut keys = Vec::new();
        for (index, raw) in items.iter().enumerate() {
            let (mask, change) = prepare(index, raw).inspect_err(|e| trace.item_error(index, e))?;
            if cmd.result.is_some() {
                keys.push(change.key);
            }
            groups.entry(mask).or_default().push(change);
            if groups.len() > MAX_GROUPS {
                return Err(Error::Limit);
            }
        }
        let result = cmd
            .result
            .as_deref()
            .map(|spec| Pending::new(spec, keys, items.len()));
        Ok((groups, result))
    }

    fn writes(&self, groups: Groups) -> Result<Vec<Write>> {
        let mut writes = Vec::new();
        for (mask, mut changes) in groups {
            // 先绑定旧版本，再按更新后的版本核对 RETURNING。
            let query = self.statement(&mask, &changes)?;
            for change in &mut changes {
                change.version += 1;
            }
            writes.push(Write {
                query,
                expected: changes,
            });
        }
        Ok(writes)
    }

    // 状态来自同一目标行。每条语句只绑定一次布尔常量，不把它加入输入数组或赋值列。
    fn state_predicate(&self, bindings: &mut Bindings) -> (String, Option<Vec<usize>>) {
        let Some((column, value)) = self.precondition else {
            return (String::new(), None);
        };
        let param = bindings.push(value, Type::BOOL);
        // 下标随实际采用的条件生成。未声明状态的语句不产生这项证据。
        (
            format!(" AND t.{} = {param}", quote(&column.column)),
            Some(vec![0]),
        )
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
        let updated = quote(&field(self.model, "updatedAt")?.column);
        let mut assignments = vec![
            format!("{version} = t.{version} + 1"),
            format!("{updated} = {TRANSACTION_TIME}"),
        ];
        let mut returning = Vec::new();
        for (i, &column_index) in mask.iter().enumerate() {
            let column = self.columns[column_index];
            let values: Vec<_> = changes.iter().map(|r| &r.values[i]).collect();
            args.push(bindings.array(column, &values)?);
            names.push(format!("c{i}"));
            let name = quote(&column.column);
            assignments.push(format!("{name} = s.c{i}"));
            returning.push(json_value(&format!("t.{name}"), column));
        }
        let (state, indexes) = self.state_predicate(&mut bindings);
        // 每个绑定数组都从同一组原项按相同顺序生成，缺省列不出现在 SET 中。
        let sql = format!(
            "UPDATE {} AS t SET {} FROM unnest({}) AS s({})
                WHERE t.{key} = s.k AND t.{version} = s.v{state}
                RETURNING t.{key}, t.{version}, json_build_array({})",
            quote(&self.model.table),
            assignments.join(", "),
            args.join(", "),
            names.join(", "),
            returning.join(", ")
        );
        let mut statement = Statement::write(
            "update",
            mask.iter().map(|&i| self.columns[i].name.clone()).collect(),
            changes.iter().map(|r| r.index).collect(),
            &bindings,
        );
        statement.condition_indexes = indexes;
        Ok(BoundSql {
            sql,
            args: bindings,
            statement,
        })
    }
}

impl Write {
    async fn apply(
        self,
        tx: &Transaction<'_>,
        trace: &mut Trace,
        mut result: Option<&mut Pending<'_>>,
    ) -> Result<()> {
        let query = self.query;
        trace.record(query.statement);
        trace.driver_call_count += 1;
        let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
        trace.rows(rows.len());
        let mut expected: HashMap<_, _> = self
            .expected
            .into_iter()
            .map(|change| (change.key, change))
            .collect();
        let statement = trace.statements.last_mut().ok_or(Error::Plan)?;
        let matched = if statement.current_indexes.is_some() {
            statement.matched_current_indexes.insert(Vec::new())
        } else {
            &mut statement.matched_indexes
        };
        for row in rows {
            let id: uuid::Uuid = row.try_get(0)?;
            let original = expected.remove(&id).ok_or(Error::Conflict)?;
            let version: i64 = row.try_get(1)?;
            if version != original.version
                || row.try_get::<_, Value>(2)?.as_array() != Some(&original.values)
            {
                return Err(Error::Conflict);
            }
            matched.push(original.index);
            if let Some(pending) = result.as_deref_mut() {
                pending.record(original.index, id, version);
            }
        }
        matched.sort_unstable();
        if !expected.is_empty() {
            return Err(Error::Conflict);
        }
        Ok(())
    }
}

impl Api {
    pub(super) fn updates<'a>(
        &self,
        cmd: &'a Command,
        grant: &Grant,
        items: &[&str],
        trace: &mut Trace,
    ) -> Result<Batch<'a>> {
        let update = Update::new(model(&self.plan, &cmd.model)?, cmd)?;
        let (groups, result) = update.groups(cmd, grant, items, trace)?;
        let currency = update.currency_read(grant, &groups)?;
        let writes = update.writes(groups)?;
        Ok(Batch {
            work: Work::Groups {
                currency: currency.map(Box::new),
                groups: writes,
            },
            result,
        })
    }

    pub(super) fn delete(
        &self,
        cmd: &Delete,
        grant: &Grant,
        items: &[&str],
    ) -> Result<Batch<'static>> {
        let table = model(&self.plan, &cmd.model)?;
        if !grant.delete.contains(&table.name) {
            return Err(Error::Forbidden);
        }
        let allowed = grant.keys(table)?;
        let key = field(table, &cmd.key.field)?;
        let version = field(table, &cmd.version.field)?;
        allow(&grant.filter, table, key)?;
        allow(&grant.filter, table, version)?;
        let relation = cmd
            .lock
            .as_deref()
            .map(|lock| Relation::resolve(&self.plan, table, lock).ok_or(Error::Plan))
            .transpose()?;
        let mut parents = Vec::new();
        if let Some(scope) = &relation {
            for (model, column) in [(table, scope.foreign), (scope.parent, scope.key)] {
                allow(&grant.filter, model, column)?;
                allow(&grant.join, model, column)?;
            }
        }
        let mut seen = HashSet::new();
        let mut expected = Vec::new();
        for (index, raw) in items.iter().enumerate() {
            let input::Object(mut row) = input::object(raw)?;
            let id = input::value(key, row.remove(&cmd.key.input).ok_or(Error::Input)?)?;
            let id = input::key(id.as_str().ok_or(Error::Input)?)?;
            let old = input::version(row.remove(&cmd.version.input).ok_or(Error::Input)?)?;
            if let Some(scope) = &relation {
                let raw = row.remove(&scope.foreign.name).ok_or(Error::Input)?;
                let parent = input::value(scope.foreign, raw)?;
                let parent = input::key(parent.as_str().ok_or(Error::Input)?)?;
                parents.push(parent);
            }
            if !row.is_empty() || !seen.insert(id) {
                return Err(Error::Input);
            }
            if !allowed.contains(&id) {
                return Err(Error::Forbidden);
            }
            expected.push(Change {
                index,
                key: id,
                version: old,
                values: Vec::new(),
            });
        }
        if let Some(scope) = relation {
            let allowed = grant.keys(scope.parent)?;
            if !parents.iter().all(|id| allowed.contains(id)) {
                return Err(Error::Forbidden);
            }
            let queries = locked_delete::prepare(table, key, version, scope, expected, parents);
            return Ok(Batch {
                work: Work::LockedDelete(Box::new(queries)),
                result: None,
            });
        }
        let mut args = Bindings::default();
        let keys = args.push_array(expected.iter().map(|r| r.key).collect(), Type::UUID_ARRAY);
        let versions = args.push_array(
            expected.iter().map(|r| r.version).collect(),
            Type::INT8_ARRAY,
        );
        let pk = quote(&key.column);
        let old = quote(&version.column);
        let sql = format!(
            "DELETE FROM {} AS t USING unnest({keys}, {versions}) AS s(k,v)
                  WHERE t.{pk}=s.k AND t.{old}=s.v
                  RETURNING t.{pk}, t.{old}, '[]'::json",
            quote(&table.table)
        );
        let statement = Statement::write(
            "delete",
            vec![key.name.clone(), version.name.clone()],
            (0..items.len()).collect(),
            &args,
        );
        let group = Write {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            expected,
        };
        Ok(Batch::new(vec![group], None))
    }

    pub(super) async fn write(
        &self,
        batch: Batch<'_>,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Option<Vec<u8>>> {
        let Batch { work, mut result } = batch;
        let group_count = match &work {
            Work::Groups { groups, .. } if (1..=MAX_GROUPS).contains(&groups.len()) => groups.len(),
            Work::Groups { .. } => return Err(Error::Limit),
            Work::LockedDelete(_) => 1,
            Work::Collection(_) => 0,
        };
        trace.group_count = Some(group_count);
        let mut conn = admission.acquire(&self.pool, trace).await?;
        let tx = match &work {
            Work::Groups { .. } => conn.client().transaction().await?,
            Work::LockedDelete(_) | Work::Collection(_) => {
                conn.client()
                    .build_transaction()
                    .isolation_level(IsolationLevel::ReadCommitted)
                    .start()
                    .await?
            }
        };
        trace.outcome = Outcome::Failed;
        let applied = async {
            match work {
                Work::LockedDelete(queries) => queries.apply(&tx, admission, trace).await?,
                Work::Collection(save) => save.apply(&tx, admission, trace).await?,
                Work::Groups { currency, groups } => {
                    if let Some(read) = currency {
                        admission.check(trace)?;
                        read.check(&tx, trace).await?;
                    }
                    for group in groups {
                        admission.check(trace)?;
                        group.apply(&tx, trace, result.as_mut()).await?;
                    }
                }
            }
            let response = match result {
                Some(pending) => {
                    let (bytes, count) = pending.check(trace)?;
                    (Some(bytes), count)
                }
                None => (None, 0),
            };
            admission.confirm(trace).await?;
            Ok(response)
        }
        .await;
        let (bytes, count) = match applied {
            Ok(encoded) => encoded,
            Err(error) => {
                tx.rollback().await?;
                conn.release();
                trace.outcome = Outcome::RolledBack;
                return Err(error);
            }
        };
        // 只交付已确认提交的结果。提交发出后，超时或断线均不能视为已回滚。
        trace.outcome = Outcome::Unknown;
        tx.commit().await.map_err(|_| Error::CommitUnknown)?;
        conn.release();
        trace.result_count = Some(count);
        trace.outcome = Outcome::Committed;
        Ok(bytes)
    }
}
