//! 可信宿主选定同版计划和获准路径，只处理本次实际出现的字段。
//! 密文仅限进程内使用。这里不执行查询、提交写入或判断数据库保护是否生效。
use super::{Authority, EphemeralKeys, Error, Protected, Purpose, Resource, Result, Scope, Usage};
use nowui_ir::{Action, ApiPlan, Mask, ReadBound};
use std::{collections::HashSet, num::NonZeroU64};
use uuid::Uuid;
use zeroize::Zeroizing;

/// 由可信策略提供，规则修订与保留范围一起交给授权方核对。无默认规则。
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct PhoneRule {
    pub revision: Uuid,
    pub digits: u8,
    pub prefix: u8,
    pub suffix: u8,
}

impl PhoneRule {
    fn validate(self, max_length: u32) -> Result<()> {
        if self.revision.is_nil()
            || u32::from(self.digits) > max_length
            || self
                .prefix
                .checked_add(self.suffix)
                .is_none_or(|n| n >= self.digits)
        {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    fn display(self, value: &str) -> Result<String> {
        let size = usize::from(self.digits);
        let mut masked = vec![b'*'; size];
        // 短值、空串、非数字和异常长度一律全遮蔽。
        if value.len() == size && value.as_bytes().iter().all(u8::is_ascii_digit) {
            let prefix = usize::from(self.prefix);
            let end = size - usize::from(self.suffix);
            masked[..prefix].copy_from_slice(&value.as_bytes()[..prefix]);
            masked[end..].copy_from_slice(&value.as_bytes()[end..]);
        }
        if masked == value.as_bytes() {
            return Err(Error::Rejected);
        }
        String::from_utf8(masked).map_err(|_| Error::Rejected)
    }
}

/// 由受信配置绑定。不能根据请求、输出别名或待解密的值生成。
pub struct Approval<'a> {
    pub build_id: &'a str,
    pub operation: Uuid,
    pub model: Uuid,
    pub field: Uuid,
    pub scope: Scope,
    pub path: Path<'a>,
}

pub enum Path<'a> {
    Input(&'a str),
    Masked(&'a str, PhoneRule),
}

/// 原项下标独立于本列的批内次序。version 为该字段值对应的存储修订。
pub struct Item<T> {
    pub index: usize,
    pub object: Uuid,
    pub version: NonZeroU64,
    pub value: T,
}

pub struct ProtectedText(Protected);

pub struct BoundField {
    module: Uuid,
    owner: Uuid,
    field: Uuid,
    scope: Scope,
    usage: Usage,
    nullable: bool,
    max_length: u32,
    limit: usize,
}

impl BoundField {
    /// 装载时核一次已通过编译器重读的计划。每次取用仍须核实主体、用途、行和代次。
    pub fn bind(plan: &mut ApiPlan, approval: Approval<'_>) -> Result<Self> {
        if approval.scope.purpose != Purpose::Field || plan.build_id != approval.build_id {
            return Err(Error::Rejected);
        }
        plan.verify_build_id().map_err(|_| Error::Rejected)?;
        if plan.has_access_exceptions() {
            return Err(Error::Rejected);
        }
        plan.check_recovery().map_err(|_| Error::Rejected)?;
        plan.check_protection().map_err(|_| Error::Rejected)?;
        let build_id = approval
            .build_id
            .as_bytes()
            .try_into()
            .map_err(|_| Error::Rejected)?;
        let operation = approval.operation;
        let operation_id = operation.to_string();
        let model_id = approval.model.to_string();
        let field_id = approval.field.to_string();
        let op = plan
            .operations
            .iter()
            .find(|o| o.id == operation_id)
            .ok_or(Error::Rejected)?;
        let model = plan
            .models
            .iter()
            .find(|m| m.module_id == op.module_id && m.id == model_id)
            .ok_or(Error::Rejected)?;
        let field = model
            .fields
            .iter()
            .find(|f| f.id == field_id && f.sensitive.is_some())
            .ok_or(Error::Rejected)?;
        let mut max_length = field
            .max_length
            .filter(|n| (1..=4096).contains(n))
            .ok_or(Error::Rejected)?;
        let mut nullable = field.nullable;
        let (usage, limit) = match (&op.action, approval.path) {
            (Action::Command(cmd), Path::Input(name)) if cmd.model == model.name => {
                let assignment = cmd
                    .set
                    .iter()
                    .find(|a| a.field == field.name && a.input == name)
                    .ok_or(Error::Rejected)?;
                if let Some(rule) = &assignment.input_constraint {
                    if !matches!(rule.nullable, None | Some(false))
                        || rule.min.is_some()
                        || rule.max.is_some()
                    {
                        return Err(Error::Rejected);
                    }
                    if let Some(n) = rule.max_length {
                        if n == 0 || n > max_length {
                            return Err(Error::Rejected);
                        }
                        max_length = n;
                    }
                    nullable &= rule.nullable.is_none();
                }
                (
                    Usage::ProtectInput {
                        build_id,
                        operation,
                    },
                    cmd.max_items,
                )
            }
            (action, Path::Masked(name, rule)) => {
                let (projection, limit) = match action {
                    Action::Query(q) if q.model == model.name => {
                        (&q.projection, q.page.max_page_size)
                    }
                    Action::BoundedQuery(q) if q.model == model.name => {
                        let ReadBound::Limit { limit, .. } = q.bound else {
                            return Err(Error::Rejected);
                        };
                        (&q.projection, limit)
                    }
                    _ => return Err(Error::Rejected),
                };
                if !projection.iter().any(|p| {
                    p.name == name
                        && p.field.model == model.name
                        && p.field.field == field.name
                        && p.masked.as_ref().is_some_and(|m| m.mask == Mask::Phone)
                }) {
                    return Err(Error::Rejected);
                }
                rule.validate(max_length)?;
                (
                    Usage::Mask {
                        build_id,
                        operation,
                        rule,
                    },
                    limit,
                )
            }
            _ => return Err(Error::Rejected),
        };
        if !(1..=100).contains(&limit) {
            return Err(Error::Rejected);
        }
        Ok(Self {
            module: Uuid::parse_str(&op.module_id).map_err(|_| Error::Rejected)?,
            owner: approval.model,
            field: approval.field,
            scope: approval.scope,
            usage,
            nullable,
            max_length,
            limit: limit as usize,
        })
    }

    fn batch<T, R>(
        &self,
        items: &[Item<T>],
        mut apply: impl FnMut(&Resource, &T) -> Result<R>,
    ) -> Result<Vec<Item<R>>> {
        if items.len() > self.limit {
            return Err(Error::InvalidInput);
        }
        let mut seen = HashSet::new();
        let mut indexes = HashSet::new();
        for item in items {
            if item.index >= self.limit
                || item.object.is_nil()
                || !seen.insert(item.object)
                || !indexes.insert(item.index)
            {
                return Err(Error::InvalidInput);
            }
        }
        items
            .iter()
            .map(|item| {
                let resource = Resource {
                    scope: self.scope,
                    owner: self.owner,
                    object: item.object,
                    field: self.field,
                    version: item.version,
                };
                let value = apply(&resource, &item.value)?;
                Ok(Item {
                    index: item.index,
                    object: item.object,
                    version: item.version,
                    value,
                })
            })
            .collect()
    }

    /// 缺项不传入。显式空值也经过授权与认证，不能把缺失的密文当成空值。
    pub fn protect<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        items: &[Item<Option<&str>>],
    ) -> Result<Vec<Item<ProtectedText>>> {
        self.input_batch(items, |resource, encoded| {
            keys.seal(subject, self.usage, resource, encoded)
                .map(ProtectedText)
        })
    }

    pub(super) fn input_batch<R>(
        &self,
        items: &[Item<Option<&str>>],
        mut apply: impl FnMut(&Resource, &[u8]) -> Result<R>,
    ) -> Result<Vec<Item<R>>> {
        if !matches!(self.usage, Usage::ProtectInput { .. }) {
            return Err(Error::Rejected);
        }
        self.batch(items, |resource, value| {
            let encoded = encode_text(*value, self.nullable, self.max_length)?;
            apply(resource, &encoded)
        })
    }

    /// 整批核对成功后交付展示值，不能借此取得原文。
    pub fn display<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        items: &[Item<ProtectedText>],
    ) -> Result<Vec<Item<Option<String>>>> {
        let Usage::Mask { rule, .. } = self.usage else {
            return Err(Error::Rejected);
        };
        self.batch(items, |resource, value| {
            self.display_value(keys, subject, rule, resource, &value.0)
        })
    }

    pub(super) fn check_lookup(&self, binding: super::lookup::Binding) -> Result<()> {
        let Usage::Mask {
            build_id,
            operation,
            ..
        } = self.usage
        else {
            return Err(Error::Rejected);
        };
        self.check_column(binding, build_id, operation)
    }

    pub(super) fn check_input(&self, binding: super::lookup::Binding) -> Result<Usage> {
        let Usage::ProtectInput {
            build_id,
            operation,
        } = self.usage
        else {
            return Err(Error::Rejected);
        };
        self.check_column(binding, build_id, operation)?;
        Ok(self.usage)
    }

    fn check_column(
        &self,
        binding: super::lookup::Binding,
        build_id: [u8; 64],
        operation: Uuid,
    ) -> Result<()> {
        if build_id != binding.build_id
            || operation != binding.operation
            || self.module != binding.module
            || self.owner != binding.model
            || self.field != binding.field
            || self.scope.environment != binding.scope.environment
            || self.scope.domain != binding.scope.domain
        {
            return Err(Error::Rejected);
        }
        Ok(())
    }

    pub(super) fn display_verified<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        items: &[Item<&Protected>],
    ) -> Result<Vec<Item<Option<String>>>> {
        let Usage::Mask { rule, .. } = self.usage else {
            return Err(Error::Rejected);
        };
        self.batch(items, |resource, value| {
            self.display_value(keys, subject, rule, resource, value)
        })
    }

    fn display_value<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        rule: PhoneRule,
        resource: &Resource,
        value: &Protected,
    ) -> Result<Option<String>> {
        let bytes = keys.open(subject, self.usage, resource, value)?;
        match bytes.as_ref() {
            [0] if self.nullable => Ok(None),
            [1, raw @ ..] => {
                let text = std::str::from_utf8(raw).map_err(|_| Error::Rejected)?;
                check_text(text, self.max_length).map_err(|_| Error::Rejected)?;
                rule.display(text).map(Some)
            }
            _ => Err(Error::Rejected),
        }
    }
}

fn check_text(text: &str, max_length: u32) -> Result<()> {
    if text.len() > 4 * max_length as usize
        || text.contains('\0')
        || text.chars().count() > max_length as usize
    {
        return Err(Error::InvalidInput);
    }
    Ok(())
}

pub(super) fn encode_text(
    value: Option<&str>,
    nullable: bool,
    max_length: u32,
) -> Result<Zeroizing<Vec<u8>>> {
    let mut encoded = Zeroizing::new(Vec::new());
    match value {
        None if nullable => encoded.push(0),
        None => return Err(Error::InvalidInput),
        Some(text) => {
            check_text(text, max_length)?;
            encoded.reserve(1 + text.len());
            encoded.push(1);
            encoded.extend_from_slice(text.as_bytes());
        }
    }
    Ok(encoded)
}

#[cfg(test)]
impl BoundField {
    pub(super) fn for_lookup(binding: super::lookup::Binding, rule: Option<PhoneRule>) -> Self {
        Self {
            module: binding.module,
            owner: binding.model,
            field: binding.field,
            scope: Scope {
                purpose: Purpose::Field,
                ..binding.scope
            },
            usage: match rule {
                Some(rule) => Usage::Mask {
                    build_id: binding.build_id,
                    operation: binding.operation,
                    rule,
                },
                None => Usage::ProtectInput {
                    build_id: binding.build_id,
                    operation: binding.operation,
                },
            },
            nullable: true,
            max_length: 16,
            limit: 100,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phone_rule_never_guesses_length_or_discloses_irregular_text() -> Result<()> {
        let rule = PhoneRule {
            revision: Uuid::new_v4(),
            digits: 5,
            prefix: 1,
            suffix: 1,
        };
        rule.validate(5)?;
        assert!(rule.display("12345")? == "1***5");
        for value in ["", "12", "123456", "1234a", "❤️", "１２３４５"] {
            assert!(rule.display(value)? == "*****");
        }
        assert!(rule.display("*****").is_err());
        assert!(rule.validate(4).is_err());
        assert!(PhoneRule { suffix: 4, ..rule }.validate(5).is_err());
        assert!(
            PhoneRule {
                revision: Uuid::nil(),
                ..rule
            }
            .validate(5)
            .is_err()
        );
        Ok(())
    }
}
