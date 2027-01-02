//! 只接收按原合同完成校验和逐项授权的普通更新。摘要及定位材料均限内部使用。
use super::{ApiPlan, BoundUpdate, Error, Groups, Principal, Result, Root, Scope, Uuid, Verified};
use nowui_ir::{Recovery, digest, uuid_v4};

pub(super) const NORMALIZATION: i16 = 1;

#[derive(PartialEq, Eq)]
pub(super) struct Intent {
    pub scope: Scope,
    pub subject: Uuid,
    pub operation: Uuid,
    pub key: Uuid,
    pub appointment: Option<Uuid>,
    pub build_id: String,
    pub normalization: i16,
    pub digest: String,
}

impl<'a> BoundUpdate<'a, ()> {
    pub(super) fn bind_receipt(plan: &'a mut ApiPlan, root: Root) -> Result<Self> {
        if plan.has_access_exceptions() {
            return Err(Error::Plan);
        }
        let bound = Self::bind_kind(plan, root, (), Some(Recovery::Receipt))?;
        if bound.command.precondition.is_some() {
            return Err(Error::Plan);
        }
        Ok(bound)
    }

    pub(super) fn intent(&self, proof: &Verified, key: Uuid, groups: &Groups) -> Result<Intent> {
        self.check_proof(proof)?;
        let Principal::Login {
            subject,
            appointment,
            ..
        } = proof.context.principal
        else {
            return Err(Error::Forbidden);
        };
        if self.command.recovery != Some(Recovery::Receipt) {
            return Err(Error::Plan);
        }
        if !uuid_v4(&key.to_string()) {
            return Err(Error::Input);
        }

        Ok(Intent {
            scope: self.root.scope,
            subject,
            operation: self.root.operation,
            key,
            appointment,
            build_id: self.build_id.to_owned(),
            normalization: NORMALIZATION,
            digest: self.content_digest(groups)?,
        })
    }

    // 送审时和实际提交时共用同一规范。授权身份、投票资格和原键仍各自核验。
    pub(super) fn content_digest(&self, groups: &Groups) -> Result<String> {
        // 同一行按 set 声明顺序配对实际列身份和值。缺项没有配对，显式 null 保留。
        let mut rows = Vec::new();
        for (mask, changes) in groups {
            for change in changes {
                if mask.len() != change.values.len() {
                    return Err(Error::Plan);
                }
                let mut fields = Vec::with_capacity(mask.len());
                for (&index, value) in mask.iter().zip(&change.values) {
                    let column = self.update.columns.get(index).ok_or(Error::Plan)?;
                    fields.push((&column.id, value));
                }
                rows.push((
                    change.index,
                    change.key.to_string(),
                    change.version.to_string(),
                    fields,
                ));
            }
        }
        // 分组只影响 SQL 批次。首次写入前按请求原序绑定旧版本，重排不能复用原键。
        rows.sort_unstable_by_key(|row| row.0);
        if rows.is_empty() || rows.iter().enumerate().any(|(i, row)| row.0 != i) {
            return Err(Error::Plan);
        }
        digest(&(
            NORMALIZATION,
            self.build_id,
            &self.op.id,
            &self.update.model.id,
            rows,
        ))
        .map_err(|_| Error::Plan)
    }
}
#[cfg(test)]
mod tests {
    use super::super::{
        Snapshot, Trace, Update,
        tests::{context, fixture, path, verified},
    };
    use super::*;
    use nowui_ir::Action;
    use serde_json::json;

    #[test]
    fn request_order_and_assignments_survive_grouping_and_session_refresh() {
        let ctx = context();
        let (mut table, mut op) = fixture(ctx, None);
        table.fields.last_mut().unwrap().nullable = true;
        let Action::Command(cmd) = &mut op.action else {
            unreachable!()
        };
        cmd.recovery = Some(Recovery::Receipt);
        cmd.precondition = None;
        let Action::Command(cmd) = &op.action else {
            unreachable!()
        };
        let bound = BoundUpdate {
            authority: (),
            root: ctx.root,
            command: cmd,
            update: Update::new(&table, cmd).unwrap(),
            op: &op,
            max_bytes: 2048,
            build_id: "test",
        };
        let key = Uuid::new_v4();
        let x = Uuid::new_v4();
        let y = Uuid::new_v4();
        let make = |ctx, key, body: &str| {
            let proof = verified(ctx);
            let snapshot = Snapshot {
                current: verified(ctx),
                paths: [x, y].map(|k| path(ctx, k, &["T.a", "T.b"])).into(),
            };
            let mut trace = Trace::start(bound.build_id, &bound.op.id);
            let (_, groups) = bound.prepare(&proof, &snapshot, body, &mut trace)?;
            bound.intent(&proof, key, &groups)
        };
        let a = json!({"id":x.to_string(), "version":"9007199254740993", "b":false});
        let b = json!({"id":y.to_string(), "version":"1", "a":0});
        let body = json!({"rows":[a,b]}).to_string();
        let original = make(ctx, key, &body).unwrap();
        let mut refreshed = ctx;
        refreshed.revision = Uuid::new_v4();
        if let Principal::Login {
            session_generation, ..
        } = &mut refreshed.principal
        {
            *session_generation = Uuid::new_v4();
        }
        let reversed_fields =
            format!(r#"{{ "rows": [{{"version":"9007199254740993","b":false,"id":"{x}"}},{b}] }}"#);
        assert!(make(refreshed, key, &reversed_fields).unwrap() == original);
        for changed in [
            json!([b, a]),
            json!([a, {"id":y.to_string(),"version":"1","a":0,"b":null}]),
            json!([a, {"id":y.to_string(),"version":"1","a":0,"b":false}]),
            json!([{"id":x.to_string(),"version":"9007199254740992","b":false}, b]),
        ] {
            let other = make(ctx, key, &json!({"rows":changed}).to_string()).unwrap();
            assert!(other.digest != original.digest);
        }
        assert!(matches!(make(ctx, Uuid::nil(), &body), Err(Error::Input)));
    }
}
