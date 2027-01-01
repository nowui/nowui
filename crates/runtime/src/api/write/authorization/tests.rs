use super::*;
use serde_json::json;
use std::{
    cell::RefCell,
    time::{Duration, UNIX_EPOCH},
};

pub(super) fn verified(context: Context) -> Verified {
    Verified {
        context,
        expires_at: SystemTime::now() + Duration::from_secs(60),
    }
}

pub(super) struct Host(pub(super) RefCell<Option<Snapshot>>);
impl Authority for Host {
    type Request = Context;
    fn verify(&self, context: Context) -> Option<Verified> {
        Some(verified(context))
    }
    fn current(&self, _: Root, _: Principal) -> Option<Snapshot> {
        self.0.take()
    }
}

pub(super) fn context() -> Context {
    let id = Uuid::new_v4;
    Context {
        root: Root {
            scope: Scope {
                environment: id(),
                application: id(),
                domain: id(),
            },
            build_id: [b'a'; 64],
            operation: id(),
        },
        principal: Principal::Login {
            subject: id(),
            session_generation: id(),
            appointment: Some(id()),
        },
        revision: id(),
    }
}

pub(super) fn path(context: Context, key: Uuid, write: &[&str]) -> Path {
    Path {
        id: Uuid::new_v4(),
        context,
        operation_allowed: true,
        expires_at: verified(context).expires_at,
        grant: serde_json::from_value(json!({
            "operationId":context.root.operation.to_string(), "rows":{"T":[key.to_string()]},
            "filter":["T.id","T.version","T.flag"], "write":write
        }))
        .unwrap(),
    }
}

fn decide(
    ctx: Context,
    mode: Option<AccessMode>,
    paths: Vec<Path>,
    rows: serde_json::Value,
) -> Result<Decision> {
    let (table, op) = fixture(ctx, mode);
    let Action::Command(command) = &op.action else {
        unreachable!()
    };
    let bound = BoundUpdate {
        authority: Host(RefCell::new(Some(Snapshot {
            current: verified(ctx),
            paths,
        }))),
        root: ctx.root,
        op: &op,
        command,
        update: Update::new(&table, command).unwrap(),
        max_bytes: MAX_REQUEST_BYTES,
        build_id: "test",
    };
    bound.evaluate(ctx, &json!({"rows":rows}).to_string())
}

#[test]
fn each_row_keeps_one_whole_path() {
    let ctx = context();
    let x = Uuid::new_v4();
    let y = Uuid::new_v4();
    let a = || path(ctx, x, &["T.a"]);
    let b = || path(ctx, x, &["T.b"]);
    let both = json!([{"id":x.to_string(),"version":"1","a":0,"b":false}]);
    assert!(matches!(
        decide(ctx, None, vec![a(), b()], both.clone()),
        Err(Error::Forbidden)
    ));
    let rows = json!([{"id":x.to_string(),"version":"1","a":0},{"id":y.to_string(),"version":"1","b":false}]);
    let second = || path(ctx, y, &["T.b"]);
    let mut other = second();
    if let Principal::Login { appointment, .. } = &mut other.context.principal {
        *appointment = Some(Uuid::new_v4());
    }
    assert!(matches!(
        decide(ctx, None, vec![a(), other], rows.clone()),
        Err(Error::Forbidden)
    ));
    let (one, two, last) = (a(), a(), second());
    let expected = [one.id.min(two.id), last.id];
    let result = decide(ctx, None, vec![two, last, one], rows).unwrap();
    assert_eq!(result.paths, expected);
    assert_eq!(result.group_count, 2);
}

#[test]
fn exceptions_never_waive_data_checks() {
    let mut ctx = context();
    let x = Uuid::new_v4();
    let rows = json!([{"id":x.to_string(),"version":"1","a":0}]);
    let run = |ctx, mode, p| decide(ctx, mode, vec![p], rows.clone());
    let authenticated = Some(AccessMode::Authenticated);
    let public = Some(AccessMode::Public);
    let data = |ctx| Path {
        operation_allowed: false,
        ..path(ctx, x, &["T.a"])
    };
    assert!(run(ctx, None, data(ctx)).is_err());
    assert!(run(ctx, authenticated, data(ctx)).is_ok());
    ctx.principal = Principal::Anonymous;
    assert!(run(ctx, authenticated, data(ctx)).is_err());
    assert!(run(ctx, public, data(ctx)).is_ok());
    let mut p = data(ctx);
    p.grant.filter.remove("T.flag");
    assert!(run(ctx, public, p).is_err());
    let mut p = data(ctx);
    p.context.revision = Uuid::new_v4();
    assert!(run(ctx, public, p).is_err());
    let mut p = data(ctx);
    p.expires_at = UNIX_EPOCH;
    assert!(run(ctx, public, p).is_err());
    assert!(run(ctx, public, path(ctx, Uuid::new_v4(), &["T.a"])).is_err());
}

pub(super) fn fixture(ctx: Context, mode: Option<AccessMode>) -> (nowui_ir::Model, Operation) {
    let span = json!({"file":"a.ts","start":1,"end":2});
    let field = |name: &str, kind: &str| json!({"id":name,"column":name,"name":name,"kind":kind,"span":span,"nullable":false});
    let table=serde_json::from_value(json!({"moduleId":"m","id":"t","name":"T","table":"t","span":span,
        "fields":[field("id","primaryKey"),field("version","version"),field("flag","boolean"),field("a","integer"),field("b","boolean")]
    })).unwrap();
    let assignment = |name: &str| json!({"input":name,"field":name,"inputSpan":span,"span":span});
    let mut op:Operation=serde_json::from_value(json!({
        "moduleId":"m","id":ctx.root.operation.to_string(),"name":"apply","span":span,"execute":span,
        "action":{"kind":"command","model":"T","items":"rows","minItems":1,"maxItems":100,"span":span,
            "key":assignment("id"),"version":assignment("version"),"recovery":null,
            "precondition":{"field":{"model":"T","field":"flag","span":span},"comparison":"equal","value":false,"span":span},
            "set":[assignment("a"),assignment("b")]}
    })).unwrap();
    op.access = mode.map(|mode| nowui_ir::AccessException {
        mode,
        span: op.span.clone(),
    });
    (table, op)
}
