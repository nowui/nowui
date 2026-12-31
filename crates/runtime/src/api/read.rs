use nowui_ir::{
    ApiPlan, Direction, Field, FieldKind, FieldRef, Model, Operator, Page, Query,
    quote_identifier as quote,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use tokio_postgres::types::Type;

use super::{
    Api, Error, Grant, Outcome, Result, Trace,
    access::allow,
    db::{Bindings, Lease},
    field,
    input::{self, Object},
    model, primary_key,
    trace::Statement,
};

fn pagination(page: &Page, input: &mut Object<'_>) -> Result<(i64, i64)> {
    let index = input
        .0
        .remove("pageIndex")
        .map(input::integer)
        .transpose()?
        .unwrap_or(1);
    let size = input
        .0
        .remove("pageSize")
        .map(input::integer)
        .transpose()?
        .unwrap_or(page.default_page_size.into());
    if index < 1 || !(1..=i64::from(page.max_page_size.min(100))).contains(&size) {
        return Err(Error::Input);
    }
    let offset = (index - 1)
        .checked_mul(size)
        .filter(|n| *n <= 100_000)
        .ok_or(Error::Limit)?;
    Ok((size, offset))
}

struct Select<'a> {
    plan: &'a ApiPlan,
    base: &'a Model,
    grant: &'a Grant,
    joins: BTreeMap<String, String>,
    conditions: Vec<String>,
    bindings: Bindings,
}

impl<'a> Select<'a> {
    // 先限制参与关联、统计、分页的记录。重复引用同一外键只连接一次。
    fn scope(&mut self, alias: &str, model: &Model) -> Result<()> {
        let keys: Vec<_> = self.grant.keys(model)?.iter().cloned().collect();
        let list = self.bindings.push(keys, Type::UUID_ARRAY);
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
        let alias = if let Some(via) = &reference.via {
            let fk = field(self.base, via)?;
            if fk.kind != FieldKind::Reference || fk.references.as_ref() != Some(&target.name) {
                return Err(Error::Plan);
            }
            let pk = primary_key(target)?;
            allow(&self.grant.join, self.base, fk)?;
            allow(&self.grant.join, target, pk)?;
            let alias = quote(&format!("j_{}", fk.column));
            if !self.joins.contains_key(via) {
                self.scope(&alias, target)?;
                self.joins.insert(
                    via.clone(),
                    format!(
                        "JOIN {} AS {alias} ON m.{} = {alias}.{}",
                        quote(&target.table),
                        quote(&fk.column),
                        quote(&pk.column)
                    ),
                );
            }
            alias
        } else if target.name == self.base.name {
            "m".to_string()
        } else {
            return Err(Error::Plan);
        };
        Ok((format!("{alias}.{}", quote(&selected.column)), selected))
    }
}

impl Api {
    pub(super) async fn page(
        &self,
        query: &Query,
        grant: &Grant,
        raw: &str,
        trace: &mut Trace,
    ) -> Result<Value> {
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

        let mut columns = Vec::new();
        for output in &query.projection {
            let (mut column, field) = select.column(&output.field, &grant.read)?;
            if field.kind == FieldKind::Version {
                column.push_str("::text");
            }
            columns.push(format!("{column} AS {}", quote(&output.name)));
        }

        for filter in &query.filters {
            let Some(raw) = input.0.remove(&filter.input) else {
                continue;
            };
            let (column, field) = select.column(&filter.field, &grant.filter)?;
            let param = match input::value(field, raw)? {
                Value::String(s)
                    if matches!(field.kind, FieldKind::PrimaryKey | FieldKind::Reference) =>
                {
                    select.bindings.push(input::key(&s)?, Type::UUID)
                }
                Value::String(s) => select.bindings.push(s, Type::TEXT),
                Value::Bool(b) => select.bindings.push(b, Type::BOOL),
                Value::Number(n) => select
                    .bindings
                    .push(n.as_i64().ok_or(Error::Input)?, Type::INT8),
                _ => return Err(Error::Input),
            };
            select.conditions.push(match filter.operator {
                Operator::Includes if field.kind == FieldKind::Text => {
                    format!("strpos({column}, {param}) > 0")
                }
                Operator::Equal => format!("{column} = {param}"),
                _ => return Err(Error::Plan),
            });
        }
        if !input.0.is_empty() {
            return Err(Error::Input);
        }

        let mut order = Vec::new();
        for term in &query.order_by {
            let (column, _) = select.column(&term.field, &grant.order)?;
            let direction = match term.direction {
                Direction::Asc => "ASC",
                Direction::Desc => "DESC",
            };
            order.push(format!("{column} {direction}"));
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
            "SELECT (SELECT count(*) {scope}),
              (SELECT COALESCE(json_agg(p), '[]'::json) FROM
               (SELECT {} {scope} ORDER BY {} LIMIT {limit} OFFSET {skip}) AS p)",
            columns.join(", "),
            order.join(", ")
        );

        let mut conn = Lease::acquire(&self.pool).await?;
        trace.outcome = Outcome::Failed;
        trace.record(Statement {
            kind: "page",
            columns: query
                .projection
                .iter()
                .map(|p| p.field.field.clone())
                .collect(),
            input_indexes: vec![],
            matched_indexes: vec![],
        });
        let row = conn
            .client()
            .query_typed_one(&sql, &select.bindings.params())
            .await?;
        conn.release();
        let total: i64 = row.try_get(0)?;
        let list: Value = row.try_get(1)?;
        trace.outcome = Outcome::Read;
        Ok(json!({"list":list,"total":total.to_string()}))
    }
}
