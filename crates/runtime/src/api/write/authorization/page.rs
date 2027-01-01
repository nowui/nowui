//! 受信宿主仅能执行独立批准的直接或单跳关联分页。认证模型不进入业务库。
use super::{
    Authority, Error, Grant, LocalSource, Result, Root, Snapshot, Trace, Uuid, Verified, allow,
    model, setup,
};
use crate::{
    Rejection,
    api::{
        Api, Database, Outcome, Report, access::MAX_KEYS, db::BoundSql, input, output,
        read::PairedRows,
    },
};
use nowui_ir::{AccessMode, ApiPlan, DirectPage, FieldKind, Model, Operation, Query, RelatedPage};
use std::{
    collections::{BTreeSet, HashSet},
    time::{Duration, SystemTime},
};

/// 由宿主独立核准。三个用途列表分别按声明顺序给出原字段永久身份。
pub struct PageApproval {
    pub root: Root,
    /// 由批准原件提供。缺省时要求已登录且获得本操作授权。
    pub access: Option<AccessMode>,
    pub module_id: String,
    pub model_id: String,
    pub read: Vec<String>,
    pub filter: Vec<String>,
    pub order: Vec<String>,
}

/// page 的用途按实际字段身份逐项批准，另按原外键角色确认两端，不以目标表名代替。
pub struct RelatedApproval {
    pub page: PageApproval,
    pub foreign_key_id: String,
    pub parent_model_id: String,
    pub parent_key_id: String,
}

/// 仅用于可信宿主离线复核，不能持此结果取数。
pub struct PageDecision {
    pub path_count: usize,
    /// 获准主行键的并集大小，不是关联后命中或分页总数。
    pub allowed_key_count: usize,
    pub condition_indexes: Vec<usize>,
}

pub struct ControlledPage<'a, A> {
    api: Api,
    page: Bound<'a>,
    root: Root,
    source: &'a LocalSource<A>,
}

enum Bound<'a> {
    Direct(DirectPage<'a>),
    Related(RelatedPage<'a>),
}
impl<'a> Bound<'a> {
    fn parts(&self) -> (&'a Operation, &'a Model, &'a Query) {
        match self {
            Self::Direct(p) => (p.operation, p.model, p.query),
            Self::Related(p) => (p.operation, p.relation.child, p.query),
        }
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Scope {
    pub(super) rows: BTreeSet<Uuid>,
    paths: BTreeSet<Uuid>,
    pairs: PairedRows,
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
    let access = page.operation.access.as_ref().map(|a| a.mode);
    collect(root, access, proof, snapshot, page.model, None, |g| {
        g.operation_id == page.operation.id
            && page
                .read
                .iter()
                .all(|(_, f)| allow(&g.read, page.model, f).is_ok())
            && page
                .order
                .iter()
                .all(|(_, f)| allow(&g.order, page.model, f).is_ok())
            && indexes
                .iter()
                .all(|&i| allow(&g.filter, page.model, page.filter[i].1).is_ok())
    })
}

fn related(
    page: &RelatedPage<'_>,
    root: Root,
    proof: &Verified,
    snapshot: Snapshot,
    indexes: &[usize],
) -> Result<(Scope, Grant)> {
    let r = page.relation;
    collect(root, None, proof, snapshot, r.child, Some(r.parent), |g| {
        g.operation_id == page.operation.id
            && allow(&g.join, r.child, r.foreign).is_ok()
            && allow(&g.join, r.parent, r.key).is_ok()
            && (!r.foreign.nullable || allow(&g.read, r.child, r.foreign).is_ok())
            && page
                .read
                .iter()
                .all(|(_, m, f)| allow(&g.read, m, f).is_ok())
            && page
                .order
                .iter()
                .all(|(_, m, f)| allow(&g.order, m, f).is_ok())
            && indexes.iter().all(|&i| {
                let (_, m, f) = page.filter[i];
                allow(&g.filter, m, f).is_ok()
            })
    })
}

fn collect(
    root: Root,
    access: Option<AccessMode>,
    proof: &Verified,
    snapshot: Snapshot,
    child: &Model,
    parent: Option<&Model>,
    complete: impl Fn(&Grant) -> bool,
) -> Result<(Scope, Grant)> {
    let now = SystemTime::now();
    let ctx = proof.context;
    if ctx.root != root
        || !ctx.valid(access)
        || snapshot.current.context != ctx
        || proof.expires_at.min(snapshot.current.expires_at) <= now
    {
        return Err(Error::Forbidden);
    }
    let mut scope = Scope {
        rows: BTreeSet::new(),
        paths: BTreeSet::new(),
        pairs: PairedRows::default(),
    };
    let mut template = None;
    let mut seen = HashSet::new();
    for p in snapshot.paths {
        if p.id.is_nil() || !seen.insert(p.id) {
            return Err(Error::Forbidden);
        }
        let g = p.grant;
        if p.context != ctx
            || (access.is_none() && !p.operation_allowed)
            || p.expires_at <= now
            || !complete(&g)
        {
            continue;
        }
        let keys = match g.keys(child) {
            Ok(keys) => keys,
            Err(Error::Forbidden) => continue,
            Err(e) => return Err(e),
        };
        if let Some(parent) = parent {
            let targets = match g.keys(parent) {
                Ok(keys) => keys,
                Err(Error::Forbidden) => continue,
                Err(e) => return Err(e),
            };
            scope.pairs.0.insert(
                p.id,
                (
                    keys.iter().copied().collect(),
                    targets.iter().copied().collect(),
                ),
            );
        }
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
        if !page.read.iter().map(|(_, f)| &f.id).eq(&approval.read)
            || !page.filter.iter().map(|(_, f)| &f.id).eq(&approval.filter)
            || !page.order.iter().map(|(_, f)| &f.id).eq(&approval.order)
        {
            return Err(Error::Plan);
        }
        Self::configured(plan, Bound::Direct(page), approval, source, database)
    }

    pub fn bind_related(
        plan: &'a mut ApiPlan,
        approval: RelatedApproval,
        source: &'a LocalSource<A>,
        database: Database,
    ) -> Result<Self> {
        plan.verify_build_id().map_err(|_| Error::Plan)?;
        let page = plan
            .authentication_related_page()
            .map_err(|_| Error::Plan)?;
        let r = page.relation;
        if r.foreign.id != approval.foreign_key_id
            || r.parent.id != approval.parent_model_id
            || r.key.id != approval.parent_key_id
            || !page
                .read
                .iter()
                .map(|(_, _, f)| &f.id)
                .eq(&approval.page.read)
            || !page
                .filter
                .iter()
                .map(|(_, _, f)| &f.id)
                .eq(&approval.page.filter)
            || !page
                .order
                .iter()
                .map(|(_, _, f)| &f.id)
                .eq(&approval.page.order)
        {
            return Err(Error::Plan);
        }
        Self::configured(plan, Bound::Related(page), approval.page, source, database)
    }

    fn configured(
        plan: &'a ApiPlan,
        page: Bound<'a>,
        approval: PageApproval,
        source: &'a LocalSource<A>,
        database: Database,
    ) -> Result<Self> {
        let (op, base, query) = page.parts();
        if matches!(page, Bound::Related(_)) && approval.access.is_some() {
            return Err(Error::Plan);
        }
        setup::validate_page(plan, op, approval.access)?;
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
            || op.id != root.operation.to_string()
            || base.module_id != approval.module_id
            || base.id != approval.model_id
            || !query.exists.is_empty()
        {
            return Err(Error::Plan);
        }
        let tables = storage(plan, base)?;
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
        let access = self.page.parts().0.access.as_ref().map(|a| a.mode);
        if proof.context.root != self.root
            || !proof.context.valid(access)
            || proof.expires_at <= SystemTime::now()
        {
            return Err(Error::Forbidden);
        }
        let current = a
            .current(self.root, proof.context.principal)
            .ok_or(Error::Forbidden)?;
        match &self.page {
            Bound::Direct(p) => decide(p, self.root, proof, current, indexes),
            Bound::Related(p) => related(p, self.root, proof, current, indexes),
        }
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
        let (_, base, query) = self.page.parts();
        for (i, filter) in query.filters.iter().enumerate() {
            if input.0.contains_key(&filter.input) {
                indexes.push(i)
            } else if filter.required {
                return Err(Error::Input);
            }
        }
        let (scope, grant) = self.resolve(a, &proof, &indexes)?;
        let (grant, paired) = match &self.page {
            Bound::Direct(_) => (grant.for_page(base, scope.rows.clone()), None),
            Bound::Related(p) if scope.pairs.0.len() > 1 => {
                (grant, Some((p.relation.foreign, &scope.pairs)))
            }
            Bound::Related(_) => (grant, None),
        };
        let sql = self.api.page_input(query, &grant, input, paired)?;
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
        let (op, _, query) = self.page.parts();
        if trace.build_id != self.api.plan.build_id
            || trace.operation_id != op.id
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
            let admission = self.api.authorize(op, trace).await?;
            let indexes = sql.statement.condition_indexes.clone().ok_or(Error::Plan)?;
            let recheck = |a: &A| -> Result<()> {
                if self.resolve(a, &proof, &indexes)?.0 != scope {
                    return Err(Error::Forbidden);
                }
                Ok(())
            };
            let page = self
                .api
                .fetch_page(query, sql, &admission, trace, async || {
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
    fn access_exceptions_still_require_a_complete_path() {
        let mut ctx = context();
        let (model, _) = fixture(ctx, None);
        let run = |ctx: super::super::Context, mode, complete| {
            let mut p = path(ctx, Uuid::new_v4(), &[]);
            p.operation_allowed = false;
            collect(
                ctx.root,
                mode,
                &verified(ctx),
                Snapshot {
                    current: verified(ctx),
                    paths: vec![p],
                },
                &model,
                None,
                |_| complete,
            )
        };
        let login = Some(AccessMode::Authenticated);
        let public = Some(AccessMode::Public);
        assert!(matches!(run(ctx, None, true), Err(Error::Forbidden)));
        assert!(run(ctx, login, true).is_ok());
        ctx.principal = Principal::Anonymous;
        assert!(matches!(run(ctx, login, true), Err(Error::Forbidden)));
        assert!(matches!(run(ctx, public, false), Err(Error::Forbidden)));
        assert!(run(ctx, public, true).is_ok());
    }

    #[test]
    fn recheck_compares_both_ranges_of_each_path() {
        let ctx = context();
        let (child, _) = fixture(ctx, None);
        let mut parent = child.clone();
        parent.name = "U".into();
        let run = |paths| {
            collect(
                ctx.root,
                None,
                &verified(ctx),
                Snapshot {
                    current: verified(ctx),
                    paths,
                },
                &child,
                Some(&parent),
                |g| g.join.contains("T.ref") && g.join.contains("U.id"),
            )
            .map(|(scope, _)| scope)
        };
        let pair = |id, target: Uuid| {
            let mut p = path(ctx, id, &[]);
            p.id = id;
            p.grant = serde_json::from_value(json!({
                "operationId":ctx.root.operation.to_string(),
                "rows":{"T":[id.to_string()],"U":[target.to_string()]},
                "join":["T.ref","U.id"]
            }))
            .unwrap();
            p
        };
        let [a, b, x, y] = std::array::from_fn(|_| Uuid::new_v4());
        let before = run(vec![pair(a, x), pair(b, y)]).unwrap();
        assert!(before == run(vec![pair(b, y), pair(a, x)]).unwrap());
        let swapped = run(vec![pair(a, y), pair(b, x)]).unwrap();
        assert_eq!(before.rows, swapped.rows);
        assert_eq!(before.paths, swapped.paths);
        assert!(before != swapped);
        let mut first = pair(a, x);
        first.grant.join.remove("T.ref");
        let mut second = pair(b, y);
        second.grant.join.remove("U.id");
        assert!(matches!(run(vec![first, second]), Err(Error::Forbidden)));
        let mut missing = path(ctx, a, &[]);
        missing.grant.join.extend(["T.ref".into(), "U.id".into()]);
        assert!(matches!(run(vec![missing]), Err(Error::Forbidden)));
        let mut empty = pair(a, x);
        empty.grant = serde_json::from_value(json!({
            "operationId":ctx.root.operation.to_string(),
            "rows":{"T":[a.to_string()],"U":[]},
            "join":["T.ref","U.id"]
        }))
        .unwrap();
        assert!(run(vec![empty]).unwrap().pairs.0[&a].1.is_empty());
    }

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
