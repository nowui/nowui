mod command;
mod input;
mod model;
mod query;

use nowui_ir::{Action, ApiPlan, Field, Model, Operation, SourceSpan};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

struct Diagnostic {
    span: SourceSpan,
    message: String,
}

type Result<T> = std::result::Result<T, Diagnostic>;

fn error(span: &SourceSpan, message: impl Into<String>) -> Diagnostic {
    Diagnostic {
        span: span.clone(),
        message: message.into(),
    }
}

struct Catalog<'a> {
    models: HashMap<&'a str, &'a Model>,
    contracts: HashMap<&'a str, &'a input::Contract>,
}

impl Catalog<'_> {
    fn model(&self, name: &str, span: &SourceSpan) -> Result<&Model> {
        self.models
            .get(name)
            .copied()
            .ok_or_else(|| error(span, format!("{name} 不是当前程序的模型")))
    }

    fn contract(&self, name: &str, factory: &str, span: &SourceSpan) -> Result<&input::Contract> {
        self.contracts
            .get(name)
            .copied()
            .filter(|contract| contract.factory == factory)
            .ok_or_else(|| error(span, format!("{name} 必须由 {factory} 声明")))
    }
}

fn field<'a>(model: &'a Model, name: &str, span: &SourceSpan) -> Result<&'a Field> {
    model
        .fields
        .iter()
        .find(|field| field.name == name)
        .ok_or_else(|| error(span, format!("模型 {} 没有字段 {name}", model.name)))
}

impl input::Contract {
    fn parameter(&self, name: &str, span: &SourceSpan) -> Result<&input::Parameter> {
        self.fields
            .iter()
            .find(|field| field.name == name)
            .ok_or_else(|| error(span, format!("请求 {} 没有声明 {name}", self.name)))
    }

    fn check_used(&self, used: &HashSet<&String>) -> Result<()> {
        for field in &self.fields {
            if !used.contains(&field.name) {
                return Err(error(
                    &field.span,
                    format!("请求字段 {} 没有对应的用途", field.name),
                ));
            }
        }
        Ok(())
    }
}

impl input::Parameter {
    fn check_source(
        &self,
        field: &Field,
        model: &str,
        optional: bool,
        span: &SourceSpan,
    ) -> Result<()> {
        let source = self
            .source
            .as_ref()
            .ok_or_else(|| error(span, "需要普通字段输入"))?;
        if source.via.is_some() || source.model != model || source.field != field.name {
            return Err(error(
                span,
                format!("输入 {} 必须来自 {model}.{}", self.name, field.name),
            ));
        }
        if self.optional != optional {
            return Err(error(
                &self.span,
                "条件和增量写入字段须可选，主键与旧版本须必填",
            ));
        }
        Ok(())
    }
}

fn validate(input: &input::Input) -> Result<ApiPlan> {
    let mut ids = HashSet::new();
    let models = model::models(&input.models, &mut ids)?;
    let catalog = Catalog {
        models: models.iter().map(|m| (m.name.as_str(), m)).collect(),
        contracts: input
            .contracts
            .iter()
            .map(|c| (c.name.as_str(), c))
            .collect(),
    };
    let mut operations = Vec::new();
    for op in &input.operations {
        let id = model::register(&mut ids, &op.id, &op.span)?;
        let action = match &op.action {
            input::Action::Query(q) => Action::Query(query::compile(&catalog, op, q)?),
            input::Action::Command(c) => Action::Command(command::compile(&catalog, op, c)?),
        };
        operations.push(Operation {
            id,
            name: op.name.clone(),
            span: op.span.clone(),
            execute: op.execute.clone(),
            action,
        });
    }
    Ok(ApiPlan {
        build_id: String::new(),
        revision: input.revision.clone(),
        max_request_bytes: 256 * 1024,
        models,
        operations,
    })
}

/// 接收同版 TypeScript 前端的声明事实。校验失败不产生可执行计划。
pub fn compile(source: &[u8]) -> std::result::Result<ApiPlan, String> {
    let input: input::Input =
        serde_json::from_slice(source).map_err(|e| format!("前端数据无效：{e}"))?;
    let mut plan = validate(&input).map_err(|diagnostic| {
        let SourceSpan { file, start, end } = diagnostic.span;
        let line_starts = input
            .line_starts
            .get(&file)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let line = line_starts.partition_point(|&offset| offset <= start);
        let column = start
            - line_starts
                .get(line.saturating_sub(1))
                .copied()
                .unwrap_or(0)
            + 1;
        format!(
            "{file}:{line}:{column} [{start},{end}) {}",
            diagnostic.message
        )
    })?;
    // 以空 buildId 序列化一次，避免标识符参与自身计算。数组顺序即源码顺序。
    let bytes = serde_json::to_vec(&plan).map_err(|e| e.to_string())?;
    use std::fmt::Write;
    for byte in Sha256::digest(bytes) {
        write!(plan.build_id, "{byte:02x}").map_err(|e| e.to_string())?;
    }
    Ok(plan)
}
