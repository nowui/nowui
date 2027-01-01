use super::super::{Bindings, BoundSql, Commit, Outcome, Statement, Target, Trace, Type, lock};
use super::*;
use crate::{
    api::write::{Change, Write},
    security::fields::Item,
};
use serde_json::Value;
use std::{num::NonZeroU64, time::Instant};
use zeroize::Zeroize;

impl<A: FieldAuthority, K: security::Authority> Store<'_, A, K> {
    fn write(&self, who: Uuid, mask: &[usize], mut rows: Vec<Change>) -> Result<Write> {
        let mut args = Bindings::default();
        let ids = args.push_array(rows.iter().map(|r| r.key).collect(), Type::UUID_ARRAY);
        let versions = args.push_array(rows.iter().map(|r| r.version).collect(), Type::INT8_ARRAY);
        let mut params = format!("{ids},{versions}");
        let mut names = "k,v".to_owned();
        let mut set = "version=s.v+1,updated_at=CURRENT_TIMESTAMP(6)".to_owned();
        let mut columns = vec![];
        let mut checked = vec![];
        for (position, &index) in mask.iter().enumerate() {
            let field = self.writer.update.columns[index];
            let (i, column) = self
                .columns
                .iter()
                .enumerate()
                .find(|(_, c)| c.field.id == field.id)
                .ok_or(Error::Plan)?;
            let items: Vec<_> = rows
                .iter()
                .map(|r| {
                    Ok(Item {
                        index: r.index,
                        object: r.key,
                        version: NonZeroU64::new((r.version + 1) as u64).ok_or(Error::Input)?,
                        value: match &r.values[position] {
                            Value::Null => None,
                            Value::String(s) => Some(s.as_str()),
                            _ => return Err(Error::Input),
                        },
                    })
                })
                .collect::<Result<_>>()?;
            let sealed = protection(column.lookup.protect_input(
                self.keys,
                who,
                &column.input,
                &items,
            ))?;
            let mut data = Vec::new();
            let mut tags = Vec::new();
            for item in sealed {
                let (bytes, tag) = protection(item.value.stored(self.generation))?;
                data.push(bytes);
                tags.push(tag);
            }
            let data = args.push_array(data, Type::BYTEA_ARRAY);
            let tags = args.push_array(tags, Type::BYTEA_ARRAY);
            params.push_str(&format!(",{data},{tags}"));
            names.push_str(&format!(",d{i},t{i}"));
            set.push_str(&format!(",data{i}=s.d{i},tag{i}=s.t{i},rev{i}=s.v+1"));
            checked.push(format!(
                "d.data{i}=s.d{i} AND d.tag{i}=s.t{i} AND d.rev{i}=d.version"
            ));
            columns.push(field.name.clone());
        }
        // 逐项回读数据库内的相等判定。应用无需取回密文和查找依据。
        for row in &mut rows {
            row.version += 1;
            for value in &mut row.values {
                if let Value::String(text) = value {
                    text.zeroize()
                }
                *value = Value::Bool(true);
            }
        }
        let key = &self.key;
        let sql = format!(
            "UPDATE {} AS d SET {set} FROM unnest({params}) s({names})
            WHERE d.{key}=s.k AND d.version=s.v
            RETURNING d.{key},d.version,jsonb_build_array({})",
            self.table,
            checked.join(",")
        );
        let statement = Statement::write(
            "protectedUpdate",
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

    fn snapshot(&self, a: &A, proof: &Verified) -> Result<super::super::super::Snapshot> {
        let mut snapshot = a
            .current(self.writer.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        for p in &mut snapshot.paths {
            for column in &self.columns {
                let policy = column.policy;
                if !a.allows(p, policy.field, Use::ProtectAndIndex(policy.equality_rule)) {
                    p.grant
                        .write
                        .remove(&format!("{}.{}", self.page.model.name, column.field.name));
                }
            }
        }
        Ok(snapshot)
    }

    pub(super) async fn apply_update(
        &self,
        request: A::Request,
        body: &str,
        trace: &mut Trace,
    ) -> Result<()> {
        let source = self.source.current(None).await?;
        let generation = source.0;
        let proof = source.1.verify(request).ok_or(Error::Forbidden)?;
        self.writer.check_proof(&proof)?;
        let who = subject(&proof)?;
        let snapshot = self.snapshot(&source.1, &proof)?;
        let (decision, groups) = self.writer.prepare(&proof, &snapshot, body, trace)?;
        drop(source);
        let mut targets = Vec::with_capacity(decision.paths.len());
        let mut writes = Vec::new();
        for (mask, rows) in groups {
            targets.extend(rows.iter().map(|r| Target {
                index: r.index,
                key: r.key,
                version: r.version,
                path: decision.paths[r.index],
                mask: mask.clone(),
            }));
            writes.push(self.write(who, &mask, rows)?);
        }
        targets.sort_unstable_by_key(|t| t.index);
        trace.group_count = Some(writes.len());
        let mut conn = self.connection(trace, Instant::now()).await?;
        let tx = conn.client().transaction().await?;
        trace.outcome = Outcome::Failed;
        let result = async {
            self.check(&tx).await?;
            trace.protection_check_count += 1;
            let recheck = async || {
                let guard = self.source.current(Some(generation)).await?;
                self.writer
                    .recheck_paths(&proof, &targets, &self.snapshot(&guard.1, &proof)?)?;
                if self.target.changed() {
                    return Err(Error::Protection);
                }
                Ok(guard)
            };
            drop(recheck().await?);
            let query = self.writer.update.lock_rows(&targets);
            let complete = lock(&tx, query, &targets, trace).await?;
            drop(recheck().await?);
            if !complete {
                return Err(Error::Conflict);
            }
            for write in writes {
                write.apply(&tx, trace, None).await?;
            }
            recheck().await
        }
        .await;
        let guard = match result {
            Ok(guard) => guard,
            Err(e) => {
                tx.rollback().await?;
                conn.release();
                trace.outcome = Outcome::RolledBack;
                return Err(e);
            }
        };
        trace.outcome = Outcome::Unknown;
        let pending = Commit {
            uncertain: &self.source.uncertain,
            confirmed: false,
        };
        pending.confirm(tx.commit()).await?;
        drop(guard);
        conn.release();
        trace.result_count = Some(0);
        trace.outcome = Outcome::Committed;
        Ok(())
    }
}
