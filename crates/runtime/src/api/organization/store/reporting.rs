use super::*;
use crate::api::organization::{check_row, reporting_order};

/// 在同一条授权路径内核准替换前后的集合，空集合也须显式给出。
#[derive(Clone, PartialEq, Eq)]
pub struct ReportingApproval {
    pub previous: Vec<Uuid>,
    pub change: ReportingChange,
}

pub(super) fn bytes(changes: &[ReportingChange]) -> Result<usize> {
    if changes.is_empty() {
        return Err(Error::Input);
    }
    if changes.len() > MAX_ITEMS {
        return Err(Error::Limit);
    }
    let mut sources = HashSet::new();
    let mut edges = 0;
    for c in changes {
        check_row(
            c.appointment,
            c.expected_version,
            &c.managers,
            &mut edges,
            Error::Input,
        )?;
        if !sources.insert(c.appointment) {
            return Err(Error::Input);
        }
    }
    Ok(size_of_val(changes) + edges * size_of::<Uuid>())
}

// 只规范集合内部，绝不排序原项或授权路径。
pub(super) fn prepare(approved: &mut [ReportingApproval]) -> Result<()> {
    if approved.len() > MAX_ITEMS {
        return Err(Error::Forbidden);
    }
    let mut before = 0;
    let mut after = 0;
    for a in approved {
        let c = &mut a.change;
        for (managers, total) in [
            (&mut a.previous, &mut before),
            (&mut c.managers, &mut after),
        ] {
            check_row(
                c.appointment,
                c.expected_version,
                managers,
                total,
                Error::Forbidden,
            )?;
            managers.sort_unstable();
        }
    }
    Ok(())
}

pub(super) fn check_approval(
    items: &[(Appointment, Uuid)],
    approved: &[ReportingApproval],
    changes: &[ReportingChange],
) -> Result<()> {
    if approved.len() != changes.len() || items.len() != changes.len() {
        return Err(Error::Forbidden);
    }
    for (((item, _), a), c) in items.iter().zip(approved).zip(changes) {
        let expected = &a.change;
        if item.id != c.appointment
            || expected.appointment != c.appointment
            || expected.expected_version != c.expected_version
            || expected.managers.len() != c.managers.len()
            || c.managers
                .iter()
                .any(|id| expected.managers.binary_search(id).is_err())
        {
            return Err(Error::Forbidden);
        }
    }
    Ok(())
}

fn seeds(changes: &[ReportingChange]) -> Result<Vec<Uuid>> {
    let mut keys = std::collections::BTreeSet::new();
    for c in changes {
        keys.insert(c.appointment);
        keys.extend(c.managers.iter().copied());
    }
    if keys.len() > MAX_KEYS {
        return Err(Error::Limit);
    }
    Ok(keys.into_iter().collect())
}

#[derive(PartialEq, Eq)]
struct Snapshot {
    identities: Vec<Appointment>,
    rows: Vec<Reporting>,
}

impl Snapshot {
    async fn load(tx: &Transaction<'_>, keys: &[Uuid], discover: bool) -> Result<Self> {
        let limit = (MAX_KEYS + 1) as i64;
        // 每对要么是一条边，要么是一个无上级的点。命中此截断值必然至少一项越限。
        let pairs = (2 * MAX_KEYS + 1) as i64;
        let result = tx
            .query(
                include_str!("../graph.sql"),
                &[&keys, &discover, &limit, &pairs],
            )
            .await?;
        if result.len() > MAX_KEYS {
            return Err(Error::Limit);
        }
        let mut identities = Vec::with_capacity(result.len());
        let mut rows = Vec::with_capacity(result.len());
        let mut edges = 0;
        for r in result {
            let id = r.try_get(0)?;
            identities.push(Appointment {
                id,
                person: r.try_get::<_, Option<Uuid>>(1)?.ok_or(Error::Conflict)?,
                unit: r.try_get(2)?,
                post: r.try_get(3)?,
            });
            let managers: Vec<Uuid> = r.try_get(5)?;
            edges += managers.len();
            if edges > MAX_KEYS {
                return Err(Error::Limit);
            }
            rows.push(Reporting {
                appointment: id,
                version: r.try_get(4)?,
                managers,
            });
        }
        Ok(Self { identities, rows })
    }

    fn check_sources(&self, approval: &Approval) -> Result<()> {
        let Action::ChangeReporting(approved) = &approval.action else {
            return Err(Error::Forbidden);
        };
        for ((item, _), a) in approval.items.iter().zip(approved) {
            let i = self
                .identities
                .binary_search_by_key(&item.id, |r| r.id)
                .map_err(|_| Error::Conflict)?;
            if self.identities[i] != *item {
                return Err(Error::Forbidden);
            }
            let row = &self.rows[i];
            if row.version != a.change.expected_version {
                return Err(Error::Conflict);
            }
            if row.managers != a.previous {
                return Err(Error::Forbidden);
            }
        }
        Ok(())
    }

    fn recheck(&self, fresh: &Self, changes: &[ReportingChange]) -> Result<Vec<(Uuid, i64)>> {
        if fresh != self {
            return Err(Error::Conflict);
        }
        let order = reporting_order(&fresh.rows, changes)?;
        if order.len() != self.rows.len() {
            return Err(Error::Protection);
        }
        Ok(order)
    }
}

impl<A: Authority> Store<A> {
    /// 单次、整批替换。只在共同保护下重读后的完整图上判环，不补锁、不重试。
    pub async fn change_reporting(
        &self,
        proof: &A::Proof,
        changes: &[ReportingChange],
    ) -> Result<AppointmentOutcome> {
        let request = Request::ChangeReporting(changes);
        let trace = Uuid::new_v4();
        let (_, original) = self
            .run(proof, request, async |tx, approval| {
                let Principal::Login { appointment, .. } = approval.current.context.principal
                else {
                    return Err(Error::Forbidden);
                };
                let initial = Snapshot::load(tx, &seeds(changes)?, true).await?;
                initial.check_sources(approval)?;
                let keys: Vec<_> = initial.identities.iter().map(|a| a.id).collect();
                let locked = tx
                    .query_one(
                        "SELECT __nowui_lock_appointments($1,$2,$3,$4)",
                        &[
                            &self.installation.graph,
                            &self.installation.epoch,
                            &keys,
                            &appointment,
                        ],
                    )
                    .await?;
                self.authorize(proof, request, Some(approval))?;
                if !locked.try_get::<_, bool>(0)? {
                    return Err(Error::Conflict);
                }
                // READ COMMITTED：取得全部锁后必须另发新语句，沿原锁域重读每份任职及其完整出边。
                let fresh = Snapshot::load(tx, &keys, false).await?;
                let order = initial.recheck(&fresh, changes)?;
                self.authorize(proof, request, Some(approval))?;
                apply(tx, approval, changes, &order, trace).await
            })
            .await?;
        let delivery = self.authorize(proof, request, Some(&original));
        Ok(AppointmentOutcome::confirmed(trace, delivery.map(|_| ())))
    }
}

async fn apply(
    tx: &Transaction<'_>,
    approval: &Approval,
    changes: &[ReportingChange],
    order: &[(Uuid, i64)],
    trace: Uuid,
) -> Result<()> {
    let context = approval.current.context;
    let Principal::Login {
        subject,
        appointment,
        ..
    } = context.principal
    else {
        return Err(Error::Forbidden);
    };
    let root = context.root;
    let scope = root.scope;
    let build = std::str::from_utf8(&root.build_id).map_err(|_| Error::Protection)?;
    let (nodes, versions): (Vec<_>, Vec<_>) = order.iter().copied().unzip();
    let (sources, paths): (Vec<_>, Vec<_>) = approval.items.iter().map(|(a, p)| (a.id, *p)).unzip();
    let (positions, managers): (Vec<_>, Vec<_>) = changes
        .iter()
        .enumerate()
        .flat_map(|(i, c)| c.managers.iter().map(move |id| (i as i16, *id)))
        .unzip();
    let sql = "SELECT __nowui_change_reporting($1,$2,$3,$4,$5,$6,$7,$8,$9,
        $10,$11,$12,$13,$14,$15,$16,$17)";
    let row = tx
        .query_one(
            sql,
            &[
                &approval.installation.graph,
                &approval.installation.epoch,
                &nodes,
                &versions,
                &sources,
                &positions,
                &managers,
                &paths,
                &trace,
                &subject,
                &appointment,
                &context.revision,
                &scope.environment,
                &scope.application,
                &scope.domain,
                &root.operation,
                &build,
            ],
        )
        .await?;
    if row.try_get::<_, i64>(0)? != changes.len() as i64 {
        return Err(Error::Protection);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::{approval, item};
    use super::*;

    fn change(id: u128, managers: &[u128]) -> ReportingChange {
        ReportingChange {
            appointment: Uuid::from_u128(id),
            expected_version: 1,
            managers: managers.iter().copied().map(Uuid::from_u128).collect(),
        }
    }

    #[test]
    fn binds_source_order_version_and_both_sets_to_each_path() {
        let mut a = approval();
        let mut grants = [
            ReportingApproval {
                previous: vec![],
                change: change(11, &[14, 13]),
            },
            ReportingApproval {
                previous: vec![item(11).id],
                change: change(12, &[]),
            },
        ];
        prepare(&mut grants).unwrap();
        a.action = Action::ChangeReporting(grants.to_vec());
        let changes = [change(11, &[13, 14]), change(12, &[])];
        let request = Request::ChangeReporting(&changes);
        request.bytes().unwrap();
        a.check(&a.installation, request, None).unwrap();
        for other in [
            [change(12, &[]), change(11, &[13, 14])],
            [change(11, &[13, 15]), change(12, &[])],
            [
                change(11, &[13, 14]),
                ReportingChange {
                    expected_version: 2,
                    ..change(12, &[])
                },
            ],
        ] {
            assert_eq!(
                a.check(&a.installation, Request::ChangeReporting(&other), None),
                Err(Error::Forbidden)
            );
        }
        let mut next = approval();
        next.action = Action::ChangeReporting(grants.to_vec());
        next.items[1].1 = item(20).id;
        assert_eq!(
            next.check(&a.installation, request, Some(&a)),
            Err(Error::Forbidden)
        );
        next.items.clone_from(&a.items);
        grants[1].previous.clear();
        next.action = Action::ChangeReporting(grants.to_vec());
        assert_eq!(
            next.check(&a.installation, request, Some(&a)),
            Err(Error::Forbidden)
        );
        assert_eq!(bytes(&[change(11, &[13, 13])]), Err(Error::Input));
        let too_many = change(1, &(2..=(MAX_KEYS + 1) as u128).collect::<Vec<_>>());
        assert_eq!(seeds(&[too_many]), Err(Error::Limit));
    }

    #[test]
    fn checks_actual_sources_and_all_locked_dependencies_including_unchanged_roots() {
        let snapshot = || Snapshot {
            identities: (11..=14).map(item).collect(),
            rows: [
                change(11, &[12]),
                change(12, &[]),
                change(13, &[14]),
                change(14, &[]),
            ]
            .map(|c| Reporting {
                appointment: c.appointment,
                version: 1,
                managers: c.managers,
            })
            .into(),
        };
        let changes = [change(12, &[13]), change(11, &[12])];
        assert_eq!(
            seeds(&changes).unwrap(),
            vec![item(11).id, item(12).id, item(13).id]
        );
        let mut a = approval();
        a.items.reverse();
        a.action = Action::ChangeReporting(vec![
            ReportingApproval {
                previous: vec![],
                change: changes[0].clone(),
            },
            ReportingApproval {
                previous: vec![item(12).id],
                change: changes[1].clone(),
            },
        ]);
        let original = snapshot();
        original.check_sources(&a).unwrap();
        let mut fresh = snapshot();
        let order = original.recheck(&fresh, &changes).unwrap();
        assert_eq!(
            order,
            (11..=14).rev().map(|i| (item(i).id, 1)).collect::<Vec<_>>()
        );
        fresh.rows[3].managers.push(item(15).id);
        assert_eq!(original.recheck(&fresh, &changes), Err(Error::Conflict));
        fresh = snapshot();
        fresh.rows[2].version += 1;
        assert_eq!(original.recheck(&fresh, &changes), Err(Error::Conflict));
        fresh.rows[0].version += 1;
        assert_eq!(fresh.check_sources(&a), Err(Error::Conflict));
        fresh = snapshot();
        fresh.rows[0].managers.clear();
        assert_eq!(fresh.check_sources(&a), Err(Error::Forbidden));
        fresh = snapshot();
        fresh.identities[1].post = item(70).id;
        assert_eq!(fresh.check_sources(&a), Err(Error::Forbidden));
    }
}
