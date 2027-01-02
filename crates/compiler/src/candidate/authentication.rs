//! 认证装配的静态来源只交给受信宿主，不进入普通候选或公开导出。
use super::{Approval, Target, check_export_name, check_target, valid_digest};
use crate::{Failure, diagnostic::error, read_plan};
use nowui_ir::{Action, ApiPlan, AuthenticationIntent, SourceSpan, uuid_v4};
use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor, value::MapAccessDeserializer},
};
use std::{collections::HashSet, fmt, marker::PhantomData};

pub struct AuthenticationRoot {
    pub operation_id: String,
    pub intent: &'static str,
    export: Option<(String, SourceSpan)>,
}

impl AuthenticationRoot {
    /// 仅获准装配提供操作原名与声明位置。集合内的引用可以使用别名。
    pub fn export(&self) -> Option<(&str, &SourceSpan)> {
        self.export
            .as_ref()
            .map(|(name, span)| (name.as_str(), span))
    }
}

pub struct AuthenticationSource {
    pub provider_application_id: String,
    pub build_id: String,
    pub target: Target,
    pub module_id: String,
    pub model_id: String,
    pub account_field_id: Option<String>,
    pub phone_field_id: Option<String>,
    /// 保留实际集合顺序。按操作身份与角色核对，不能按下标分派。
    pub roots: Vec<AuthenticationRoot>,
}

/// 构建、SDK 声明摘要和目标端均由宿主独立提供。消费工程、批准、会话能力和
/// 安装代次须由宿主另核。旧计划可用于历史比较，不可借用当前装配的依据。
pub fn authentication_source(
    plan_bytes: &[u8],
    expected_build_id: &str,
    expected_sdk_abi: &str,
    target: Target,
) -> Result<AuthenticationSource, Failure> {
    source(
        &read_plan(plan_bytes)?,
        expected_build_id,
        expected_sdk_abi,
        target,
        Purpose::Inspect,
    )
}

enum Purpose {
    Inspect,
    Export,
}

fn source(
    plan: &ApiPlan,
    expected_build_id: &str,
    expected_sdk_abi: &str,
    target: Target,
    purpose: Purpose,
) -> Result<AuthenticationSource, Failure> {
    if plan.build_id != expected_build_id
        || plan.assembly.sdk_abi != expected_sdk_abi
        || !valid_digest(expected_sdk_abi)
    {
        return Err(Failure::configuration(
            "认证装配与本次构建或 SDK 声明摘要不符",
        ));
    }
    let invalid = |(span, reason)| Failure::invalid_plan(plan, *error(span, reason));
    let (group, _) = plan.authentication_groups().map_err(invalid)?;
    let mut account = None;
    let mut phone = None;
    let mut roots = Vec::new();
    let mut names = HashSet::new();
    // 共享校验已确认短信申请与登录成对、各根唯一且原列属于同一模型。
    for op in &plan.operations {
        let Action::Authentication(auth) = &op.action else {
            continue;
        };
        check_target(plan, op, &target)
            .map_err(|reason| Failure::invalid_plan(plan, *error(&op.span, reason)))?;
        match &auth.intent {
            AuthenticationIntent::LoginWithPassword { user_account, .. } => {
                account = Some(user_account)
            }
            AuthenticationIntent::SendLoginCode { phone: source, .. } => phone = Some(source),
            AuthenticationIntent::LoginWithSms { .. } => {}
        }
        let export = match purpose {
            Purpose::Inspect => None,
            Purpose::Export => {
                check_export_name(&mut names, &op.name)
                    .map_err(|reason| invalid((&op.span, reason)))?;
                Some((op.name.clone(), op.span.clone()))
            }
        };
        roots.push(AuthenticationRoot {
            operation_id: op.id.clone(),
            intent: auth.intent.method(),
            export,
        });
    }
    let source = account
        .or(phone)
        .ok_or_else(|| invalid((&group.span, "认证集合缺少原列")))?;
    let model = plan
        .models
        .iter()
        .find(|m| m.module_id == group.module_id && m.name == source.field.model)
        .ok_or_else(|| invalid((&source.span, "认证原模型不在选用模块内")))?;
    Ok(AuthenticationSource {
        provider_application_id: plan.assembly.application.id.clone(),
        build_id: plan.build_id.clone(),
        target,
        module_id: group.module_id.clone(),
        model_id: model.id.clone(),
        account_field_id: account.map(|field| field.field_id.clone()),
        phone_field_id: phone.map(|field| field.field_id.clone()),
        roots,
    })
}

// serde 默认也接受按结构体字段顺序排列的数组。SDK 的具名对象只允许 JSON 对象。
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct Named<T>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for Named<T> {
            type Value = Object<T>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON 对象")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }

        input.deserialize_map(Named(PhantomData))
    }
}

// 与 SDK 受信安装使用的 Selection 一致。普通操作的投影范围不能代替认证批准。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    context: Object<Context>,
    source: Object<Origin>,
    roots: Vec<Object<Root>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Context {
    provider_application_id: String,
    consumer_project_id: String,
    target: Target,
    build_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Origin {
    module_id: String,
    model_id: String,
    #[serde(default, deserialize_with = "selected_field")]
    account_field_id: Option<String>,
    #[serde(default, deserialize_with = "selected_field")]
    phone_field_id: Option<String>,
}

// 未选用的方式省略原列。显式 null 不能代替缺项。
fn selected_field<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Root {
    operation_id: String,
    intent: String,
}

/// 只在原安装代次内交出本次选用的认证来源。宿主独立核实批准历史、登录依赖和会话能力，
/// 交付或调用时仍须核对当前资格。此处不生成普通客户端候选。
pub fn approved_authentication_source(
    plan_bytes: &[u8],
    selection_bytes: &[u8],
    sdk_abi: &str,
    expected: &Approval,
    generation: &str,
    current: impl FnMut() -> Option<(Approval, String)>,
) -> Result<AuthenticationSource, Failure> {
    expected.with_installation(generation, current, || {
        expected.check_digest(selection_bytes)?;
        let Object(Selection {
            context: Object(context),
            source: Object(origin),
            roots,
        }) = serde_json::from_slice(selection_bytes)
            .map_err(|_| Failure::configuration("认证批准原件格式无效"))?;
        let consumer = &context.consumer_project_id;
        if context.provider_application_id != expected.provider_application_id
            || consumer != &expected.consumer_project_id
            || context.build_id != expected.build_id
            || context.target != expected.target
            || !uuid_v4(consumer)
            || consumer.bytes().any(|b| b.is_ascii_uppercase())
        {
            return Err(Failure::configuration("认证批准与本次安装范围不符"));
        }
        let plan = crate::read_plan_for_consumer(plan_bytes, Some(consumer))?;
        let actual = source(
            &plan,
            &expected.build_id,
            sdk_abi,
            expected.target,
            Purpose::Export,
        )?;
        if actual.provider_application_id != expected.provider_application_id
            || actual.module_id == *consumer
            || actual.module_id != origin.module_id
            || actual.model_id != origin.model_id
            || actual.account_field_id != origin.account_field_id
            || actual.phone_field_id != origin.phone_field_id
            || actual.roots.len() != roots.len()
            || !actual.roots.iter().all(|root| {
                roots.iter().any(|Object(approved)| {
                    root.operation_id == approved.operation_id && root.intent == approved.intent
                })
            })
        {
            return Err(Failure::configuration("认证批准与实际选用的操作或来源不符"));
        }
        Ok(actual)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exported_roots_share_the_client_namespace() {
        let mut names = HashSet::new();
        for name in [
            "request",
            "default",
            "then",
            "InputOf",
            "OutputOf",
            "ErrorOf",
            "isApiError",
            "prototype",
            "a.b",
        ] {
            assert!(check_export_name(&mut names, name).is_err(), "{name}");
        }
        assert!(check_export_name(&mut names, "read").is_ok());
        assert!(check_export_name(&mut names, "read").is_err());
    }

    #[test]
    fn unselected_fields_must_be_absent() {
        let parse = serde_json::from_str::<Object<Origin>>;
        let source = parse(r#"{"moduleId":"m","modelId":"n","phoneFieldId":"p"}"#)
            .unwrap()
            .0;
        assert_eq!(source.phone_field_id.as_deref(), Some("p"));
        assert!(source.account_field_id.is_none());
        assert!(parse(r#"{"moduleId":"m","modelId":"n","accountFieldId":null}"#).is_err());
    }

    #[test]
    fn approved_roots_require_named_fields_once() {
        let parse = serde_json::from_str::<Object<Root>>;
        assert!(parse(r#"{"intent":"role","operationId":"id"}"#).is_ok());
        assert!(parse(r#"["id","role"]"#).is_err());
        assert!(parse(r#"{"operationId":"id","intent":"role","intent":"role"}"#).is_err());
        assert!(parse(r#"{"operationId":"id","intent":"role","extra":true}"#).is_err());
    }
}
