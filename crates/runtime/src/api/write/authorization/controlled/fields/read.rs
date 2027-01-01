use super::super::{Bindings, Outcome, Statement, Trace, Type};
use super::*;
use crate::api::{input, output, read::pagination, write::authorization::page};
use crate::security::lookup::{Input, storage::Condition};
use serde_json::Value;
use std::time::Instant;

impl<A: FieldAuthority, K: security::Authority> Store<'_, A, K> {
    pub(super) async fn read_page(
        &self,
        request: A::Request,
        body: &str,
        trace: &mut Trace,
    ) -> Result<Vec<u8>> {
        let source = self.source.current(None).await?;
        let generation = source.0;
        let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
        let who = subject(&proof)?;
        trace.input_count = Some(1);
        let mut input = input::object(body)?;
        let (_, offset) = pagination(&self.page.query.page, &mut input)?;
        let indexes: Vec<_> = self
            .page
            .filter
            .iter()
            .enumerate()
            .filter(|(_, (f, _))| input.0.contains_key(&f.input))
            .map(|(i, _)| i)
            .collect();
        let mut uses = vec![];
        for c in &self.columns {
            let policy = c.policy;
            uses.push((policy.field, Use::Display(policy.mask)));
            let (filter, _) = self
                .page
                .filter
                .iter()
                .find(|(_, field)| field.id == c.field.id)
                .ok_or(Error::Plan)?;
            if let Some(raw) = input.0.get(&filter.input) {
                let u = if raw.get() == "null" {
                    Use::IsNull(policy.equality_rule)
                } else {
                    Use::Equal(policy.equality_rule)
                };
                uses.push((policy.field, u));
            }
        }
        let resolve = |a: &A| {
            let mut snapshot = a
                .current(self.read, proof.context.principal)
                .ok_or(Error::Forbidden)?;
            for p in &mut snapshot.paths {
                p.operation_allowed &= uses.iter().all(|&(f, u)| a.allows(p, f, u));
            }
            page::decide(&self.page, self.read, &proof, snapshot, &indexes).map(|(scope, _)| scope)
        };
        let allowed = resolve(&source.1)?;
        drop(source);
        let mut args = Bindings::default();
        let rows = args.push_array(allowed.rows.iter().copied().collect(), Type::UUID_ARRAY);
        let mut sql = format!(
            "SELECT {},rev0,data0,rev1,data1 FROM {} WHERE {}=ANY({rows})",
            self.key, self.table, self.key
        );
        let (slot, generation_id) = self.lookup_state.read(self.generation);
        let mut conditions = Vec::new();
        for (i, column) in self.columns.iter().enumerate() {
            let (filter, _) = self
                .page
                .filter
                .iter()
                .find(|(_, f)| f.id == column.field.id)
                .ok_or(Error::Plan)?;
            let value = input
                .0
                .remove(&filter.input)
                .map(|raw| {
                    input::request_value(column.field, raw, filter.input_constraint.as_deref())
                })
                .transpose()?;
            let input = match &value {
                Some(Value::Null) => Input::Null,
                Some(Value::String(s)) => Input::Text(s),
                None => Input::Missing,
                _ => return Err(Error::Input),
            };
            let condition = protection(if generation_id != self.generation {
                column
                    .lookup
                    .condition_at(self.keys, who, input, generation_id)
            } else {
                column.lookup.condition(self.keys, who, input)
            })?;
            if let Some(c) = &condition {
                if c.generation != generation_id {
                    return Err(Error::Protection);
                }
                let tag = args.push(c.tag.to_vec(), Type::BYTEA);
                sql.push_str(&format!(" AND {}tag{i}={tag}", slot.prefix()));
            }
            conditions.push(condition);
        }
        if !input.0.is_empty() || conditions[0].is_none() {
            return Err(Error::Input);
        }
        let mut conn = self.connection(trace, Instant::now()).await?;
        let tx = conn.client().transaction().await?;
        self.check(&tx).await?;
        trace.protection_check_count += 1;
        let recheck = async || {
            let guard = self.source.current(Some(generation)).await?;
            if self.target.changed() || resolve(&guard.1)? != allowed {
                return Err(Error::Forbidden);
            }
            Ok(guard)
        };
        drop(recheck().await?);
        trace.outcome = Outcome::Failed;
        let columns = self.page.read.iter().map(|(_, f)| f.name.clone()).collect();
        trace.record(Statement::read(
            "protectedPage",
            columns,
            indexes.clone(),
            &args,
        ));
        trace.driver_call_count += 1;
        // 必筛列有整表唯一约束，候选至多一条。出现第二条时整次拒绝。
        let rows = tx.query_typed(&sql, &args.params()).await?;
        trace.rows(rows.len());
        tx.commit().await?;
        conn.release();
        let guard = recheck().await?;
        let (total, list) = match rows.as_slice() {
            [] => (0, Vec::new()),
            [row] => self.confirm(row, &conditions, who, offset)?,
            _ => return Err(Error::Protection),
        };

        let result = output::encode(&serde_json::json!({"list":list,"total":total.to_string()}))?;
        if resolve(&guard.1)? != allowed || self.target.changed() {
            return Err(Error::Forbidden);
        }
        trace.result_count = Some(list.len());
        trace.outcome = Outcome::Read;
        Ok(result)
    }

    fn confirm(
        &self,
        row: &tokio_postgres::Row,
        conditions: &[Option<Condition>],
        who: Uuid,
        offset: i64,
    ) -> Result<(usize, Vec<Value>)> {
        let id = row.try_get(0)?;
        let mut values = Vec::new();
        let mut matches = true;
        for (i, column) in self.columns.iter().enumerate() {
            let revision = field_revision(row.try_get(1 + i * 2)?)?;
            let value = protection(column.lookup.restore(id, revision, row.try_get(2 + i * 2)?))?;
            if let Some(test) = &conditions[i] {
                matches &= protection(test.matches(self.keys, who, &value))?;
            }
            values.push(value);
        }
        if !matches {
            return Ok((0, vec![]));
        }
        if offset > 0 {
            return Ok((1, vec![]));
        }
        let mut result = serde_json::Map::new();
        for projection in &self.page.query.projection {
            let (i, column) = self
                .columns
                .iter()
                .enumerate()
                .find(|(_, c)| c.field.name == projection.field.field)
                .ok_or(Error::Plan)?;
            let display = protection(column.lookup.display(
                self.keys,
                who,
                &column.output,
                &values[i],
            ))?;
            result.insert(projection.name.clone(), Value::from(display));
        }
        Ok((1, vec![Value::Object(result)]))
    }
}
