mod assembly;
mod command;
pub mod evolution;
mod grouped;
mod input;
mod model;
mod query;

use nowui_ir::{ApiPlan, Field, Model, SourceSpan};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(serde::Serialize)]
pub struct Diagnostic {
    code: &'static str,
    severity: &'static str,
    span: SourceSpan,
    message: String,
}

type Result<T> = std::result::Result<T, Diagnostic>;

fn error(span: &SourceSpan, message: impl Into<String>) -> Diagnostic {
    Diagnostic {
        code: "NUI2001",
        severity: "error",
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

impl input::Operation {
    fn request(&self) -> Result<&str> {
        self.request
            .as_deref()
            .ok_or_else(|| error(&self.span, "缺少请求合同"))
    }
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

/// 编辑器交付的草稿也沿用正式编译的语义检查，只返回诊断。
pub fn check(source: &[u8]) -> std::result::Result<Vec<Diagnostic>, String> {
    let input: input::Input =
        serde_json::from_slice(source).map_err(|e| format!("前端数据无效：{e}"))?;
    Ok(assembly::validate(&input).err().into_iter().collect())
}

/// 接收同版 TypeScript 前端的声明事实。校验失败不产生可执行计划。
pub fn compile(source: &[u8]) -> std::result::Result<ApiPlan, String> {
    let input: input::Input =
        serde_json::from_slice(source).map_err(|e| format!("前端数据无效：{e}"))?;
    let mut plan = assembly::validate(&input).map_err(|diagnostic| {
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
            "{file}:{line}:{column} [{start},{end}) {} {}",
            diagnostic.code, diagnostic.message
        )
    })?;
    plan.build_id = digest(&plan)?;
    Ok(plan)
}

fn digest(plan: &ApiPlan) -> std::result::Result<String, String> {
    // 以空 buildId 序列化一次，避免标识符参与自身计算。数组顺序即源码顺序。
    let bytes = serde_json::to_vec(&plan).map_err(|e| e.to_string())?;
    use std::fmt::Write;
    let mut id = String::new();
    for byte in Sha256::digest(bytes) {
        write!(id, "{byte:02x}").map_err(|e| e.to_string())?;
    }
    Ok(id)
}

pub fn read_plan(bytes: &[u8]) -> std::result::Result<ApiPlan, String> {
    let mut plan: ApiPlan = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let id = std::mem::take(&mut plan.build_id);
    if digest(&plan)? != id {
        return Err("计划与 buildId 不匹配，不能用于比较".into());
    }
    plan.build_id = id;
    Ok(plan)
}
