//! 本次有效任职的直接汇报关系。每段任职有独立的永久身份，重聘不得复用。
#[cfg(feature = "security-openssl")]
mod catalog;
#[cfg(feature = "security-openssl")]
mod store;
#[cfg(feature = "security-openssl")]
pub use super::commit::CommitPermit;
#[cfg(feature = "security-openssl")]
pub use store::{
    Action, Appointment, AppointmentOutcome, Approval, Authority, Ending, Installation,
    ReportingApproval, State, Store,
};

use super::{Error, Result, access::MAX_KEYS, input::MAX_ITEMS};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

/// 同一关系图、同一时刻的原件。版本覆盖整个直接上级集合，包括空集合。
#[derive(PartialEq, Eq)]
pub struct Reporting {
    pub appointment: Uuid,
    pub version: i64,
    pub managers: Vec<Uuid>,
}

/// 按原版本整组替换一份任职的直接上级。空集合明确解除全部直接汇报关系。
#[derive(Clone, PartialEq, Eq)]
pub struct ReportingChange {
    pub appointment: Uuid,
    pub expected_version: i64,
    pub managers: Vec<Uuid>,
}

fn check_row(
    appointment: Uuid,
    version: i64,
    managers: &[Uuid],
    edges: &mut usize,
    invalid: Error,
) -> Result<()> {
    if managers.len() > MAX_KEYS - *edges {
        return Err(Error::Limit);
    }
    *edges += managers.len();
    let mut seen = HashSet::new();
    if appointment.is_nil()
        || version < 1
        || managers
            .iter()
            .any(|id| id.is_nil() || *id == appointment || !seen.insert(id))
    {
        return Err(invalid);
    }
    Ok(())
}

/// 校验整批生效后的层级，返回新旧关系涉及的任职及其原版本，按任职键排序。
/// 调用方须提供完整的上级链，顶层也须有显式空集合。每批至多 100 份变更，
/// 快照至多 4096 份任职，变更前后各至多 4096 条关系。
///
/// 纯计算不证明授权、持锁或提交。根事务须在共同保护下用新语句重读、重算，
/// 确认保护覆盖全部依据并复核当前资格。缺行不能推断为没有上级。
pub fn check_reporting(
    current: &[Reporting],
    changes: &[ReportingChange],
) -> Result<BTreeMap<Uuid, i64>> {
    Ok(reporting_order(current, changes)?.into_iter().collect())
}

// DFS 完成顺序保证每条最终边的上级先于下级。库内可按同一顺序复核实际落行。
fn reporting_order(current: &[Reporting], changes: &[ReportingChange]) -> Result<Vec<(Uuid, i64)>> {
    if changes.is_empty() {
        return Err(Error::Input);
    }
    if changes.len() > MAX_ITEMS || current.len() > MAX_KEYS {
        return Err(Error::Limit);
    }
    let mut graph = HashMap::with_capacity(current.len());
    let mut retained = 0;
    for row in current {
        check_row(
            row.appointment,
            row.version,
            &row.managers,
            &mut retained,
            Error::Protection,
        )?;
        let entry = (row.version, row.managers.as_slice());
        if graph.insert(row.appointment, entry).is_some() {
            return Err(Error::Protection);
        }
    }

    enum Step {
        Visit(Uuid),
        Finish(Uuid, i64),
    }
    let mut stack = Vec::new();
    let mut changed = HashSet::new();
    let mut added = 0;
    for change in changes {
        let id = change.appointment;
        check_row(
            id,
            change.expected_version,
            &change.managers,
            &mut added,
            Error::Input,
        )?;
        if !changed.insert(id) {
            return Err(Error::Input);
        }
        if change.managers.iter().any(|key| !graph.contains_key(key)) {
            return Err(Error::Conflict);
        }
        let (version, managers) = graph.get_mut(&id).ok_or(Error::Conflict)?;
        if *version != change.expected_version {
            return Err(Error::Conflict);
        }
        // 旧上级也要纳入保护。先覆盖全部变更，再沿最终关系遍历，避免误判中间态。
        stack.extend(managers.iter().copied().map(Step::Visit));
        stack.push(Step::Visit(id));
        retained -= managers.len();
        *managers = &change.managers;
    }
    if retained + added > MAX_KEYS {
        return Err(Error::Limit);
    }

    // 只有回到当前路径才成环。多条路径共享的上级完成一次即可。
    let mut visiting = HashSet::new();
    let mut done = HashSet::new();
    let mut versions = Vec::new();
    while let Some(step) = stack.pop() {
        match step {
            Step::Visit(id) => {
                if done.contains(&id) {
                    continue;
                }
                if !visiting.insert(id) {
                    return Err(Error::Conflict);
                }
                let &(version, managers) = graph.get(&id).ok_or(Error::Protection)?;
                stack.push(Step::Finish(id, version));
                stack.extend(managers.iter().copied().map(Step::Visit));
            }
            Step::Finish(id, version) => {
                visiting.remove(&id);
                done.insert(id);
                versions.push((id, version));
            }
        }
    }
    Ok(versions)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: u128, managers: &[u128]) -> Reporting {
        Reporting {
            appointment: Uuid::from_u128(id),
            version: 1,
            managers: managers.iter().copied().map(Uuid::from_u128).collect(),
        }
    }

    fn change(id: u128, managers: &[u128]) -> ReportingChange {
        let r = row(id, managers);
        ReportingChange {
            appointment: r.appointment,
            expected_version: r.version,
            managers: r.managers,
        }
    }

    #[test]
    fn checks_the_final_graph_in_either_input_order() {
        let current = [row(1, &[2]), row(2, &[])];
        let mut reverse = [change(2, &[1]), change(1, &[])];
        let expected = check_reporting(&current, &reverse).unwrap();
        reverse.reverse();
        assert_eq!(check_reporting(&current, &reverse), Ok(expected));
        let cycle = [change(1, &[2]), change(2, &[1])];
        let empty = [row(1, &[]), row(2, &[])];
        assert_eq!(check_reporting(&empty, &cycle), Err(Error::Conflict));
    }

    #[test]
    fn disjoint_endpoints_share_dependencies_and_rechecking_catches_either_order() {
        let mut current = [row(1, &[2]), row(2, &[]), row(3, &[4]), row(4, &[])];
        let first = [change(2, &[3])];
        let second = [change(4, &[1])];
        let a = check_reporting(&current, &first).unwrap();
        let b = check_reporting(&current, &second).unwrap();
        assert!(a.contains_key(&second[0].appointment));
        assert!(b.contains_key(&first[0].appointment));

        current[1] = Reporting {
            version: 2,
            ..row(2, &[3])
        };
        assert_eq!(check_reporting(&current, &second), Err(Error::Conflict));
        current[1] = row(2, &[]);
        current[3] = Reporting {
            version: 2,
            ..row(4, &[1])
        };
        assert_eq!(check_reporting(&current, &first), Err(Error::Conflict));
    }

    #[test]
    fn covers_old_and_new_chains_including_shared_and_empty_roots() {
        let mut current = [
            row(1, &[2]),
            row(2, &[3]),
            row(3, &[]),
            row(4, &[6]),
            row(5, &[6]),
            row(6, &[]),
            row(7, &[]),
        ];
        current[5].version = 8;
        let edit = [change(1, &[5, 4])];
        let expected = current[..6]
            .iter()
            .map(|r| (r.appointment, r.version))
            .collect();
        assert_eq!(check_reporting(&current, &edit), Ok(expected));
        assert_eq!(
            check_reporting(&current[..5], &edit),
            Err(Error::Protection)
        );
        current[2] = row(8, &[]);
        assert_eq!(check_reporting(&current, &edit), Err(Error::Protection));
    }

    #[test]
    fn never_substitutes_another_appointment_or_version() {
        let current = [row(1, &[]), row(3, &[])];
        for edit in [
            change(2, &[]),
            change(1, &[2]),
            ReportingChange {
                expected_version: 2,
                ..change(1, &[3])
            },
        ] {
            assert_eq!(check_reporting(&current, &[edit]), Err(Error::Conflict));
        }
        assert_eq!(
            check_reporting(&current, &[change(1, &[3, 3])]),
            Err(Error::Input)
        );
        assert_eq!(
            check_reporting(&current, &[change(1, &[]), change(1, &[3])]),
            Err(Error::Input)
        );
        assert_eq!(
            check_reporting(&[row(1, &[]), row(1, &[])], &[change(1, &[])]),
            Err(Error::Protection)
        );
    }

    #[test]
    fn bounds_the_batch_and_walks_a_deep_chain_without_recursion() {
        let last = MAX_KEYS as u128;
        let mut current: Vec<_> = (1..last).map(|i| row(i, &[i + 1])).collect();
        current.push(row(last, &[]));
        let mut changes: Vec<_> = (1..=MAX_ITEMS as u128)
            .map(|i| change(i, &[i + 1]))
            .collect();
        assert_eq!(check_reporting(&current, &changes).unwrap().len(), MAX_KEYS);
        changes.push(change(last, &[]));
        assert_eq!(check_reporting(&current, &changes), Err(Error::Limit));
        assert_eq!(
            check_reporting(&current, &[change(1, &[2, 3, 4])]),
            Err(Error::Limit)
        );
        current.push(row(last + 1, &[]));
        assert_eq!(
            check_reporting(&current, &[change(1, &[])]),
            Err(Error::Limit)
        );
    }
}
