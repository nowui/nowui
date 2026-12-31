//! 游标分页只先取父页，再一次汇总、一次取预览。三个阶段共享条件、授权与只读快照。
use futures_util::TryStreamExt;
use nowui_ir::{
    ApiPlan, Comparison, Direction, Field, FieldKind, FieldRef, GroupedQuery, Model, OrderBy,
    PredicateValue, Projection, quote_identifier as quote,
};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::pin::pin;
use tokio_postgres::{IsolationLevel, Transaction, types::Type};
use uuid::Uuid;

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    db::{Bindings, BoundSql, Lease},
    field, input, model,
    output::{self, ReadBudget},
    primary_key,
    read::{ProjectionSql, direction, page_size},
    trace::Statement,
};

fn direct<'a>(model: &'a Model, source: &FieldRef, usage: &BTreeSet<String>) -> Result<&'a Field> {
    if source.model != model.name || source.via.is_some() {
        return Err(Error::Plan);
    }
    let column = field(model, &source.field)?;
    allow(usage, model, column)?;
    Ok(column)
}

fn order(model: &Model, terms: &[OrderBy], grant: &Grant, alias: &str) -> Result<String> {
    if terms.last().ok_or(Error::Plan)?.field.field != primary_key(model)?.name {
        return Err(Error::Plan);
    }
    let mut parts = Vec::new();
    for term in terms {
        let column = direct(model, &term.field, &grant.order)?;
        let direction = direction(term.direction);
        parts.push(format!(
            "{alias}.{} {direction} NULLS LAST",
            quote(&column.column)
        ));
    }
    Ok(parts.join(", "))
}

fn project(
    model: &Model,
    projection: &[Projection],
    grant: &Grant,
    alias: &str,
    params: &mut Bindings,
) -> Result<ProjectionSql> {
    let mut result = ProjectionSql::default();
    for p in projection {
        let column = direct(model, &p.field, &grant.read)?;
        result.push(
            format!("{alias}.{}", quote(&column.column)),
            column,
            &p.name,
            params,
        );
    }
    Ok(result)
}

struct PageSql {
    parent: BoundSql,
    child: String,
    child_args: Bindings,

    group_key: String,
    sum: String,
    preview_order: String,
    preview: ProjectionSql,
    preview_args: Bindings,
    condition_indexes: Vec<usize>,
}

impl PageSql {
    fn prepare(
        plan: &ApiPlan,
        q: &GroupedQuery,
        grant: &Grant,
        size: i64,
        after: Option<Uuid>,
    ) -> Result<Self> {
        let parent = model(plan, &q.model)?;
        let child = model(plan, &q.child_model)?;
        let pk = direct(parent, &q.key, &grant.join)?;
        // 游标携带可读主键，签名只防篡改。
        allow(&grant.read, parent, pk)?;
        let fk = direct(child, &q.foreign_key, &grant.join)?;
        let group_key = direct(child, &q.aggregate.key, &grant.aggregate)?;
        let preview_key = direct(child, &q.preview.key, &grant.join)?;
        let sum = direct(child, &q.aggregate.sum, &grant.aggregate)?;
        if pk.kind != FieldKind::PrimaryKey
            || fk.kind != FieldKind::Reference
            || fk.nullable
            || fk.references.as_ref() != Some(&parent.name)
            || fk.id != group_key.id
            || fk.id != preview_key.id
            || sum.kind != FieldKind::Integer
            || sum.nullable
            || q.order_by.len() != 1
        {
            return Err(Error::Plan);
        }
        let parent_order = order(parent, &q.order_by, grant, "p")?;
        let preview_order = order(child, &q.preview.order_by, grant, "c")?;
        let mut child_args = Bindings::default();
        let child_ids: Vec<Uuid> = grant.keys(child)?.iter().copied().collect();
        let ids = child_args.push_array(child_ids, Type::UUID_ARRAY);
        let mut predicates = vec![format!(
            "c.{} = ANY({ids})",
            quote(&primary_key(child)?.column)
        )];
        let mut condition_indexes = Vec::new();
        for (index, condition) in q.conditions.iter().enumerate() {
            let f = direct(child, &condition.field, &grant.filter)?;
            let value = match (f.kind, condition.value) {
                (FieldKind::Boolean, PredicateValue::Boolean(v)) => child_args.push(v, Type::BOOL),
                (FieldKind::Integer, PredicateValue::Integer(v)) => child_args.push(v, Type::INT8),
                _ => return Err(Error::Plan),
            };
            let op = match condition.comparison {
                Comparison::Equal => "=",
                Comparison::GreaterThan if f.kind == FieldKind::Integer => ">",
                _ => return Err(Error::Plan),
            };
            predicates.push(format!("c.{} {op} {value}", quote(&f.column)));
            condition_indexes.push(index);
        }
        let child_scope = format!(
            "FROM {} c WHERE {}",
            quote(&child.table),
            predicates.join(" AND ")
        );
        let mut parent_args = child_args.clone();
        let parent_ids: Vec<Uuid> = grant.keys(parent)?.iter().copied().collect();
        let ids = parent_args.push_array(parent_ids, Type::UUID_ARRAY);
        let key = format!("p.{}", quote(&pk.column));
        let group_key = format!("c.{}", quote(&fk.column));
        let boundary = if let Some(last) = after {
            let op = match q.order_by[0].direction {
                Direction::Asc => ">",
                Direction::Desc => "<",
            };
            let param = parent_args.push(last, Type::UUID);
            format!("AND {key} {op} {param}")
        } else {
            String::new()
        };
        let limit = parent_args.push(size + 1, Type::INT8);
        let header = project(parent, &q.projection, grant, "p", &mut parent_args)?;
        let parent = format!(
            "SELECT parent_key, {} FROM (
                SELECT {key} AS parent_key, {} FROM {} p WHERE {key} = ANY({ids}) {boundary}
                AND EXISTS (SELECT 1 {child_scope} AND {group_key} = {key})
                ORDER BY {parent_order} LIMIT {limit}
            ) page ORDER BY parent_key {}",
            header.json(),
            header.columns(),
            quote(&parent.table),
            direction(q.order_by[0].direction)
        );

        let mut preview_args = child_args.clone();
        let preview = project(child, &q.preview.projection, grant, "c", &mut preview_args)?;
        let statement = Statement::read(
            "parentPage",
            header.fields,
            condition_indexes.clone(),
            &parent_args,
        );
        Ok(Self {
            parent: BoundSql {
                sql: parent,
                args: parent_args,
                statement,
            },
            child: child_scope,
            child_args,
            group_key,
            sum: format!("c.{}", quote(&sum.column)),
            preview_order,
            preview,
            preview_args,
            condition_indexes,
        })
    }

    async fn parents(
        &self,
        tx: &Transaction<'_>,
        size: usize,
        trace: &mut Trace,
        budget: &mut ReadBudget,
    ) -> Result<(Vec<(Uuid, Value)>, bool)> {
        trace.record(self.parent.statement.clone());
        trace.driver_call_count += 1;
        let mut stream = pin!(
            tx.query_typed_raw(&self.parent.sql, self.parent.args.params())
                .await?
        );
        let mut page = Vec::new();
        let mut more = false;
        let mut returned = 0;
        while let Some(row) = stream.try_next().await? {
            returned += 1;
            if page.len() == size {
                more = true;
            } else {
                page.push((row.try_get(0)?, budget.row(&row, 1)?));
            }
        }
        trace.rows(returned);
        trace.group_count = Some(page.len());
        Ok((page, more))
    }

    fn totals_sql(&self, q: &GroupedQuery, ids: Vec<Uuid>) -> BoundSql {
        let mut args = self.child_args.clone();
        let keys = args.push_array(ids, Type::UUID_ARRAY);
        let key = &self.group_key;
        let sql = format!(
            "SELECT {key}, count(*), sum({})::text
                         {} AND {key} = ANY({keys}) GROUP BY {key}",
            self.sum, self.child
        );
        let statement = Statement::read(
            "groupTotals",
            vec![q.aggregate.key.field.clone(), q.aggregate.sum.field.clone()],
            self.condition_indexes.clone(),
            &args,
        );
        BoundSql {
            sql,
            args,
            statement,
        }
    }

    async fn totals(
        &self,
        tx: &Transaction<'_>,
        q: &GroupedQuery,
        ids: &[Uuid],
        trace: &mut Trace,
    ) -> Result<HashMap<Uuid, Group>> {
        let query = self.totals_sql(q, ids.to_vec());
        trace.record(query.statement);
        let mut groups = HashMap::new();
        trace.driver_call_count += 1;
        let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
        trace.rows(rows.len());
        for row in rows {
            let id = row.try_get(0)?;
            let count: i64 = row.try_get(1)?;
            // PostgreSQL 对 bigint 求和得到 numeric，先按十进制检查 Int64 范围。
            let sum = row
                .try_get::<_, &str>(2)?
                .parse::<i64>()
                .map_err(|_| Error::Limit)?;
            let group = Group {
                count,
                sum,
                items: Vec::new(),
            };
            if count < 1 || groups.insert(id, group).is_some() {
                return Err(missing(q));
            }
        }
        // 父页按主键唯一，每组只展开一次。先按实际命中量核对，再执行预览。
        let mut remaining = output::MAX_ITEMS - ids.len();
        for key in ids {
            let group = groups.get(key).ok_or_else(|| missing(q))?;
            remaining = remaining
                .checked_sub(group.expected(q.preview.limit))
                .ok_or(Error::Limit)?;
        }
        Ok(groups)
    }

    fn previews_sql(&self, q: &GroupedQuery, ids: Vec<Uuid>) -> BoundSql {
        let mut args = self.preview_args.clone();
        let keys = args.push_array(ids, Type::UUID_ARRAY);
        let limit = args.push(i64::from(q.preview.limit), Type::INT8);
        let key = &self.group_key;
        let sql = format!(
            "SELECT parent_key, {} FROM (
                SELECT {key} AS parent_key, {},
                       row_number() OVER (PARTITION BY {key} ORDER BY {}) AS rn
                {} AND {key} = ANY({keys})
            ) ranked WHERE rn <= {limit} ORDER BY parent_key, rn",
            self.preview.json(),
            self.preview.columns(),
            self.preview_order,
            self.child
        );
        let statement = Statement::read(
            "groupPreview",
            self.preview.fields.clone(),
            self.condition_indexes.clone(),
            &args,
        );
        BoundSql {
            sql,
            args,
            statement,
        }
    }

    async fn previews(
        &self,
        tx: &Transaction<'_>,
        q: &GroupedQuery,
        ids: Vec<Uuid>,
        groups: &mut HashMap<Uuid, Group>,
        trace: &mut Trace,
        budget: &mut ReadBudget,
    ) -> Result<()> {
        let query = self.previews_sql(q, ids);
        trace.record(query.statement);
        trace.driver_call_count += 1;
        let mut stream = pin!(tx.query_typed_raw(&query.sql, query.args.params()).await?);
        let mut returned = 0;
        while let Some(row) = stream.try_next().await? {
            returned += 1;
            let id: Uuid = row.try_get(0)?;
            let group = groups.get_mut(&id).ok_or_else(|| missing(q))?;
            if group.items.len() >= group.expected(q.preview.limit) {
                return Err(missing(q));
            }
            group.items.push(budget.row(&row, 1)?);
        }
        trace.rows(returned);
        Ok(())
    }
}

struct Group {
    count: i64,
    sum: i64,
    items: Vec<Value>,
}

fn missing(q: &GroupedQuery) -> Error {
    Error::Declared(q.missing_error.clone())
}

impl Group {
    fn expected(&self, limit: u32) -> usize {
        self.count.min(i64::from(limit)) as usize
    }

    fn assemble(self, q: &GroupedQuery, mut parent: Value) -> Result<Value> {
        if self.items.len() != self.expected(q.preview.limit) {
            return Err(missing(q));
        }
        let fields = parent.as_object_mut().ok_or(Error::Database)?;
        fields.insert(
            q.aggregate.count_name.clone(),
            Value::String(self.count.to_string()),
        );
        fields.insert(
            q.aggregate.sum_name.clone(),
            Value::String(self.sum.to_string()),
        );
        fields.insert(q.preview.items_name.clone(), Value::Array(self.items));
        fields.insert(
            q.preview.has_more_name.clone(),
            Value::Bool(self.count > i64::from(q.preview.limit)),
        );
        Ok(parent)
    }
}

impl Api {
    // 一次只采样一个阶段。后续语句的页内键来自同一只读快照，不能由调用方伪造。
    pub(super) async fn group_sql(
        &self,
        q: &GroupedQuery,
        grant: &Grant,
        raw: &str,
        stage: &str,
        tx: &Transaction<'_>,
        trace: &mut Trace,
    ) -> Result<BoundSql> {
        let mut input = input::object(raw)?;
        let size = page_size(&q.page, &mut input)?;
        if !input.0.is_empty() || !matches!(stage, "parentPage" | "groupTotals" | "groupPreview") {
            return Err(Error::Input);
        }
        let sql = PageSql::prepare(&self.plan, q, grant, size, None)?;
        if stage == "parentPage" {
            return Ok(sql.parent);
        }
        let (parents, _) = sql
            .parents(tx, size as usize, trace, &mut ReadBudget::default())
            .await?;
        let ids: Vec<_> = parents.into_iter().map(|(id, _)| id).collect();
        if ids.is_empty() {
            return Err(Error::Input);
        }
        if stage == "groupTotals" {
            return Ok(sql.totals_sql(q, ids));
        }
        sql.totals(tx, q, &ids, trace).await?;
        Ok(sql.previews_sql(q, ids))
    }

    pub(super) async fn grouped(
        &self,
        q: &GroupedQuery,
        grant: &Grant,
        raw: &str,
        trace: &mut Trace,
    ) -> Result<Value> {
        let mut input = input::object(raw)?;
        let size = page_size(&q.page, &mut input)?;
        let build = &self.plan.build_id;
        let op = &grant.operation_id;
        let after = match input.0.remove("cursor") {
            Some(value) => {
                let token: String = serde_json::from_str(value.get()).map_err(|_| Error::Input)?;
                Some(grant.cursor.decode(build, op, &token)?)
            }
            None => None,
        };
        if !input.0.is_empty() {
            return Err(Error::Input);
        }
        let sql = PageSql::prepare(&self.plan, q, grant, size, after)?;
        let mut budget = ReadBudget::default();
        let mut conn = Lease::acquire(&self.pool).await?;
        let tx = conn
            .client()
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await?;
        trace.outcome = Outcome::Failed;
        let (parents, more) = sql.parents(&tx, size as usize, trace, &mut budget).await?;
        let mut list = Vec::new();
        let mut next = None;
        if let Some((last, _)) = parents.last() {
            if more {
                next = Some(grant.cursor.encode(build, op, *last)?);
            }
            let ids: Vec<_> = parents.iter().map(|(id, _)| *id).collect();
            let mut groups = sql.totals(&tx, q, &ids, trace).await?;
            sql.previews(&tx, q, ids, &mut groups, trace, &mut budget)
                .await?;
            for (id, parent) in parents {
                let group = groups.remove(&id).ok_or_else(|| missing(q))?;
                list.push(group.assemble(q, parent)?);
            }
        }
        tx.commit().await?;
        conn.release();
        Ok(json!({"list":list,"next":next}))
    }
}
