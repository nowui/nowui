//! 仅编译认证意图。秘密输入只有 SDK 字段的声明位置，不产生业务列或普通写操作。
use crate::{
    Catalog, Result, error, field,
    input::{self, Computed, Intent, Parameter},
};
use nowui_ir::{
    Authentication, AuthenticationField, AuthenticationIntent, AuthenticationSite, FieldRef,
    InputConstraint,
};

// 允许模块声明尚未选用的认证操作，但秘密合同必须有实际的认证用途。
pub fn check_contracts(module: &input::Module) -> Result<()> {
    let mut used = std::collections::HashSet::new();
    for op in &module.operations {
        if let input::Action::Authentication(auth) = &op.action {
            used.insert(op.request()?);
            if let Some(response) = &auth.response {
                used.insert(response);
            }
        }
    }
    for contract in &module.contracts {
        if used.contains(contract.name.as_str()) {
            continue;
        }
        for item in &contract.fields {
            if matches!(
                item.computed,
                Some(
                    Computed::Password { .. }
                        | Computed::VerificationCode { .. }
                        | Computed::VerificationId { .. }
                )
            ) {
                return Err(error(&item.span, "认证字段只能用于对应的认证命令合同"));
            }
        }
    }
    Ok(())
}

fn site(item: &Parameter) -> Result<AuthenticationSite> {
    let span = match (item.name.as_str(), &item.computed) {
        ("password", Some(Computed::Password { span }))
        | ("code", Some(Computed::VerificationCode { span }))
        | ("verificationId", Some(Computed::VerificationId { span })) => span,
        _ => return Err(error(&item.span, "认证字段须复用对应的 SDK 声明")),
    };
    Ok(AuthenticationSite {
        span: item.span.clone(),
        source_span: span.clone(),
    })
}

fn direct(
    catalog: &Catalog,
    item: &Parameter,
) -> Result<(AuthenticationField, Option<Box<InputConstraint>>)> {
    let column = item
        .source
        .as_ref()
        .ok_or_else(|| error(&item.span, "须直接复用本模块原列"))?;
    let model = catalog.model(&column.model, &column.span)?;
    let field = field(model, &column.field, &column.span)?;
    let rule = item.check_source(field, &model.name, false, &item.span)?;
    let source = AuthenticationField {
        field_id: field.id.clone(),
        span: item.span.clone(),
        field: FieldRef {
            model: model.name.clone(),
            field: field.name.clone(),
            via: None,
            span: column.span.clone(),
        },
    };
    Ok((source, rule))
}

pub fn compile(
    catalog: &Catalog,
    op: &input::Operation,
    auth: &input::Authentication,
) -> Result<Authentication> {
    let request = catalog.contract(op.request()?, "Request", &op.span)?;
    let intent = match (
        &auth.intent,
        request.fields.as_slice(),
        auth.response.as_deref(),
    ) {
        (Intent::LoginWithPassword, [account, password], None)
            if account.name == "userAccount" && password.name == "password" =>
        {
            let (user_account, rule) = direct(catalog, account)?;
            if rule.is_some() {
                return Err(error(&account.span, "账号字段须直接复用原列"));
            }
            AuthenticationIntent::LoginWithPassword {
                user_account,
                password: site(password)?,
            }
        }
        (Intent::SendLoginCode, [number], Some(name)) if number.name == "phone" => {
            let response = catalog.contract(name, "Response", &op.span)?;
            let [id] = response.fields.as_slice() else {
                return Err(error(&response.span, "发码响应只能返回验证申请标识"));
            };
            if id.name != "verificationId" {
                return Err(error(&id.span, "发码响应须使用验证申请标识"));
            }
            let (phone, rule) = direct(catalog, number)?;
            AuthenticationIntent::SendLoginCode {
                phone,
                input_constraint: rule.ok_or_else(|| error(&number.span, "发码输入须排除空值"))?,
                verification_id: site(id)?,
            }
        }
        (Intent::LoginWithSms, [id, code], None)
            if id.name == "verificationId" && code.name == "code" =>
        {
            AuthenticationIntent::LoginWithSms {
                verification_id: site(id)?,
                code: site(code)?,
            }
        }
        _ => return Err(error(&request.span, "认证意图与请求或响应合同不匹配")),
    };
    Ok(Authentication {
        access: auth.access,
        access_span: auth.access_span.clone(),
        parameter_span: auth.parameter_span.clone(),
        input_span: auth.input_span.clone(),
        intent,
    })
}
