//! 仅供可信宿主装入已批准的原合同。没有提交或重发入口。
use super::{
    ApiPlan, BoundUpdate, Database, Error, History, LocalSource, ReceiptAuthority, ReceiptUpdate,
    Report, Result, Root, Status, Trace, Uuid,
};
use nowui_ir::{Assignment, Field};

pub struct ArchivedLookup<'a, A> {
    current: ReceiptUpdate<'a, A>,
    original: Root,
}

impl<'a, A: ReceiptAuthority> ArchivedLookup<'a, A> {
    /// 两个根均须来自受信配置，不能从请求选择历史计划。
    pub fn bind(
        plan: &'a mut ApiPlan,
        root: Root,
        archive: &mut ApiPlan,
        original: Root,
        source: &'a LocalSource<A>,
        database: Database,
        history: History,
    ) -> Result<Self> {
        if root.scope != original.scope
            || root.operation != original.operation
            || root.build_id == original.build_id
        {
            return Err(Error::Plan);
        }
        let old = BoundUpdate::bind_receipt(archive, original)?;
        let current = ReceiptUpdate::bind(plan, root, source, database, history)?;
        if !same_contract(&current.host.bound, &old) {
            return Err(Error::Plan);
        }
        Ok(Self { current, original })
    }

    pub async fn refresh(&self) -> Result<Report> {
        self.current.refresh().await
    }

    pub async fn lookup(
        &self,
        request: A::Request,
        key: Uuid,
        trace: &mut Trace,
    ) -> Result<Status> {
        self.current
            .lookup_for(request, key, trace, Some(self.original), None)
            .await
    }
}

fn same_assignment(a: &Assignment, b: &Assignment) -> bool {
    let constraint = |a: &Assignment| {
        a.input_constraint
            .as_ref()
            .map(|c| (c.field_id.clone(), c.max_length, c.min, c.max, c.nullable))
    };
    a.field == b.field && a.input == b.input && constraint(a) == constraint(b)
}

fn same_field(a: &Field, b: &Field) -> bool {
    let mut old = b.clone();
    old.span = a.span.clone();
    *a == old
}

// 两份计划已分别通过直接更新、声明位置和回执承诺检查。仅允许原合同，
// 不把新构建中同名但换过身份、约束或输入来源的字段当作原资源。
fn same_contract(a: &BoundUpdate<'_, ()>, b: &BoundUpdate<'_, ()>) -> bool {
    let (x, y) = (a.command, b.command);
    let (m, n) = (&a.update, &b.update);
    a.op.module_id == b.op.module_id
        && a.op.id == b.op.id
        && a.op.name == b.op.name
        && m.model.module_id == n.model.module_id
        && m.model.id == n.model.id
        && m.model.table == n.model.table
        && x.model == y.model
        && x.items == y.items
        && x.min_items == y.min_items
        && x.max_items == y.max_items
        && a.max_bytes == b.max_bytes
        && same_assignment(&x.key, &y.key)
        && same_assignment(&x.version, &y.version)
        && same_field(m.key, n.key)
        && same_field(m.version, n.version)
        && x.set.len() == y.set.len()
        && x.set.iter().zip(&y.set).all(|(p, q)| same_assignment(p, q))
        && m.columns.len() == n.columns.len()
        && m.columns
            .iter()
            .zip(&n.columns)
            .all(|(p, q)| same_field(p, q))
}

#[cfg(test)]
mod tests {
    use super::super::super::{
        Update,
        tests::{context, fixture},
    };
    use super::*;
    use nowui_ir::{Action, Model, Operation, Recovery};
    fn bound<'a>(root: Root, table: &'a Model, op: &'a Operation) -> BoundUpdate<'a, ()> {
        let Action::Command(command) = &op.action else {
            unreachable!()
        };
        BoundUpdate {
            authority: (),
            root,
            op,
            command,
            update: Update::new(table, command).unwrap(),
            max_bytes: 1024,
            build_id: "test",
        }
    }

    #[test]
    fn history_requires_the_same_operation_guards_and_assignment_sources() {
        let ctx = context();
        let (table, mut op) = fixture(ctx, None);
        let Action::Command(c) = &mut op.action else {
            unreachable!()
        };
        c.precondition = None;
        c.recovery = Some(Recovery::Receipt);
        let current = bound(ctx.root, &table, &op);
        let compatible = |model: &Model, operation: &Operation| {
            same_contract(&current, &bound(ctx.root, model, operation))
        };
        let mut moved = table.clone();
        moved.fields[3].span.start += 5;
        moved.fields[3].span.end += 5;
        assert!(compatible(&moved, &op));
        for index in [0, 1, 3, 4] {
            let mut changed = table.clone();
            changed.fields[index].id = "other".into();
            assert!(!compatible(&changed, &op));
        }
        let mut changed = table.clone();
        changed.fields[3].max = Some(1);
        assert!(!compatible(&changed, &op));
        for modify in [
            |c: &mut nowui_ir::Command| c.items = "other".into(),
            |c: &mut nowui_ir::Command| c.version.input = "other".into(),
            |c: &mut nowui_ir::Command| c.key.input = "other".into(),
            |c: &mut nowui_ir::Command| c.set[0].input = "other".into(),
            |c: &mut nowui_ir::Command| c.set.reverse(),
            |c: &mut nowui_ir::Command| c.max_items -= 1,
        ] {
            let mut prior = op.clone();
            let Action::Command(c) = &mut prior.action else {
                unreachable!()
            };
            modify(c);
            assert!(!compatible(&table, &prior));
        }
    }
}
