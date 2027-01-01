//! 认证只保留声明、原列和调用来源。公开入口不证明任何身份或执行资格。
use super::{Error, Shared, Site, contains, module_source};
use crate::{ApiPlan, FieldKind, FieldRef, InputConstraint, Operation, Package, SourceSpan};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Authentication {
    pub access: Access,
    pub access_span: SourceSpan,
    pub parameter_span: SourceSpan,
    pub input_span: SourceSpan,
    pub intent: AuthenticationIntent,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Access {
    Public,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AuthenticationIntent {
    LoginWithPassword {
        user_account: AuthenticationField,
        password: AuthenticationSite,
    },
    SendLoginCode {
        phone: AuthenticationField,
        input_constraint: Box<InputConstraint>,
        verification_id: AuthenticationSite,
    },
    LoginWithSms {
        verification_id: AuthenticationSite,
        code: AuthenticationSite,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthenticationField {
    pub field_id: String,
    pub field: FieldRef,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthenticationSite {
    pub span: SourceSpan,
    pub source_span: SourceSpan,
}

impl AuthenticationIntent {
    pub fn method(&self) -> &'static str {
        match self {
            Self::LoginWithPassword { .. } => "loginWithPassword",
            Self::SendLoginCode { .. } => "sendLoginCode",
            Self::LoginWithSms { .. } => "loginWithSms",
        }
    }

    pub fn source(&self) -> Option<&AuthenticationField> {
        match self {
            Self::LoginWithPassword { user_account, .. } => Some(user_account),
            Self::SendLoginCode { phone, .. } => Some(phone),
            Self::LoginWithSms { .. } => None,
        }
    }
}

fn contract<'a>(
    module: &Package,
    site: &'a AuthenticationSite,
    member: &str,
) -> Result<(), Error<'a>> {
    module_source(module, &site.span)?;
    if !contains(&site.span, &site.source_span)
        || site.span.start >= site.source_span.start
        || site.source_span.end != site.span.end
        // 导出符号可以改名，仍须容纳接收者、点和完整的 SDK 成员。
        || site.source_span.end - site.source_span.start < 2 + member.len() as u32
    {
        return Err((&site.span, "认证合同须直接使用对应的 SDK 字段"));
    }
    Ok(())
}

pub(super) fn check<'a>(
    plan: &ApiPlan,
    op: &'a Operation,
    auth: &'a Authentication,
    module: &Package,
    sites: &mut Vec<Site<'a>>,
) -> Result<(), Error<'a>> {
    if !op.service_calls.is_empty() {
        return Err((&op.execute, "认证只允许根命令直接调用"));
    }
    let mut end = op.span.end;
    for span in [
        &auth.access_span,
        &auth.parameter_span,
        &op.execute,
        &auth.input_span,
    ] {
        if span.file != op.span.file || span.start < end || span.start >= span.end {
            return Err((span, "认证入口、参数、调用和实参须按同一操作的源码顺序定位"));
        }
        end = span.end;
    }
    if op.execute.end - op.execute.start < auth.intent.method().len() as u32 {
        return Err((&op.execute, "认证能力调用位置不完整"));
    }
    if auth.access_span.end - auth.access_span.start < r#""public""#.len() as u32 {
        return Err((&auth.access_span, "公开访问声明位置不完整"));
    }
    if auth.input_span.end - auth.input_span.start
        != auth.parameter_span.end - auth.parameter_span.start
    {
        return Err((&auth.input_span, "认证调用须直传原参数"));
    }
    if let Some(input) = auth.intent.source() {
        let source = &input.field;
        module_source(module, &input.span)?;
        let field = plan
            .models
            .iter()
            .find(|m| m.module_id == op.module_id && m.name == source.model)
            .and_then(|m| {
                m.fields
                    .iter()
                    .find(|f| f.name == source.field && f.id == input.field_id)
            })
            .ok_or((&source.span, "认证输入须来自本模块的原字段"))?;
        let phone = matches!(auth.intent, AuthenticationIntent::SendLoginCode { .. });
        if source.via.is_some()
            || field.kind != FieldKind::Text
            || field.nullable != phone
            || field.sensitive.is_some() != phone
            || !contains(&input.span, &source.span)
            || input.span.start >= source.span.start
            || source.span.end - source.span.start < source.field.encode_utf16().count() as u32
        {
            return Err((
                &source.span,
                "账号须为非空普通文本，发码须复用可空受保护文本",
            ));
        }
    }
    let (first, second) = match &auth.intent {
        AuthenticationIntent::LoginWithPassword {
            user_account,
            password,
        } => {
            if user_account.field.span.end != user_account.span.end {
                return Err((&user_account.span, "账号须直接引用原列"));
            }
            contract(module, password, "password()")?;
            (&user_account.span, Some(&password.span))
        }
        AuthenticationIntent::SendLoginCode {
            phone,
            input_constraint: rule,
            verification_id,
        } => {
            if rule.field_id != phone.field_id
                || rule.source_span != phone.field.span
                || rule.nullable != Some(false)
                || rule.min.is_some()
                || rule.max.is_some()
                || rule.max_length.is_some()
                || !contains(&phone.span, &rule.span)
                || rule.source_span.end >= rule.span.start
                || rule.span.end >= phone.span.end
            {
                return Err((&rule.span, "发码输入只能在原列上排除空值"));
            }
            contract(module, verification_id, "verificationId")?;
            sites.push(Site {
                first: &verification_id.span,
                end: verification_id.span.end,
                row: Some(Shared::Acceptance(verification_id)),
            });
            (&phone.span, None)
        }
        AuthenticationIntent::LoginWithSms {
            verification_id,
            code,
        } => {
            contract(module, verification_id, "verificationId")?;
            contract(module, code, "verificationCode()")?;
            (&verification_id.span, Some(&code.span))
        }
    };
    if let Some(last) = second
        && (first.file != last.file || first.end > last.start)
    {
        return Err((last, "认证请求字段须按同一合同的声明顺序定位"));
    }
    sites.push(Site {
        first,
        end: second.unwrap_or(first).end,
        row: Some(Shared::Authentication(&auth.intent)),
    });
    Ok(())
}
