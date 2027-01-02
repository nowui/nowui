use super::*;

fn id(number: u128) -> Uuid {
    Uuid::from_u128(number)
}
fn round(seats: usize, approvals: usize, people: usize) -> Round {
    Round {
        definition: id(50),
        definition_version: 3,
        instance: id(51),
        branch: id(52),
        node: id(53),
        entry: id(54),
        record: id(55),
        submission_version: 5,
        quorum: Quorum {
            seats,
            approvals,
            people,
        },
    }
}
fn seat(n: u128, person: Option<u128>) -> Seat {
    Seat {
        assignment: Assignment {
            seat: id(n),
            task: id(10 + n),
            revision: id(20 + n),
            account: id(100 + person.unwrap_or(n)),
            appointment: person.map(|_| id(30 + n)),
            person: person.map(id),
        },
        accepted: None,
    }
}
fn ballot(round: Round, seat: &Seat, choice: Choice) -> Vote {
    let assignment = seat.assignment;
    Vote {
        decision: Decision {
            id: id(200 + assignment.seat.as_u128()),
            round,
            assignment,
            choice,
        },
        qualification: Qualification {
            round,
            assignment,
            choice,
            revision: id(70),
            path: id(71),
        },
    }
}
fn apply(round: Round, seats: &[Seat], history: &[Vote], v: Vote) -> Result<Assessment> {
    Snapshot {
        round,
        seats,
        history,
        accepting: true,
    }
    .decide(v.decision, v.qualification)
}

#[test]
fn account_only_and_person_quorums_use_the_actual_signers() {
    let a = seat(1, None);
    let r = round(1, 1, 0);
    let vote = ballot(r, &a, Choice::Approve);
    let result = apply(r, &[a], &[], vote).unwrap();
    assert_eq!(result.status, Status::Approved);
    assert!(result.first_by_person.is_empty());

    for (minimum, expected) in [(0, Status::Approved), (2, Status::Pending)] {
        let r = round(3, 2, minimum);
        let mut seats = [seat(1, Some(8)), seat(2, Some(8)), seat(3, Some(9))];
        let first = ballot(r, &seats[1], Choice::Approve);
        let second = ballot(r, &seats[0], Choice::Approve);
        let third = ballot(r, &seats[2], Choice::Approve);
        let a = apply(r, &seats, &[], first).unwrap();
        assert_eq!(a.status, Status::Pending);
        seats[1].accepted = Some(first.decision.id);
        let b = apply(r, &seats, &[a.vote], second).unwrap();
        assert_eq!(b.status, expected);
        assert_eq!(b.approvals, [first.decision.id, second.decision.id]);
        seats[0].accepted = Some(second.decision.id);
        let last = apply(r, &seats, &[a.vote, b.vote], third);
        if minimum == 0 {
            assert!(matches!(last, Err(Error::Conflict)));
        } else {
            let c = last.unwrap();
            assert_eq!(c.status, Status::Approved);
            assert_eq!(c.first_by_person, [first.decision.id, third.decision.id]);
        }
    }
}

#[test]
fn no_replay_or_inferred_historical_qualification() {
    let r = round(2, 2, 0);
    let mut seats = [seat(1, None), seat(2, None)];
    let first = ballot(r, &seats[0], Choice::Approve);
    let mut second = ballot(r, &seats[1], Choice::Approve);
    seats[0].accepted = Some(first.decision.id);
    assert!(matches!(
        apply(r, &seats, &[], second),
        Err(Error::Protection)
    ));
    let mut broken = first;
    broken.qualification.path = Uuid::nil();
    assert!(matches!(
        apply(r, &seats, &[broken], second),
        Err(Error::Protection)
    ));
    broken = first;
    broken.qualification.choice = Choice::Reject;
    assert!(matches!(
        apply(r, &seats, &[broken], second),
        Err(Error::Protection)
    ));
    let mut repeated = first;
    repeated.decision.id = id(500);
    assert!(matches!(
        apply(r, &seats, &[first], repeated),
        Err(Error::Conflict)
    ));
    repeated = second;
    repeated.decision.id = first.decision.id;
    assert!(matches!(
        apply(r, &seats, &[first], repeated),
        Err(Error::Conflict)
    ));
    second.qualification.revision = id(80);
    second.qualification.path = id(81);
    assert_eq!(
        apply(r, &seats, &[first], second).unwrap().status,
        Status::Approved
    );
    second.qualification.assignment.account = first.qualification.assignment.account;
    assert!(matches!(
        apply(r, &seats, &[first], second),
        Err(Error::Forbidden)
    ));
}

#[test]
fn changing_submission_entry_branch_or_holder_does_not_retarget_a_vote() {
    let r = round(1, 1, 1);
    let mut seats = [seat(1, Some(9))];
    let vote = ballot(r, &seats[0], Choice::Approve);
    for other in [
        Round {
            definition_version: 4,
            ..r
        },
        Round {
            submission_version: 6,
            ..r
        },
        Round {
            instance: id(97),
            ..r
        },
        Round { entry: id(98), ..r },
        Round {
            branch: id(99),
            ..r
        },
        Round {
            record: id(100),
            ..r
        },
        Round { node: id(101), ..r },
    ] {
        assert!(matches!(
            apply(other, &seats, &[], vote),
            Err(Error::Conflict)
        ));
    }
    let closed = Snapshot {
        round: r,
        accepting: false,
        seats: &seats,
        history: &[],
    };
    assert!(matches!(
        closed.decide(vote.decision, vote.qualification),
        Err(Error::Conflict)
    ));
    seats[0].assignment.revision = id(80);
    assert!(matches!(apply(r, &seats, &[], vote), Err(Error::Conflict)));
    let missing = seat(2, None);
    let current = ballot(r, &missing, Choice::Approve);
    assert!(matches!(
        apply(r, &[missing], &[], current),
        Err(Error::Protection)
    ));
}

#[test]
fn rejection_depends_on_the_threshold_and_the_remaining_seats() {
    for (threshold, want) in [(1, Status::Pending), (2, Status::Rejected)] {
        let r = round(2, threshold, 0);
        let seats = [seat(1, None), seat(2, None)];
        let vote = ballot(r, &seats[0], Choice::Reject);
        assert_eq!(apply(r, &seats, &[], vote).unwrap().status, want);
    }
}

#[test]
fn account_and_appointment_seats_may_have_the_same_holder() {
    let r = round(2, 2, 0);
    let mut seats = [seat(1, None), seat(2, Some(1))];
    let a = ballot(r, &seats[0], Choice::Approve);
    let b = ballot(r, &seats[1], Choice::Approve);
    seats[0].accepted = Some(a.decision.id);
    assert_eq!(apply(r, &seats, &[a], b).unwrap().status, Status::Approved);
    seats[0].assignment.person = Some(id(4));
    assert!(matches!(apply(r, &seats, &[a], b), Err(Error::Protection)));
}
