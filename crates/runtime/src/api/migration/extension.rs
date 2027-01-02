use super::{
    Api, ApiPlan, Error, Field, FieldKind, Model, Report, Result, Transaction, Value, quote, setup,
};
use nowui_ir::FieldDefault;

impl Api {
    /// 仅在原独占核验事务中扩列。来源、复制批准及账本由独立执行器核对。
    /// 调用方须在任一步失败时回滚整个事务。
    pub async fn extend_text(
        &self,
        tx: &Transaction<'_>,
        before: &Report,
        next_plan: &ApiPlan,
        model_id: &str,
        field_id: &str,
    ) -> Result<Report> {
        let (locked, next) = self.deployment_target(tx, before, next_plan, false).await?;
        if self.plan.operations != next.plan.operations {
            return Err(Error::Plan);
        }
        let (model, field) = addition(&self.plan.models, &next.plan.models, model_id, field_id)?;
        let length =
            i32::try_from(field.max_length.ok_or(Error::Plan)?).map_err(|_| Error::Plan)?;
        if self.deployment_catalog(tx).await? != locked.objects {
            return Err(Error::Protection);
        }
        tx.batch_execute(&format!(
            "ALTER TABLE ONLY {}.{} ADD COLUMN {}",
            quote(&self.target.schema),
            quote(&model.table),
            setup::definition(field)?
        ))
        .await?;

        // 目录基线保存解析树。先独立核准本次长度检查，再用同一棵树定位唯一新增规则。
        let row = tx
            .query_opt(
                "SELECT a.attnum, jsonb_build_array(c.conbin::text, c.connoinherit)::text
             FROM pg_catalog.pg_class t
             JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid
             JOIN pg_catalog.pg_constraint c ON c.conrelid=t.oid AND c.conkey=ARRAY[a.attnum]
             WHERE t.relnamespace=current_schema()::regnamespace AND t.relname=$1 AND a.attname=$2
             AND a.atttypid='pg_catalog.text'::regtype AND a.atttypmod=-1
             AND a.attcollation=(SELECT typcollation FROM pg_catalog.pg_type WHERE oid=a.atttypid)
             AND NOT (a.attnotnull OR a.atthasmissing OR a.attisdropped)
             AND a.attidentity='' AND a.attgenerated='' AND a.attacl IS NULL
             AND c.contype='c' AND c.convalidated AND c.conenforced
             AND NOT (c.connoinherit OR c.condeferrable OR c.condeferred)
             AND pg_get_expr(c.conbin,c.conrelid) COLLATE \"C\" =
                 format('(char_length(%I) <= %s)',a.attname,$3::int)",
                &[&model.table, &field.column, &length],
            )
            .await?
            .ok_or(Error::Protection)?;
        let observed = next.deployment_catalog(tx).await?;
        check_delta(
            &locked.objects,
            &observed,
            &model.table,
            &field.column,
            row.try_get(0)?,
            row.try_get(1)?,
        )?;
        next.publish(tx, before, locked, observed).await
    }
}

fn addition<'a>(
    old: &[Model],
    new: &'a [Model],
    model_id: &str,
    field_id: &str,
) -> Result<(&'a Model, &'a Field)> {
    let at = new
        .iter()
        .position(|m| m.id == model_id)
        .ok_or(Error::Plan)?;
    let model = &new[at];
    let index = model
        .fields
        .iter()
        .rposition(|f| !f.kind.is_system())
        .ok_or(Error::Plan)?;
    let field = &model.fields[index];
    if field.id != field_id
        || field.kind != FieldKind::Text
        || !field.nullable
        || field.default != Some(FieldDefault::Null)
        || !matches!(field.max_length, Some(1..))
    {
        return Err(Error::Plan);
    }
    let mut retained = new.to_vec();
    retained[at].fields.remove(index);
    if retained != old
        || !old[at].fields.iter().any(|f| {
            f.kind == FieldKind::Text
                && f.nullable
                && f.default == Some(FieldDefault::Null)
                && f.max_length == field.max_length
        })
    {
        return Err(Error::Plan);
    }
    Ok((model, field))
}

// 新列追加到物理末尾，不能用声明中的字段顺序推算原列号。
// 去掉已核准的唯一增量后，所有对象（含旧列号、授权与约束）必须与持锁基线完全一致。
fn check_delta(
    old: &Value,
    new: &Value,
    table: &str,
    column: &str,
    position: i16,
    expression: &str,
) -> Result<()> {
    let mut retained = new.clone();
    let columns = retained[table]["columns"]
        .as_object_mut()
        .ok_or(Error::Protection)?;
    let added = columns.remove(column).ok_or(Error::Protection)?;
    let last = columns
        .values()
        .filter_map(|c| c["position"].as_i64())
        .max()
        .ok_or(Error::Protection)?;
    if last != i64::from(position) - 1
        || added["position"] != position
        || !added
            .get("default")
            .is_some_and(|v| v.is_null() || v == "NULL::text")
    {
        return Err(Error::Protection);
    }
    let constraints = &mut retained[table]["constraints"];
    let checks = constraints["c"].as_array_mut().ok_or(Error::Protection)?;
    let key = serde_json::json!([position]);
    let index = checks
        .iter()
        .position(|c| c[0] == key && c[8] == expression)
        .ok_or(Error::Protection)?;
    checks.remove(index);
    if checks.is_empty() {
        constraints
            .as_object_mut()
            .ok_or(Error::Protection)?
            .remove("c");
    }
    if &retained != old {
        return Err(Error::Protection);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_one_equal_length_nullable_text_with_explicit_null_can_be_added() {
        let span = json!({"file":"type.ts","start":1,"end":2});
        let old: Vec<Model> = serde_json::from_value(json!([{
            "moduleId":"m","id":"t","name":"T","table":"t","span":span,
            "fields":[{"name":"a","id":"f","column":"a","kind":"text",
                      "maxLength":8,"nullable":true,"default":"null","span":span}]
        }]))
        .unwrap();
        let mut next = old.clone();
        let mut field = old[0].fields[0].clone();
        field.name = "b".into();
        field.column = "b".into();
        field.id = "g".into();
        next[0].fields.push(field);
        let valid = |models: &[Model]| addition(&old, models, "t", "g").is_ok();
        assert!(valid(&next));
        assert!(addition(&old, &next, "t", "f").is_err());
        let reject = |change: fn(&mut Vec<Field>)| {
            let mut altered = next.clone();
            change(&mut altered[0].fields);
            assert!(!valid(&altered));
        };
        reject(|fields| fields[1].max_length = Some(9));
        reject(|fields| fields[1].nullable = false);
        reject(|fields| fields[1].default = None);
        reject(|fields| fields[1].default = Some(FieldDefault::Text("null".into())));
        reject(|fields| fields[0].column = "c".into());
        reject(|fields| fields.push(fields[1].clone()));
    }

    #[test]
    fn only_verified_column_and_check_may_differ_from_locked_catalog() {
        let mut old = json!({"t":{"oid":7,"columns":{"a":{"position":1}},
            "constraints":{"p":[[1]]}}});
        let mut new = old.clone();
        new["t"]["columns"]["b"] = json!({"position":2,"default":null});
        let check = json!([[2], 0, null, true, false, false, 0, null, "length"]);
        new["t"]["constraints"]["c"] = json!([check]);
        let verify = |old: &Value, new: &Value| check_delta(old, new, "t", "b", 2, "length");
        assert_eq!(verify(&old, &new), Ok(()));
        old["t"]["constraints"]["c"] = json!([[[1], "original"]]);
        new["t"]["constraints"]["c"] = json!([check, [[1], "original"]]);
        assert_eq!(verify(&old, &new), Ok(()));
        for (path, value) in [
            ("/t/oid", json!(8)),
            ("/t/columns/a/position", json!(3)),
            ("/t/columns/b/default", json!("'x'::text")),
            ("/t/constraints/c/0/8", json!("other")),
            ("/t/constraints/c/1/1", json!("changed")),
        ] {
            let mut altered = new.clone();
            *altered.pointer_mut(path).unwrap() = value;
            assert_eq!(verify(&old, &altered), Err(Error::Protection));
        }
    }
}
