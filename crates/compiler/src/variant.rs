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
    let result = VariantCommand {
        source: source.name.clone(),
        tag: variant.tag.clone(),
        span: variant.span.clone(),
        tag_span: variant.tag_span.clone(),
        branches: [branch(catalog, matched, yes)?, branch(catalog, other, no)?],
    };
    check(&result)?;
    Ok(result)
}

/// 读取已保存的计划时也要检查，否则按名称比较会把两个同名分支合成一个。
pub fn check(variant: &VariantCommand) -> Result<()> {
    let [yes, no] = &variant.branches;
    if variant.source.is_empty() || variant.tag.is_empty() || yes.command.items.is_empty() {
        return Err(error(
            &variant.span,
            "互斥输入、判别字段和集合字段名不能为空",
        ));
    }
    if yes.name == no.name || yes.span == no.span || yes.execute == no.execute {
        return Err(error(&no.span, "互斥分支须有不同的声明键和独立的执行点"));
    }
    for site in [&variant.tag_span, &yes.span, &no.span] {
        if site.file != variant.span.file
            || site.start < variant.span.start
            || site.start >= site.end
            || site.end > variant.span.end
        {
            return Err(error(site, "判别字段和分支键须来自同一互斥声明"));
        }
    }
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
    for branch in &variant.branches {
        if branch.name.is_empty() || branch.name == "__proto__" {
            return Err(error(&branch.span, "无效的互斥分支键"));
        }
        let update = &branch.command;
        if let Some(state) = &update.precondition {
            return Err(error(&state.span, "互斥分支不支持更新前置状态"));
        }
        if update.recovery.is_some() || update.result.is_some() || update.set.len() != 1 {
            return Err(error(
                &branch.execute,
                "互斥分支只支持单列集合更新，不支持结果或回执",
            ));
        }
        if !command::valid_batch(update.min_items, update.max_items) {
            return Err(error(&update.span, "互斥分支的集合项数须在 1 至 100 内"));
        }
        let value = &update.set[0];
        if value.input.is_empty()
            || value.input == update.key.input
            || value.input == update.version.input
        {
            return Err(error(
                &value.input_span,
                "互斥分支的赋值须使用独立的原项输入",
            ));
        }
    }
    Ok(())
}
