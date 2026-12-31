//! 游标只控制父页。每组预览的上限、计数和后续标志另按同一子项集合核对。
use super::{
    Contract, Field, Input, Kind, Output, Selection, Value, approved_output, contract,
    direct_fields, fields, public_name, reject_conditional_keys,
};
use crate::{grouped, predicate};
use nowui_ir::{ApiPlan, GroupedQuery, Model, Operation};
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CursorOutput<'a> {
    name: &'static str,
    max_items: u32,
    fields: Vec<Field<'a>>,
    count: Field<'a>,
    sum: Field<'a>,
    preview: Preview<'a>,
    has_more: Field<'a>,
    next: Field<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Preview<'a> {
    name: &'a str,
    max_items: u32,
    fields: Vec<Field<'a>>,
}

fn output<'a>(
    parent: &'a Model,
    child: &'a Model,
    q: &'a GroupedQuery,
    paths: &mut HashSet<&str>,
) -> Result<CursorOutput<'a>, String> {
    let aggregate = &q.aggregate;
    let preview = &q.preview;
    // 批准路径只列预览数组里的字段。数组名仍不能与其他父行属性重名。
    let mut names: HashSet<_> = q.projection.iter().map(|p| p.name.as_str()).collect();
    for name in [
        &aggregate.count_name,
        &aggregate.sum_name,
        &preview.items_name,
        &preview.has_more_name,
    ] {
        if !public_name(name) || !names.insert(name) {
            return Err("父行、汇总和预览的公开名称冲突或不安全".into());
        }
    }
    if names.len() > 32 {
        return Err("游标结果每行最多 32 列".into());
    }
    if !paths.remove("next") {
        return Err("游标结果缺少批准路径 next".into());
    }
    for name in [
        &aggregate.count_name,
        &aggregate.sum_name,
        &preview.has_more_name,
    ] {
        let path = format!("list.{name}");
        if !paths.remove(path.as_str()) {
            return Err(format!("游标结果缺少批准路径 {path}"));
        }
    }
    let header = direct_fields(parent, &q.projection, "list", paths)?;
    let nested = format!("list.{}", preview.items_name);
    let items = fields(&preview.projection, &nested, paths, |source| {
        predicate::direct(child, source).map_err(|e| e.message)
    })?;
    Ok(CursorOutput {
        name: "list",
        max_items: q.page.max_page_size,
        fields: header,
        count: Field {
            name: &aggregate.count_name,
            value: Value::Int64 {
                nullable: false,
                min: "1",
            },
        },
        sum: Field {
            name: &aggregate.sum_name,
            value: Value::Int64 {
                nullable: false,
                min: "-9223372036854775808",
            },
        },
        preview: Preview {
            name: &preview.items_name,
            max_items: preview.limit,
            fields: items,
        },
        has_more: Field {
            name: &preview.has_more_name,
            value: Value::Boolean { nullable: false },
        },
        next: Field {
            name: "next",
            value: Value::Text {
                nullable: true,
                max_length: 4096,
            },
        },
    })
}

pub(in crate::candidate) fn cursor<'a>(
    plan: &'a ApiPlan,
    op: &'a Operation,
    q: &'a GroupedQuery,
    scope: &Selection,
) -> Result<Contract<'a>, String> {
    if scope.input != ["cursor", "pageSize"] && scope.input != ["pageSize", "cursor"] {
        return Err("游标输入须完整批准 cursor 和 pageSize，不能重复或追加".into());
    }
    let page = &q.page;
    if !(1..=100).contains(&page.max_page_size)
        || !(1..=page.max_page_size).contains(&page.default_page_size)
        || !(1..=100).contains(&q.preview.limit)
    {
        return Err("游标页长或每组预览上限超出执行范围".into());
    }
    let model = |name: &str| {
        plan.models
            .iter()
            .find(|m| m.name == name && m.module_id == op.module_id)
            .ok_or("分组查询的父子模型须来自根操作所属模块")
    };
    let parent = model(&q.model)?;
    let child = model(&q.child_model)?;
    reject_conditional_keys(parent)?;
    reject_conditional_keys(child)?;
    grouped::check_sources(parent, child, q).map_err(|e| e.message)?;
    let input = Input::CursorPage {
        min_page_size: 1,
        default_page_size: page.default_page_size,
        max_page_size: page.max_page_size,
    };
    let result = approved_output(scope, |paths| output(parent, child, q, paths))?;
    let mut candidate = contract(op, Kind::Query, input, Output::CursorPage(Box::new(result)));
    candidate.errors.push(&q.missing_error);
    Ok(candidate)
}
