//! 同一批中的金额共用一次加锁读取。先核完所有原项，才允许任一列组写入。
use std::collections::{BTreeMap, HashMap, HashSet};

use nowui_ir::{Field, FieldKind, quote_identifier as quote};
use tokio_postgres::{Transaction, types::Type};
use uuid::Uuid;

use super::{Groups, Update};
use crate::api::{
    Error, Grant, Result, Trace,
    access::allow,
    db::{Bindings, BoundSql},
    decimal,
    trace::{CurrencyCheck, CurrencyState, Statement},
};

pub(super) struct Read {
    pub(super) query: BoundSql,
    targets: BTreeMap<usize, Target>,
}

struct Target {
    key: Uuid,
    version: i64,
    checks: Vec<Comparison>,
}

struct Comparison {
    position: usize,
    field_id: String,
    columns: Vec<String>,
    requested: Option<String>,
    all_amounts_supplied: bool,
}

impl Comparison {
    fn state(&self, original: &str) -> Result<CurrencyState> {
        decimal::currency(original).map_err(|_| Error::Database)?;
        Ok(match self.requested.as_deref() {
            None => CurrencyState::Retained,
            Some(value) if value == original => CurrencyState::Same,
            Some(_) if self.all_amounts_supplied => CurrencyState::Changed,
            Some(_) => CurrencyState::Incomplete,
        })
    }
}

fn currency_for(field: &Field) -> Option<&str> {
    if field.kind == FieldKind::Currency {
        Some(&field.id)
    } else {
        decimal::currency_id(field)
    }
}

impl Update<'_> {
    pub(super) fn currency_read(&self, grant: &Grant, groups: &Groups) -> Result<Option<Read>> {
        let required: HashSet<_> = groups
            .keys()
            .flatten()
            .filter_map(|&i| currency_for(self.columns[i]))
            .collect();
        if required.is_empty() {
            return Ok(None);
        }
        let mut targets = BTreeMap::new();
        let mut columns = vec![self.key.name.clone(), self.version.name.clone()];
        let mut selected = Vec::new();
        for currency in self
            .model
            .fields
            .iter()
            .filter(|f| required.contains(f.id.as_str()))
        {
            // 从模型取全量依赖。即使某个金额没有出现在命令的 set 中，换币时仍须核对它。
            let amounts: Vec<_> = self
                .model
                .fields
                .iter()
                .filter(|f| decimal::currency_id(f) == Some(currency.id.as_str()))
                .collect();
            if amounts.is_empty() {
                continue;
            }
            allow(&grant.read, self.model, currency)?;
            let position = selected.len();
            selected.push(format!("t.{}", quote(&currency.column)));
            columns.push(currency.name.clone());
            for (mask, changes) in groups {
                let fields: Vec<_> = mask.iter().map(|&i| self.columns[i]).collect();
                let requested = fields.iter().position(|f| f.id == currency.id);
                let submitted: Vec<_> = fields
                    .iter()
                    .filter(|f| currency_for(f) == Some(currency.id.as_str()))
                    .map(|f| f.name.clone())
                    .collect();
                if submitted.is_empty() {
                    continue;
                }
                let all_amounts_supplied =
                    amounts.iter().all(|a| fields.iter().any(|f| f.id == a.id));
                for change in changes {
                    let target = targets.entry(change.index).or_insert_with(|| Target {
                        key: change.key,
                        version: change.version,
                        checks: Vec::new(),
                    });
                    let value = requested
                        .map(|i| change.values[i].as_str().ok_or(Error::Input))
                        .transpose()?;
                    target.checks.push(Comparison {
                        position,
                        field_id: currency.id.clone(),
                        columns: submitted.clone(),
                        requested: value.map(str::to_owned),
                        all_amounts_supplied,
                    });
                }
            }
        }
        if targets.is_empty() {
            return Ok(None);
        }

        Ok(Some(Read::new(self, targets, columns, selected)))
    }
}

impl Read {
    fn new(
        update: &Update<'_>,
        targets: BTreeMap<usize, Target>,
        columns: Vec<String>,
        selected: Vec<String>,
    ) -> Self {
        let mut args = Bindings::default();
        let keys = args.push_array(targets.values().map(|t| t.key).collect(), Type::UUID_ARRAY);
        let versions = args.push_array(
            targets.values().map(|t| t.version).collect(),
            Type::INT8_ARRAY,
        );
        let key = quote(&update.key.column);
        let version = quote(&update.version.column);
        // 只检查具备写入资格的行，避免提前暴露不符合状态的原币种。更新时仍须再次匹配。
        let (state, indexes) = update.state_predicate(&mut args);
        let sql = format!(
            "SELECT t.{key}, t.{version}, ARRAY[{}]
               FROM {} AS t JOIN unnest({keys}, {versions}) AS s(k, v)
                 ON t.{key} = s.k AND t.{version} = s.v{state}
              ORDER BY t.{key} FOR UPDATE OF t",
            selected.join(", "),
            quote(&update.model.table)
        );
        let mut statement = Statement::write(
            "currencyCheck",
            columns,
            targets.keys().copied().collect(),
            &args,
        );
        statement.condition_indexes = indexes;
        Self {
            query: BoundSql {
                sql,
                args,
                statement,
            },
            targets,
        }
    }

    pub(super) async fn check(self, tx: &Transaction<'_>, trace: &mut Trace) -> Result<()> {
        let query = self.query;
        trace.record(query.statement);
        trace.driver_call_count += 1;
        let rows = tx.query_typed(&query.sql, &query.args.params()).await?;
        trace.rows(rows.len());
        let mut originals = HashMap::with_capacity(rows.len());
        for row in rows {
            let key = row.try_get(0)?;
            let original = (row.try_get(1)?, row.try_get(2)?);
            if originals.insert(key, original).is_some() {
                return Err(Error::Conflict);
            }
        }
        let statement = trace.statements.last_mut().ok_or(Error::Plan)?;
        verify(self.targets, originals, statement)
    }
}

fn verify(
    targets: BTreeMap<usize, Target>,
    mut originals: HashMap<Uuid, (i64, Vec<String>)>,
    statement: &mut Statement,
) -> Result<()> {
    // 加锁按主键，证据按原项。先保留所有实际命中，再决定全批能否进入更新。
    let mut checks = Vec::new();
    let mut incomplete = false;
    for (input_index, target) in targets {
        let Some((version, codes)) = originals.remove(&target.key) else {
            continue;
        };
        if version != target.version {
            continue;
        }
        statement.matched_indexes.push(input_index);
        for check in target.checks {
            let state = check.state(codes.get(check.position).ok_or(Error::Database)?)?;
            incomplete |= state == CurrencyState::Incomplete;
            checks.push(CurrencyCheck {
                input_index,
                currency_field_id: check.field_id,
                columns: check.columns,
                state,
            });
        }
    }
    statement.currency_checks = Some(checks);
    if !originals.is_empty() || statement.matched_indexes != statement.input_indexes {
        return Err(Error::Conflict);
    }
    if incomplete {
        return Err(Error::Input);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_real_currency_change_requires_every_amount() {
        let mut check = Comparison {
            position: 0,
            field_id: "unit".into(),
            columns: vec!["amount".into()],
            requested: None,
            all_amounts_supplied: false,
        };
        assert_eq!(check.state("CNY"), Ok(CurrencyState::Retained));
        assert_eq!(check.state(""), Err(Error::Database));
        check.requested = Some("CNY".into());
        assert_eq!(check.state("CNY"), Ok(CurrencyState::Same));
        assert_eq!(check.state("USD"), Ok(CurrencyState::Incomplete));
        check.all_amounts_supplied = true;
        assert_eq!(check.state("USD"), Ok(CurrencyState::Changed));
    }

    #[test]
    fn no_version_match_has_an_empty_check_list_only_after_reading() {
        let target = Target {
            key: Uuid::nil(),
            version: 2,
            checks: vec![],
        };
        let mut statement =
            Statement::write("currencyCheck", vec![], vec![0], &Bindings::default());
        let estimate = serde_json::to_value(&statement).unwrap();
        assert!(estimate.get("currencyChecks").is_none());
        assert_eq!(
            verify(
                BTreeMap::from([(0, target)]),
                HashMap::new(),
                &mut statement
            ),
            Err(Error::Conflict)
        );
        let checked = serde_json::to_value(statement).unwrap();
        assert_eq!(checked["matchedIndexes"], serde_json::json!([]));
        assert_eq!(checked["currencyChecks"], serde_json::json!([]));
    }
}
