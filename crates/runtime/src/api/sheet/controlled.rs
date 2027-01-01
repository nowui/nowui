use super::*;
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ReadState {
    Reading,
    BatchComplete,
    Stopped,
}

/// 受信宿主独立保管的已核读取范围。batch 借用不可变的解码原件，
/// 须来自已验证的文件版本和映射，不能从待审请求反推批准。
/// revision 同时约束当前接收人、预览用途和读取资格，停止后不可复用。
#[derive(Clone, Copy)]
pub struct PreviewApproval<'a> {
    pub build_id: &'a str,
    pub application: &'a str,
    pub operation: &'a str,
    pub revision: Uuid,
    pub state: ReadState,
    pub batch: &'a Batch<'a>,
}

fn same_cells(a: &[Cell<'_>], b: &[Cell<'_>]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            x.column == y.column
                && match (x.value, y.value) {
                    (Value::Inline(x), Value::Inline(y))
                    | (Value::Shared(x), Value::Shared(y))
                    | (Value::Number(x), Value::Number(y)) => x == y,
                    (Value::Boolean(x), Value::Boolean(y)) => x == y,
                    (Value::Formula, Value::Formula) | (Value::Unsupported, Value::Unsupported) => {
                        true
                    }
                    _ => false,
                }
        })
}

fn same_sheet(a: &Sheet<'_>, b: &Sheet<'_>) -> bool {
    a.source == b.source
        && a.layer == b.layer
        && a.header_row == b.header_row
        && a.limits.max_row == b.limits.max_row
        && a.limits.max_column == b.limits.max_column
        && a.limits.cells == b.limits.cells
        && a.limits.bytes == b.limits.bytes
        && same_cells(a.headers, b.headers)
        && a.mapping.len() == b.mapping.len()
        && a.mapping.iter().zip(b.mapping).all(|(x, y)| {
            x.header == y.header && x.path == y.path && x.field_id == y.field_id && x.kind == y.kind
        })
        && a.rows.len() == b.rows.len()
        && a.rows
            .iter()
            .zip(b.rows)
            .all(|(x, y)| x.number == y.number && x.item == y.item && same_cells(x.cells, y.cells))
}

impl PreviewApproval<'_> {
    fn permits(&self, build: &str, application: &str, operation: &str, actual: &Batch<'_>) -> bool {
        let b = self.batch;
        self.state == ReadState::BatchComplete
            && !self.revision.is_nil()
            && self.build_id == build
            && self.application == application
            && self.operation == operation
            && !b.file_revision.is_empty()
            && b.file_revision == actual.file_revision
            && !b.mapping_revision.is_empty()
            && b.mapping_revision == actual.mapping_revision
            && b.child_counts.len() <= input::MAX_ITEMS
            && b.child_counts == actual.child_counts
            && !b.sheets.is_empty()
            && b.sheets.len() == actual.sheets.len()
            && b.sheets.len() <= input::MAX_ITEMS
            && b.sheets.iter().zip(actual.sheets).all(|(x, y)| {
                x.source.file_revision == b.file_revision
                    && x.source.mapping_revision == b.mapping_revision
                    && same_sheet(x, y)
            })
    }
}

/// current 每次从同一受信来源重核原件、修订、读取进度及停止状态。
/// 只交付本批预览，不证明整件解压、读取结束或取得写入资格。
pub fn controlled_preview<'a, 'p>(
    plan: &'a ApiPlan,
    application: &str,
    operation: &str,
    batch: &Batch<'a>,
    mut current: impl FnMut() -> Option<PreviewApproval<'p>>,
) -> Result<Preview<'a>, Issue<'a>> {
    let check = || {
        current()
            .filter(|a| a.permits(&plan.build_id, application, operation, batch))
            .map(|a| a.revision)
    };
    guarded(check, || preview(plan, application, operation, batch))
}

fn guarded<'a, T>(
    mut check: impl FnMut() -> Option<Uuid>,
    run: impl FnOnce() -> Result<T, Issue<'a>>,
) -> Result<T, Issue<'a>> {
    let revision = check().ok_or(Issue::Batch(Error::Forbidden))?;
    let result = run();
    // 诊断也可能包含原格与路径。撤权后不交付先前取得的任何结果。
    if check() != Some(revision) {
        return Err(Issue::Batch(Error::Forbidden));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_coordinates_types_and_contents_are_not_interchangeable() {
        let original = [Cell {
            column: 2,
            value: Value::Inline("0"),
        }];
        assert!(same_cells(&original, &original));
        assert!(!same_cells(&original, &[]));
        assert!(!same_cells(
            &original,
            &[Cell {
                column: 3,
                ..original[0]
            }]
        ));
        for value in [
            Value::Shared("0"),
            Value::Inline(""),
            Value::Number("0"),
            Value::Boolean(false),
            Value::Formula,
        ] {
            assert!(!same_cells(&original, &[Cell { column: 2, value }]));
        }
    }

    #[test]
    fn scope_includes_progress_revision_and_declared_items() {
        let sheets = [Sheet {
            source: SheetSource {
                file_revision: "v",
                mapping_revision: "m",
                sheet_id: "s",
            },
            layer: Layer::Parent,
            limits: Limits {
                max_row: 8,
                max_column: 2,
                cells: 2,
                bytes: 8,
            },
            header_row: 1,
            headers: &[],
            mapping: &[],
            rows: &[],
        }];
        let batch = Batch {
            file_revision: "v",
            mapping_revision: "m",
            child_counts: &[0],
            sheets: &sheets,
        };
        let approval = PreviewApproval {
            build_id: "b",
            application: "a",
            operation: "o",
            revision: Uuid::from_u128(1),
            state: ReadState::BatchComplete,
            batch: &batch,
        };
        let permits = |a: PreviewApproval<'_>, b: &Batch<'_>| a.permits("b", "a", "o", b);
        assert!(permits(approval, &batch));
        for state in [ReadState::Reading, ReadState::Stopped] {
            assert!(!permits(PreviewApproval { state, ..approval }, &batch));
        }
        assert!(!permits(
            PreviewApproval {
                revision: Uuid::nil(),
                ..approval
            },
            &batch
        ));
        assert!(!permits(
            PreviewApproval {
                operation: "other",
                ..approval
            },
            &batch
        ));
        assert!(!permits(
            approval,
            &Batch {
                file_revision: "other",
                ..batch
            }
        ));
        assert!(!permits(
            approval,
            &Batch {
                mapping_revision: "other",
                ..batch
            }
        ));
        assert!(!permits(
            approval,
            &Batch {
                child_counts: &[1],
                ..batch
            }
        ));
        assert!(!permits(
            approval,
            &Batch {
                sheets: &[],
                ..batch
            }
        ));
    }

    #[test]
    fn only_complete_unchanged_approval_releases_results_or_diagnostics() {
        let rev = Uuid::from_u128(1);
        assert!(matches!(
            guarded::<()>(|| None, || panic!()),
            Err(Issue::Batch(Error::Forbidden))
        ));
        for after in [None, Some(Uuid::from_u128(2)), Some(rev)] {
            for result in [true, false] {
                let mut approvals = [Some(rev), after].into_iter();
                let output = guarded(
                    || approvals.next().unwrap(),
                    || {
                        if result {
                            Ok(())
                        } else {
                            Err(Issue::Missing(Item::Parent(0)))
                        }
                    },
                );
                assert!(approvals.next().is_none());
                if after != Some(rev) {
                    assert!(matches!(output, Err(Issue::Batch(Error::Forbidden))));
                } else if result {
                    assert!(output.is_ok());
                } else {
                    assert!(matches!(output, Err(Issue::Missing(Item::Parent(0)))));
                }
            }
        }
    }
}
