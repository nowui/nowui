//! 整个范围用同一条语句读取。父行不存在、版本缺失和成员为空分别处理。
use nowui_ir::{CollectionQuery, quote_identifier as quote};
use serde_json::{Value, json};
use tokio_postgres::types::Type;
use uuid::Uuid;

use super::{
    Api, Error, Grant, Result, Trace,
    admission::Admission,
    collection::TABLE,
    db::{Bindings, BoundSql},
    field, input,
    trace::Statement,
};

impl Api {
    fn collection_sql(
        &self,
        q: &CollectionQuery,
        grant: &Grant,
        raw: &str,
    ) -> Result<(BoundSql, Uuid)> {
        let input::Object(fields) = input::object(raw)?;
        let value = fields
            .get(&q.parent.input)
            .filter(|_| fields.len() == 1)
            .ok_or(Error::Input)?;
        let text: String = serde_json::from_str(value.get()).map_err(|_| Error::Input)?;
        let requested = input::key(&text)?;
        let scope = self.collection_version.as_ref().ok_or(Error::Plan)?;
        let r = scope.role.relation(&self.plan)?;
        let member = field(r.child, &q.member.field.field)?;
        grant.allow_collection(r, member, requested)?;

        let mut args = Bindings::default();
        let id = args.push(requested, Type::UUID);
        let model = args.push(input::key(&r.child.id)?, Type::UUID);
        let role = args.push(input::key(&r.foreign.id)?, Type::UUID);
        let limit = args.push(i64::from(q.max_items) + 1, Type::INT8);
        // 只取已授权范围内的成员外键，无需再读取目标表中的行。多取一条只用来拒绝截断。
        let sql = format!(
            "SELECT p.{key}, v.version, c.{member}
             FROM {parent} p
             LEFT JOIN {TABLE} v ON v.model_id = {model} AND v.foreign_key_id = {role}
                 AND v.parent_id = p.{key} AND v.active
             LEFT JOIN {child} c ON c.{foreign} = p.{key}
             WHERE p.{key} = {id}
             ORDER BY c.{member} ASC LIMIT {limit}",
            parent = quote(&r.parent.table),
            key = quote(&r.key.column),
            child = quote(&r.child.table),
            foreign = quote(&r.foreign.column),
            member = quote(&member.column),
        );
        let columns = vec![
            r.key.name.clone(),
            r.foreign.name.clone(),
            member.name.clone(),
        ];
        let statement = Statement::read("collection", columns, vec![0, 1], &args);
        Ok((
            BoundSql {
                sql,
                args,
                statement,
            },
            requested,
        ))
    }

    pub(super) async fn collection(
        &self,
        q: &CollectionQuery,
        grant: &Grant,
        raw: &str,
        admission: &Admission,
        trace: &mut Trace,
    ) -> Result<Value> {
        let (query, requested) = self.collection_sql(q, grant, raw)?;
        let rows = self.read_rows(query, admission, trace).await?;
        let rows = rows
            .iter()
            .map(|row| Ok((row.try_get(0)?, row.try_get(1)?, row.try_get(2)?)));
        let (version, members) = decode(requested, q.max_items, &q.on_missing.code, rows)?;
        let items: Vec<_> = members
            .into_iter()
            .map(|id| json!({(q.member.name.as_str()):id.to_string()}))
            .collect();
        Ok(json!({
            (q.scope.as_str()): {
                (q.key.name.as_str()): requested.to_string(),
                (q.version.name.as_str()): version.to_string(),
            },
            (q.items.as_str()): items,
        }))
    }
}

fn decode(
    requested: Uuid,
    max: u32,
    missing: &str,
    rows: impl ExactSizeIterator<Item = Result<(Uuid, Option<i64>, Option<Uuid>)>>,
) -> Result<(i64, Vec<Uuid>)> {
    let count = rows.len();
    let mut version = None;
    let mut members = Vec::with_capacity(count);
    for row in rows {
        let (parent, actual, member) = row?;
        let observed = actual.filter(|n| *n > 0).ok_or(Error::Protection)?;
        if parent != requested || version.is_some_and(|v| v != observed) {
            return Err(Error::Protection);
        }
        version = Some(observed);
        match member {
            // 成员列已核准为非空，只有空组的左连接可以返回这一行 NULL。
            None if count == 1 => {}
            Some(id) if members.last().is_none_or(|last| *last < id) => {
                if members.len() == max as usize {
                    return Err(Error::Limit);
                }
                members.push(id);
            }
            _ => return Err(Error::Database),
        }
    }
    Ok((
        version.ok_or_else(|| Error::Declared(missing.to_owned()))?,
        members,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn absent_parent_missing_version_and_empty_members_are_distinct() {
        let p = Uuid::from_u128(1);
        let row = |v| Ok((p, v, None));
        assert_eq!(
            decode(p, 2, "ABSENT", std::iter::empty()),
            Err(Error::Declared("ABSENT".into()))
        );
        for version in [None, Some(0)] {
            assert_eq!(
                decode(p, 2, "ABSENT", [row(version)].into_iter()),
                Err(Error::Protection)
            );
        }
        assert_eq!(
            decode(p, 2, "ABSENT", [row(Some(i64::MAX))].into_iter()),
            Ok((i64::MAX, vec![]))
        );
    }

    #[test]
    fn extra_member_cannot_turn_into_a_truncated_success() {
        let parent = Uuid::from_u128(1);
        let rows = |count: usize| {
            (0..count).map(move |i| Ok((parent, Some(1), Some(Uuid::from_u128(i as u128 + 2)))))
        };
        let (_, members) = decode(parent, 100, "MISSING", rows(100)).unwrap();
        assert_eq!(members.len(), 100);
        assert_eq!(members.last(), Some(&Uuid::from_u128(101)));
        assert_eq!(decode(parent, 100, "MISSING", rows(101)), Err(Error::Limit));
    }

    #[test]
    fn incomplete_mixed_or_unordered_members_are_never_delivered() {
        let [p, a, b] = [1, 2, 3].map(Uuid::from_u128);
        let row = |id| (p, Some(7), Some(id));
        let check = |max, entries: [_; 2]| decode(p, max, "ABSENT", entries.into_iter().map(Ok));
        assert_eq!(check(2, [row(a), row(b)]), Ok((7, vec![a, b])));
        assert_eq!(check(1, [row(a), row(b)]), Err(Error::Limit));
        for invalid in [
            row(a),
            (p, Some(7), None),
            (a, Some(7), Some(b)),
            (p, Some(8), Some(b)),
        ] {
            assert!(check(2, [row(a), invalid]).is_err());
        }
        assert!(check(2, [row(b), row(a)]).is_err());
    }
}
