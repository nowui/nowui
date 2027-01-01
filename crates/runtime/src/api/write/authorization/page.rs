//! 受信宿主仅能执行独立批准的直接分页。认证模型不进入业务库。
use super::{
    Authority, Error, Grant, LocalSource, Result, Root, Snapshot, Trace, Uuid, Verified, allow,
    model, setup,
};
use crate::{
    Rejection,
    api::{Api, Database, Outcome, Report, access::MAX_KEYS, db::BoundSql, input, output},
};
use nowui_ir::{ApiPlan, DirectPage, FieldKind, Model};
use std::{
    collections::{BTreeSet, HashSet},
    time::{Duration, SystemTime},
};

/// 由宿主独立核准。三个用途列表分别按声明顺序给出原字段永久身份。
pub struct PageApproval {
    pub root: Root,
    pub module_id: String,
    pub model_id: String,
    pub read: Vec<String>,
    pub filter: Vec<String>,
    pub order: Vec<String>,
}

/// 仅用于可信宿主离线复核，不能持此结果取数。
pub struct PageDecision {
    pub path_count: usize,
    pub allowed_key_count: usize,
    pub condition_indexes: Vec<usize>,
}

pub struct ControlledPage<'a, A> {
    api: Api,
    page: DirectPage<'a>,
    root: Root,
    source: &'a LocalSource<A>,
}

#[derive(PartialEq, Eq)]
pub(super) struct Scope {
    pub(super) rows: BTreeSet<Uuid>,
    paths: BTreeSet<Uuid>,
}

fn storage(plan: &ApiPlan, base: &Model) -> Result<BTreeSet<String>> {
    let mut pending = vec![base];
    let mut ids = BTreeSet::new();
    while let Some(table) = pending.pop() {
        if !ids.insert(table.id.clone()) {
            continue;
        }
        if table.module_id != base.module_id || table.fields.iter().any(|f| f.sensitive.is_some()) {
            return Err(Error::Plan);
        }
        for field in &table.fields {
            if field.kind == FieldKind::Reference {
                pending.push(model(
                    plan,
                    field.references.as_deref().ok_or(Error::Plan)?,
                )?);
            }
        }
    }
    Ok(ids)
}

pub(super) fn decide(
    page: &DirectPage<'_>,
    root: Root,
    proof: &Verified,
    snapshot: Snapshot,
    indexes: &[usize],
) -> Result<(Scope, Grant)> {
    let now = SystemTime::now();
    let ctx = proof.context;
    if ctx.root != root
        || !ctx.valid(None)
        || snapshot.current.context != ctx
        || proof.expires_at.min(snapshot.current.expires_at) <= now
    {
        return Err(Error::Forbidden);
    }
    let mut scope = Scope {
        rows: BTreeSet::new(),
        paths: BTreeSet::new(),
    };
    let mut template = None;
    let mut seen = HashSet::new();
    for p in snapshot.paths {
        if p.id.is_nil() || !seen.insert(p.id) {
            return Err(Error::Forbidden);
        }
        let g = p.grant;
        if p.context != ctx
            || !p.operation_allowed
            || p.expires_at <= now
            || g.operation_id != page.operation.id
            || page
                .read
                .iter()
                .any(|(_, f)| allow(&g.read, page.model, f).is_err())
            || page
                .order
                .iter()
                .any(|(_, f)| allow(&g.order, page.model, f).is_err())
            || indexes
                .iter()
                .any(|&i| allow(&g.filter, page.model, page.filter[i].1).is_err())
        {
            continue;
        }
        let keys = match g.keys(page.model) {
            Ok(keys) => keys,
            Err(Error::Forbidden) => continue,
            Err(e) => return Err(e),
        };
        scope.rows.extend(keys);
        if scope.rows.len() > MAX_KEYS {
            return Err(Error::Limit);
        }
        scope.paths.insert(p.id);
        template.get_or_insert(g);
    }
    // 每条入选路径已经独立具备全部用途。仅合并行，不拼接字段授权。
    Ok((scope, template.ok_or(Error::Forbidden)?))
}

impl<'a, A: Authority> ControlledPage<'a, A> {
    pub fn bind(
        plan: &'a mut ApiPlan,
        approval: PageApproval,
        source: &'a LocalSource<A>,
        database: Database,
    ) -> Result<Self> {
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        let page = plan.authentication_page().map_err(|_| Error::Plan)?;
        setup::validate_page(plan)?;
        let root = approval.root;
        if [
            root.scope.environment,
            root.scope.domain,
            root.scope.application,
            root.operation,
        ]
        .iter()
        .any(Uuid::is_nil)
            || plan.assembly.application.id != root.scope.application.to_string()
            || root.build_id != plan.build_id.as_bytes()
            || page.operation.id != root.operation.to_string()
            || page.model.module_id != approval.module_id
            || page.model.id != approval.model_id
            || !page.read.iter().map(|(_, f)| &f.id).eq(&approval.read)
            || !page.filter.iter().map(|(_, f)| &f.id).eq(&approval.filter)
            || !page.order.iter().map(|(_, f)| &f.id).eq(&approval.order)
            || !page.query.exists.is_empty()
        {
            return Err(Error::Plan);
        }
        let tables = storage(plan, page.model)?;
        let (pool, target) = database.pool()?;
        let mut api = Api::configured(plan.clone(), vec![], None, pool, target)?;
        api.page_tables = Some(tables);
        Ok(Self {
            api,
            page,
            source,
            root,
        })
    }
    /// 仅限独立所有者初始化空模式。其他模型的种子必须为空或省略。
    pub async fn initialize(&self, owner: Database, fixtures: &str) -> Result<()> {
        self.api.initialize(fixtures, Some(owner)).await
    }

    pub async fn refresh(&self) -> Result<Report> {
        self.api.refresh().await
    }

    fn resolve(&self, a: &A, proof: &Verified, indexes: &[usize]) -> Result<(Scope, Grant)> {
        if proof.context.root != self.root
            || !proof.context.valid(None)
            || proof.expires_at <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        let current = a
            .current(self.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        decide(&self.page, self.root, proof, current, indexes)
    }

    fn prepare(
        &self,
        a: &A,
        request: A::Request,
        raw: &str,
    ) -> Result<(Verified, Scope, BoundSql)> {
        let proof = a.verify(request).ok_or(Error::Forbidden)?;
        let input = input::object(raw)?;
        let mut indexes = Vec::new();
        for (i, (filter, _)) in self.page.filter.iter().enumerate() {
            if input.0.contains_key(&filter.input) {
                indexes.push(i)
            } else if filter.required {
                return Err(Error::Input);
            }
        }
        let (scope, grant) = self.resolve(a, &proof, &indexes)?;
        let grant = grant.for_page(self.page.model, scope.rows.clone());
        let sql = self.api.page_input(self.page.query, &grant, input)?;
        if sql.statement.condition_indexes.as_deref() != Some(&indexes) {
            return Err(Error::Plan);
        }
        Ok((proof, scope, sql))
    }

    pub async fn evaluate(&self, request: A::Request, raw: &str) -> Result<PageDecision> {
        if raw.len() > self.api.plan.max_request_bytes as usize
            || raw.len() > crate::api::MAX_REQUEST_BYTES
        {
            return Err(Error::Limit);
        }
        let source = self.source.current(None).await?;
        let (_, scope, sql) = self.prepare(&source.1, request, raw)?;
        Ok(PageDecision {
            path_count: scope.paths.len(),
            allowed_key_count: scope.rows.len(),
            condition_indexes: sql.statement.condition_indexes.ok_or(Error::Plan)?,
        })
    }

    pub async fn execute(
        &self,
        request: A::Request,
        raw: &str,
        trace: &mut Trace,
    ) -> Result<Vec<u8>> {
        if trace.build_id != self.api.plan.build_id
            || trace.operation_id != self.page.operation.id
            || trace.outcome != Outcome::Rejected
            || trace.receipt_lookup
            || !trace.statements.is_empty()
        {
            return Err(Error::Forbidden);
        }
        let work = self.api.budget.run(std::slice::from_ref(&raw), |_| async {
            let source = self.source.current(None).await?;
            let generation = source.0;
            trace.input_count = Some(1);
            let (proof, scope, sql) = self.prepare(&source.1, request, raw)?;
            drop(source);
            let admission = self.api.authorize(self.page.operation, trace).await?;
            let indexes = sql.statement.condition_indexes.clone().ok_or(Error::Plan)?;
            let recheck = |a: &A| -> Result<()> {
                if self.resolve(a, &proof, &indexes)?.0 != scope {
                    return Err(Error::Forbidden);
                }
                Ok(())
            };
            let page = self
                .api
                .fetch_page(self.page.query, sql, &admission, trace, async || {
                    let source = self.source.current(Some(generation)).await?;
                    recheck(&source.1)
                })
                .await?;
            let bytes = output::encode(&page)?;
            let source = self.source.current(Some(generation)).await?;
            recheck(&source.1)?;
            admission.check(trace)?;
            trace.result_count = Some(page["list"].as_array().ok_or(Error::Database)?.len());
            trace.outcome = Outcome::Read;
            Ok(bytes)
        });
        match tokio::time::timeout(Duration::from_secs(8), work).await {
            Ok(Ok(r)) => r,
            Ok(Err(Rejection::TooManyItems | Rejection::TooManyBytes)) => Err(Error::Limit),
            _ => Err(Error::Busy),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        Principal,
        tests::{context, fixture, path, verified},
    };
    use super::*;
    use nowui_ir::Query;
    use serde_json::json;

    #[test]
    fn only_complete_paths_for_current_appointment_contribute_keys() {
        let ctx = context();
        let (model, op) = fixture(ctx, None);
        let span = &op.span;
        let field = |name: &str| json!({"model":"T","field":name,"span":span});
        let q: Query = serde_json::from_value(json!({
            "model":"T","projection":[{"name":"value","field":field("a"),"span":span}],
            "filters":[{"input":"enabled","inputSpan":span,"field":field("flag"),"operator":"equal","span":span}],
            "orderBy":[{"field":field("id"),"direction":"asc","span":span}],
            "page":{"defaultPageSize":20,"maxPageSize":100,"span":span}
        })).unwrap();
        let page = DirectPage {
            operation: &op,
            model: &model,
            query: &q,
            read: vec![(&q.projection[0], &model.fields[3])],
            filter: vec![(&q.filters[0], &model.fields[2])],
            order: vec![(&q.order_by[0], &model.fields[0])],
        };
        let complete = |id| {
            let mut p = path(ctx, id, &[]);
            p.grant.read.insert("T.a".into());
            p.grant.order.insert("T.id".into());
            p
        };
        let run = |current, paths, indexes: &[usize]| {
            decide(
                &page,
                ctx.root,
                &verified(ctx),
                Snapshot {
                    current: verified(current),
                    paths,
                },
                indexes,
            )
        };
        let (x, y) = (Uuid::new_v4(), Uuid::new_v4());
        let mut other = complete(Uuid::new_v4());
        if let Principal::Login {
            ref mut appointment,
            ..
        } = other.context.principal
        {
            *appointment = Some(Uuid::new_v4());
        }
        let (scope, grant) = run(
            ctx,
            vec![complete(x), complete(y), complete(x), other],
            &[0],
        )
        .unwrap();
        assert_eq!(scope.paths.len(), 3);
        assert_eq!(scope.rows, BTreeSet::from([x, y]));
        let merged = grant.for_page(&model, scope.rows.clone());
        assert_eq!(merged.keys(&model).unwrap(), &scope.rows);
        let omitted = || {
            let mut p = complete(x);
            p.grant.filter.clear();
            p
        };
        assert!(run(ctx, vec![omitted()], &[]).is_ok());
        let mut missing = complete(x);
        missing.grant.order.clear();
        assert!(matches!(
            run(ctx, vec![omitted(), missing], &[0]),
            Err(Error::Forbidden)
        ));
        let mut stale = ctx;
        stale.revision = Uuid::new_v4();
        assert!(matches!(
            run(stale, vec![complete(x)], &[]),
            Err(Error::Forbidden)
        ));
        let mut expired = complete(x);
        expired.expires_at = SystemTime::UNIX_EPOCH;
        assert!(matches!(
            run(ctx, vec![expired], &[]),
            Err(Error::Forbidden)
        ));
    }
}
