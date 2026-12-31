use futures_util::TryStreamExt;
use nowui_ir::{
    ApiPlan, Direction, Field, FieldKind, FieldRef, Model, Operator, OrderBy, Page, Query,
    quote_identifier as quote,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::pin::pin;
use tokio_postgres::types::Type;

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    admission::Admission,
    db::{Bindings, BoundSql, json_value},
    field,
    filter::RowFilters,
    input::{self, Object},
    model,
    output::{self, ReadBudget},
    primary_key,
    trace::Statement,
};

fn pagination(page: &Page, input: &mut Object<'_>) -> Result<(i64, i64)> {
    let index = input
        .0
        .remove("pageIndex")
        .map(input::integer)
        .transpose()?
        .unwrap_or(1);
    let size = page_size(page, input)?;
    if index < 1 {
        return Err(Error::Input);
    }
    let offset = (index - 1)
        .checked_mul(size)
        .filter(|n| *n <= 100_000)
        .ok_or(Error::Limit)?;
    Ok((size, offset))
}

pub(super) fn page_size(page: &Page, input: &mut Object<'_>) -> Result<i64> {
    let size = input
        .0
        .remove("pageSize")
        .map(input::integer)
        .transpose()?
        .unwrap_or(page.default_page_size.into());
    if !(1..=i64::from(page.max_page_size.min(100))).contains(&size) {
        return Err(Error::Input);
    }
    Ok(size)
}

// 内层只取需要的列，外层按响应名称组装已截页的行。内部别名与模型、响应同名也不会冲突。
#[derive(Default)]
pub(super) struct ProjectionSql {
    values: Vec<String>,
    entries: Vec<String>,
    pub fields: Vec<String>,
}

pub(super) fn json_entry(column: &str, field: &Field, name: &str, params: &mut Bindings) -> String {
    let key = params.push(name.to_owned(), Type::TEXT);
    format!("{key}, {}", json_value(column, field))
}

impl ProjectionSql {
    pub fn push(&mut self, column: String, field: &Field, name: &str, params: &mut Bindings) {
        let alias = format!("v{}", self.values.len());
        self.values.push(format!("{column} AS {alias}"));
        self.entries.push(json_entry(&alias, field, name, params));
        self.fields.push(field.name.clone());
    }

    pub fn columns(&self) -> String {
        self.values.join(", ")
    }
    pub fn json(&self) -> String {
        format!("json_build_object({})::text", self.entries.join(", "))
    }
}

pub(super) fn direction(dir: Direction) -> &'static str {
    match dir {
        Direction::Asc => "ASC",
        Direction::Desc => "DESC",
    }
}

pub(super) fn direct<'a>(
    model: &'a Model,
    source: &FieldRef,
    usage: &BTreeSet<String>,
) -> Result<&'a Field> {
    if source.model != model.name || source.via.is_some() {
        return Err(Error::Plan);
    }
    let column = field(model, &source.field)?;
    allow(usage, model, column)?;
    Ok(column)
}

pub(super) fn order(
    model: &Model,
    terms: &[OrderBy],
    grant: &Grant,
    alias: &str,
) -> Result<String> {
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

struct Select<'a> {
    plan: &'a ApiPlan,
    base: &'a Model,
    grant: &'a Grant,
    joins: BTreeMap<String, String>,
    conditions: Vec<String>,
    bindings: Bindings,
}

// 装入计划和实际取列共用这项检查。筛选缺项时也必须能确定它指向哪一列。
pub(super) fn relation<'a>(
    base: &'a Model,
    target: &Model,
    via: Option<&str>,
) -> Result<Option<&'a Field>> {
    let Some(name) = via else {
        return if target.id == base.id {
            Ok(None)
        } else {
            Err(Error::Plan)
        };
    };
    let fk = field(base, name)?;
    if fk.kind != FieldKind::Reference || fk.references.as_ref() != Some(&target.name) {
        return Err(Error::Plan);
    }
    Ok(Some(fk))
}

impl<'a> Select<'a> {
    // 先限制参与关联、统计、分页的记录。重复引用同一外键只连接一次。
    fn scope(&mut self, alias: &str, model: &Model) -> Result<()> {
        let keys: Vec<_> = self.grant.keys(model)?.iter().cloned().collect();
        let list = self.bindings.push_array(keys, Type::UUID_ARRAY);
        let pk = quote(&primary_key(model)?.column);
        self.conditions.push(format!("{alias}.{pk} = ANY({list})"));
        Ok(())
    }

    fn column(
        &mut self,
        reference: &FieldRef,
        usage: &BTreeSet<String>,
    ) -> Result<(String, &'a Field)> {
        let target = model(self.plan, &reference.model)?;
        let selected = field(target, &reference.field)?;
        allow(usage, target, selected)?;
        let alias = if let Some(fk) = relation(self.base, target, reference.via.as_deref())? {
            let pk = primary_key(target)?;
            allow(&self.grant.join, self.base, fk)?;
            allow(&self.grant.join, target, pk)?;
            let alias = quote(&format!("j_{}", fk.column));
            if !self.joins.contains_key(&fk.name) {
                self.scope(&alias, target)?;
                self.joins.insert(
                    fk.name.clone(),
                    format!(
                        "JOIN {} AS {alias} ON m.{} = {alias}.{}",
                        quote(&target.table),
                        quote(&fk.column),
                        quote(&pk.column)
                    ),
                );
            }
            alias
        } else {
            "m".to_string()
        };
        Ok((format!("{alias}.{}", quote(&selected.column)), selected))
    }
}

impl Api {
    pub(super) fn page_sql(&self, query: &Query, grant: &Grant, raw: &str) -> Result<BoundSql> {
        let mut input = input::object(raw)?;
        let (size, offset) = pagination(&query.page, &mut input)?;
        let base = model(&self.plan, &query.model)?;
        let mut select = Select {
            plan: &self.plan,
            base,
            grant,
            joins: BTreeMap::new(),
            conditions: Vec::new(),
            bindings: Bindings::default(),
        };
        select.scope("m", base)?;

        let mut projection = ProjectionSql::default();
        for output in &query.projection {
            let (column, field) = select.column(&output.field, &grant.read)?;
            projection.push(column, field, &output.name, &mut select.bindings);
        }

        let mut condition_indexes = Vec::new();
        for (index, filter) in query.filters.iter().enumerate() {
            let Some(raw) = input.0.remove(&filter.input) else {
                if filter.required {
                    return Err(Error::Input);
                }
                continue;
            };
            let (column, field) = select.column(&filter.field, &grant.filter)?;
            let value = input::request_value(field, raw, filter.input_constraint.as_deref())?;
            select.conditions.push(match filter.operator {
                // 显式 null 也要核筛选权限，使用 IS NULL，不占绑定槽。
                Operator::Equal if value.is_null() => format!("{column} IS NULL"),
                Operator::Equal => {
                    let param = select.bindings.scalar(field, value)?;
                    format!("{column} = {param}")
                }
                Operator::Includes if field.kind == FieldKind::Text => {
                    let param = select.bindings.scalar(field, value)?;
                    format!("strpos({column}, {param}) > 0")
                }
                _ => return Err(Error::Plan),
            });
            condition_indexes.push(index);
        }
        if !input.0.is_empty() {
            return Err(Error::Input);
        }

        // 可选筛选缺项不能改变后面必需条件的编号。每次调用都产生独立的相关子查询。
        if !query.exists.is_empty() {
            let key = format!("m.{}", quote(&primary_key(base)?.column));
            let mut children = RowFilters::new(
                grant,
                &mut select.bindings,
                &mut condition_indexes,
                query.filters.len(),
            );
            for predicate in &query.exists {
                let child = model(&self.plan, &predicate.foreign_key.model)?;
                let scope =
                    children.scope(base, child, &predicate.foreign_key, &predicate.conditions)?;
                select.conditions.push(scope.exists(&key));
            }
        }

        let mut sort_keys = Vec::new();
        let mut order = Vec::new();
        let mut page_order = Vec::new();
        for (i, term) in query.order_by.iter().enumerate() {
            let (column, _) = select.column(&term.field, &grant.order)?;
            let direction = direction(term.direction);
            sort_keys.push(format!("{column} AS s{i}"));
            // 截页与外层恢复顺序使用相同的空值规则，尤其是降序。
            order.push(format!("{column} {direction} NULLS LAST"));
            page_order.push(format!("p.s{i} {direction} NULLS LAST"));
        }
        let limit = select.bindings.push(size, Type::INT8);
        let skip = select.bindings.push(offset, Type::INT8);
        let scope = format!(
            "FROM {} AS m {} WHERE {}",
            quote(&base.table),
            select.joins.into_values().collect::<Vec<_>>().join(" "),
            select.conditions.join(" AND ")
        );
        // 两处使用相同的授权条件和参数。一个语句快照，越过末页也保留总数。
        let sql = format!(
            "SELECT totals.total, CASE WHEN p.present THEN {} ELSE 'null' END
             FROM (SELECT count(*) AS total {scope}) totals
             LEFT JOIN (SELECT true AS present, {}, {} {scope}
                        ORDER BY {} LIMIT {limit} OFFSET {skip}) p ON true
             ORDER BY {}",
            projection.json(),
            projection.columns(),
            sort_keys.join(", "),
            order.join(", "),
            page_order.join(", ")
        );

        let statement = Statement::read(
            "page",
            projection.fields,
            condition_indexes,
            &select.bindings,
        );
        Ok(BoundSql {
            sql,
            args: select.bindings,
            statement,
        })
    }

    pub(super) async fn page(
        &self,
        query: &Query,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let page = self.page_sql(query, grant, raw)?;
        let mut conn = admission.acquire(&self.pool, trace).await?;
        trace.outcome = Outcome::Failed;
        trace.record(page.statement);
        trace.driver_call_count += 1;
        let mut rows = pin!(
            conn.client()
                .query_typed_raw(&page.sql, page.args.params())
                .await?
        );
        let mut budget = ReadBudget::default();
        let mut list = Vec::new();
        let mut total = None;
        let mut returned = 0;
        while let Some(row) = rows.try_next().await? {
            returned += 1;
            total = Some(row.try_get::<_, i64>(0)?);
            let item = budget.row(&row, 1)?;
            if !item.is_null() {
                list.push(item);
            }
        }
        trace.rows(returned);
        conn.release();
        output::check_scalars(&self.plan, &query.projection, list.iter())?;
        let total = total.ok_or(Error::Database)?;
        Ok(json!({"list":list,"total":total.to_string()}))
    }
}
