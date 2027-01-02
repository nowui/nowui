use super::*;
use crate::api::{
    workflow::{Quorum, Round, Seat},
    write::{
        Update,
        authorization::tests::{context, fixture, verified},
    },
};
use nowui_ir::{Action, Recovery};

fn round() -> Round {
    let id = Uuid::new_v4;
    Round {
        definition: id(),
        definition_version: 1,
        instance: id(),
        branch: id(),
        node: id(),
        entry: id(),
        record: id(),
        submission_version: 9_007_199_254_740_993,
        quorum: Quorum {
            seats: 1,
            approvals: 1,
            people: 0,
        },
    }
}

fn assigned(ctx: Context, r: Round) -> Vote {
    let id = Uuid::new_v4;
    let Principal::Login { subject, .. } = ctx.principal else {
        unreachable!()
    };
    let assignment = Assignment {
        seat: id(),
        task: id(),
        revision: id(),
        account: subject,
        appointment: None,
        person: None,
    };
    Vote {
        decision: Decision {
            id: id(),
            round: r,
            assignment,
            choice: Choice::Approve,
        },
        qualification: Qualification {
            round: r,
            assignment,
            choice: Choice::Approve,
            revision: id(),
            path: id(),
        },
    }
}

#[test]
fn only_the_reviewed_single_change_and_original_decision_can_be_delivered() {
    let mut ctx = context();
    if let Principal::Login { appointment, .. } = &mut ctx.principal {
        *appointment = None
    }
    let (model, mut op) = fixture(ctx, None);
    let Action::Command(cmd) = &mut op.action else {
        unreachable!()
    };
    cmd.precondition = None;
    cmd.recovery = Some(Recovery::Receipt);
    let Action::Command(cmd) = &op.action else {
        unreachable!()
    };
    let bound = BoundUpdate {
        authority: (),
        root: ctx.root,
        op: &op,
        command: cmd,
        update: Update::new(&model, cmd).unwrap(),
        max_bytes: 4096,
        build_id: "test",
    };
    let r = round();
    let vote = assigned(ctx, r);
    let seats = [Seat {
        assignment: vote.decision.assignment,
        accepted: None,
    }];
    let raw =
        |id: Uuid, a| json!({"id":id.to_string(),"version":r.submission_version.to_string(),"a":a});
    let one = raw(r.record, 1);
    let build = |rows: Value| {
        Review::from_bound(
            &bound,
            &json!({"rows":rows}).to_string(),
            Snapshot {
                round: r,
                accepting: true,
                seats: &seats,
                history: &[],
            },
        )
    };
    assert!(matches!(
        build(json!([one, raw(Uuid::new_v4(), 1)])),
        Err(Error::Input)
    ));
    let review = build(json!([one])).unwrap();
    let other = build(json!([raw(r.record, 2)])).unwrap();
    let original = nowui_ir::digest(&review.expected).unwrap();
    review.verify(&original).unwrap();
    assert_eq!(other.verify(&original), Err(Error::Protection));
    assert_eq!(review.verify(""), Err(Error::Protection));
    let token = Ballot {
        review: &review,
        vote,
        qualify: |v: &Vote, _, _| Some(v.qualification),
    };
    let mut revoked = vote;
    revoked.qualification.path = Uuid::new_v4();
    token.check(&vote, ctx).unwrap();
    assert_eq!(token.check(&revoked, ctx), Err(Error::Forbidden));
    let mut targets = [Target {
        index: 0,
        key: r.record,
        version: r.submission_version,
        path: Uuid::new_v4(),
        mask: vec![0],
    }];
    let mut binding = review.expected["proposal"]["update"].clone();
    assert_eq!(
        token.attach(&mut other.expected["proposal"]["update"].clone(), &targets),
        Err(Error::Conflict)
    );
    targets[0].index = 1;
    assert_eq!(token.attach(&mut binding, &targets), Err(Error::Conflict));
    targets[0].index = 0;
    token.attach(&mut binding, &targets).unwrap();
    let mut read = Inspection {
        review: &review,
        decision: vote.decision,
        allows: |ok: &bool, _, _| *ok,
    };
    let proof = verified(ctx);
    assert!(matches!(read.check(&false, &proof), Err(Error::Forbidden)));
    let scope = read.check(&true, &proof).unwrap();
    let mut row =
        json!({"scope":scope,"state":"committed","decision":binding["decision"],"position":0});
    read.match_original(&row, &scope).unwrap();
    row["position"] = json!(1);
    assert_eq!(read.match_original(&row, &scope), Err(Error::Protection));
    row["position"] = Value::Null;
    assert_eq!(read.match_original(&row, &scope), Err(Error::Protection));
    row["state"] = json!("terminated");
    read.match_original(&row, &scope).unwrap();
    read.decision.id = Uuid::new_v4();
    assert_eq!(read.match_original(&row, &scope), Err(Error::Forbidden));
}
