//! 判别字段选择整个输入集合，不对每一行另做分派。
use crate::{Catalog, Result, command, error, input};
use nowui_ir::{VariantBranch, VariantCommand};

fn branch(
    catalog: &Catalog,
    declaration: &input::Branch,
    arm: &input::Arm,
) -> Result<VariantBranch> {
    let request = catalog.contract(&declaration.request, "Request", &declaration.span)?;
    let update = &arm.command;
    let batch = command::request_batch(catalog, request, &update.items, &update.span)?;
    if update.recovery.is_some() || update.set.len() != 1 {
        return Err(error(
            &arm.execute,
            "互斥分支只支持单列集合更新，不支持回执",
        ));
    }
    let command = command::update(catalog, update, batch, &arm.execute, false)?;
    Ok(VariantBranch {
        name: declaration.name.clone(),
        span: declaration.span.clone(),
        execute: arm.execute.clone(),
        command,
    })
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    test: &input::VariantCommand,
) -> Result<VariantCommand> {
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    let source = request.parameter(&test.source, &op.execute)?;
    if request.fields.len() != 1 || source.optional {
        return Err(error(&source.span, "互斥命令需要一个必填的分支输入"));
    }
    let variant = source
        .variant
        .as_ref()
        .ok_or_else(|| error(&source.span, "判别对象必须用 Field.variant 声明"))?;
    if variant.tag != test.tag {
        return Err(error(&op.execute, "请按原输入声明的判别字段选择分支"));
    }
    let [a, b] = &variant.branches;
    let (matched, other) = if test.selected == a.name {
        (a, b)
    } else if test.selected == b.name {
        (b, a)
    } else {
        return Err(error(
            &test.selected_span,
            "判别值未在 Field.variant 中声明",
        ));
    };
    let [yes, no] = &test.arms;
    if yes.command.items != no.command.items || yes.command.model != no.command.model {
        return Err(error(
            &no.command.span,
            "两支必须使用相同集合路径并更新同一模型",
        ));
    }
    if variant.tag == yes.command.items {
        return Err(error(
            &variant.tag_span,
            "判别字段与分支内的集合字段不能同名",
        ));
    }
    let branches = [branch(catalog, matched, yes)?, branch(catalog, other, no)?];
    Ok(VariantCommand {
        source: source.name.clone(),
        tag: variant.tag.clone(),
        span: variant.span.clone(),
        tag_span: variant.tag_span.clone(),
        branches,
    })
}
