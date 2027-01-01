//! 受信宿主的进程内原值等值核对。仅处理已提供的候选，不证明范围完整或库内唯一。
//! 不进行大小写折叠、修剪或 Unicode 规范化。规则版本变化须单独重新核准。
use super::{
    Authority, EphemeralKeys, Error, Protected, Purpose, Resource, Result, Scope, Usage,
    fields::{BoundField, Item, encode_text},
};
use nowui_ir::{Action, ApiPlan};
use std::collections::{BTreeMap, HashMap, hash_map::Entry as Slot};
use uuid::Uuid;
use zeroize::Zeroizing;

#[cfg(test)]
mod tests;

pub struct Approval<'a> {
    pub build_id: &'a str,
    pub operation: Uuid,
    pub model: Uuid,
    pub field: Uuid,
    pub scope: Scope,
    pub input: &'a str,
    pub rule: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Binding {
    pub build_id: [u8; 64],
    pub operation: Uuid,
    pub module: Uuid,
    pub model: Uuid,
    pub field: Uuid,
    pub scope: Scope,
    pub rule: Uuid,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Test {
    Equal,
    IsNull,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Request {
    pub binding: Binding,
    pub test: Test,
}

pub enum Input<'a> {
    Missing,
    Null,
    Text(&'a str),
}

pub(super) type Tag = Zeroizing<[u8; 32]>;

impl Binding {
    // 同一原列跨对象比较，故不含对象键和行修订。两者由内容保护单独认证。
    pub(super) fn context(&self, generation: Uuid) -> Vec<u8> {
        let mut bytes = b"lookup/exact/v1".to_vec();
        for id in [
            self.scope.environment,
            self.scope.domain,
            self.module,
            self.model,
            self.field,
            self.rule,
            generation,
        ] {
            bytes.extend_from_slice(id.as_bytes());
        }
        bytes
    }
}

/// 内容与查找依据一起生成，不提供读取稳定值或替换密文的入口。
pub struct Entry {
    resource: Resource,
    module: Uuid,
    rule: Uuid,
    generation: Uuid,
    tag: Tag,
    content: Protected,
}

/// 离线核对最多容纳两批各 100 项。每次出现都计入，超限不能截断再查。
pub const MAX_CANDIDATES: usize = 200;

pub struct BoundLookup {
    binding: Binding,
    writer: Option<Uuid>,
    max_length: u32,
    nullable: bool,
    required: bool,
    input_length: u32,
    input_nullable: bool,
}

impl BoundLookup {
    pub fn bind(plan: &mut ApiPlan, approval: Approval<'_>) -> Result<Self> {
        if approval.scope.purpose != Purpose::Lookup
            || approval.scope.environment.is_nil()
            || approval.scope.domain.is_nil()
            || approval.rule.is_nil()
            || approval.operation.is_nil()
            || approval.model.is_nil()
            || approval.field.is_nil()
            || plan.build_id != approval.build_id
        {
            return Err(Error::Rejected);
        }
        plan.verify_build_id().map_err(|_| Error::Rejected)?;
        if plan.has_access_exceptions() {
            return Err(Error::Rejected);
        }
        plan.check_recovery().map_err(|_| Error::Rejected)?;
        plan.check_protection().map_err(|_| Error::Rejected)?;
        let operation = approval.operation.to_string();
        let model = approval.model.to_string();
        let field = approval.field.to_string();
        let op = plan
            .operations
            .iter()
            .find(|op| op.id == operation)
            .ok_or(Error::Rejected)?;
        let Action::Query(query) = &op.action else {
            return Err(Error::Rejected);
        };
        let model = plan
            .models
            .iter()
            .find(|m| m.module_id == op.module_id && m.id == model && m.name == query.model)
            .ok_or(Error::Rejected)?;
        let column = model
            .fields
            .iter()
            .find(|f| f.id == field && f.sensitive.is_some())
            .ok_or(Error::Rejected)?;
        let max_length = column
            .max_length
            .filter(|n| (1..=4096).contains(n))
            .ok_or(Error::Rejected)?;
        let mut filters = query.filters.iter().filter(|f| f.input == approval.input);
        let filter = filters.next().ok_or(Error::Rejected)?;
        if filters.next().is_some()
            || filter.field.field != column.name
            || !query
                .protected_inputs
                .iter()
                .any(|p| p.field_id == field && p.input == approval.input)
        {
            return Err(Error::Rejected);
        }
        let mut input_length = max_length;
        let mut input_nullable = column.nullable;
        if let Some(rule) = filter.input_constraint.as_deref() {
            if rule.min.is_some() || rule.max.is_some() || rule.nullable == Some(true) {
                return Err(Error::Rejected);
            }
            input_length = rule.max_length.unwrap_or(max_length);
            if !(1..=max_length).contains(&input_length) {
                return Err(Error::Rejected);
            }
            input_nullable &= rule.nullable.is_none();
        }
        let module = Uuid::parse_str(&op.module_id).map_err(|_| Error::Rejected)?;
        if module.is_nil() {
            return Err(Error::Rejected);
        }
        let binding = Binding {
            module,
            build_id: approval
                .build_id
                .as_bytes()
                .try_into()
                .map_err(|_| Error::Rejected)?,
            operation: approval.operation,
            model: approval.model,
            field: approval.field,
            scope: approval.scope,
            rule: approval.rule,
        };
        // 单独批准的查询仍可核对候选，只有同一装配中明确配对的更新才能维护该列。
        let writer = plan
            .protected_pair()
            .ok()
            .filter(|pair| {
                pair.read.id == operation && pair.fields.iter().any(|c| c.field.id == field)
            })
            .and_then(|pair| Uuid::parse_str(&pair.write.id).ok());
        Ok(Self {
            binding,
            writer,
            max_length,
            nullable: column.nullable,
            required: filter.required,
            input_length,
            input_nullable,
        })
    }

    /// 合成数据准备。独立核对建查找依据与内容加密资格，不代表业务写入。
    pub fn index<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        item: Item<Option<&str>>,
    ) -> Result<Item<Entry>> {
        let encoded = encode_text(item.value, self.nullable, self.max_length)?;
        let binding = self.binding;
        let resource = Resource {
            scope: binding.scope,
            owner: binding.model,
            field: binding.field,
            object: item.object,
            version: item.version,
        };
        let value = Self::entry(keys, subject, binding, resource, &encoded, Usage::Encrypt)?;
        Ok(Item {
            index: item.index,
            object: item.object,
            version: item.version,
            value,
        })
    }

    /// 只处理原请求中实际出现的更新项。两种用途都按写入根逐项核权，
    /// 字段修订和原下标跟随同一个值。持久化时仍须原子维护整批及唯一约束。
    pub fn protect_input<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: &BoundField,
        items: &[Item<Option<&str>>],
    ) -> Result<Vec<Item<Entry>>> {
        let binding = Binding {
            operation: self.writer.ok_or(Error::Rejected)?,
            ..self.binding
        };
        let usage = input.check_input(binding)?;
        input.input_batch(items, |resource, encoded| {
            let lookup = Resource {
                scope: binding.scope,
                ..*resource
            };
            Self::entry(keys, subject, binding, lookup, encoded, usage)
        })
    }

    fn entry<A: Authority>(
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        binding: Binding,
        resource: Resource,
        encoded: &[u8],
        usage: Usage,
    ) -> Result<Entry> {
        let (generation, tag) = keys.index_tag(subject, binding, &resource, encoded)?;
        let content = keys.seal(subject, usage, &content_resource(resource), encoded)?;
        Ok(Entry {
            resource,
            module: binding.module,
            rule: binding.rule,
            generation,
            tag,
            content,
        })
    }

    /// 候选由宿主按真实对象及其字段修订提供。None 仅表示可选条件缺项。
    /// 本次结果先逐项复验，再按对象去重。计数、分页须等所有条件核毕。
    pub fn matching<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
        candidates: &[Item<&Entry>],
    ) -> Result<Option<Vec<Uuid>>> {
        Ok(self
            .verified(keys, subject, input, candidates)?
            .map(|rows| rows.into_iter().map(|row| row.object).collect()))
    }

    /// 仅展示本字段本次实际命中的同一密文。拒绝外部拼装命中清单或替换密文。
    /// 保留每个对象首次出现的原项下标。宿主须先确认候选完整性及其他条件。
    pub fn matching_display<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
        candidates: &[Item<&Entry>],
        output: &BoundField,
    ) -> Result<Option<Vec<Item<Option<String>>>>> {
        output.check_lookup(self.binding)?;
        let Some(verified) = self.verified(keys, subject, input, candidates)? else {
            return Ok(None);
        };
        output.display_verified(keys, subject, &verified).map(Some)
    }

    fn verified<'a, A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
        candidates: &[Item<&'a Entry>],
    ) -> Result<Option<Vec<Item<&'a Protected>>>> {
        let (test, value) = match input {
            Input::Missing if !self.required => return Ok(None),
            Input::Missing => return Err(Error::InvalidInput),
            Input::Null => (Test::IsNull, None),
            Input::Text(text) => (Test::Equal, Some(text)),
        };
        if candidates.len() > MAX_CANDIDATES {
            return Err(Error::InvalidInput);
        }
        let encoded = encode_text(value, self.input_nullable, self.input_length)?;
        let request = Request {
            binding: self.binding,
            test,
        };
        let current = keys.query_tag(subject, request, None, &encoded)?;
        let mut tags = HashMap::from([current]);
        let mut verified = BTreeMap::new();
        for candidate in candidates {
            let entry = candidate.value;
            let resource = entry.resource;
            if resource.scope != self.binding.scope
                || resource.owner != self.binding.model
                || resource.field != self.binding.field
                || entry.rule != self.binding.rule
                || entry.module != self.binding.module
                || resource.object != candidate.object
                || resource.version != candidate.version
            {
                return Err(Error::Rejected);
            }
            let tag = match tags.entry(entry.generation) {
                Slot::Occupied(slot) => slot.into_mut(),
                Slot::Vacant(slot) => slot.insert(
                    keys.query_tag(subject, request, Some(entry.generation), &encoded)?
                        .1,
                ),
            };
            keys.check_candidate(subject, request, &resource, entry.generation)?;
            let mut matched = false;
            if openssl::memcmp::eq(&tag[..], &entry.tag[..]) {
                let content = content_resource(resource);
                let actual =
                    keys.open(subject, Usage::Recheck(request), &content, &entry.content)?;
                let actual = actual.as_ref();
                matched = actual.len() == encoded.len() && openssl::memcmp::eq(actual, &encoded);
            }
            // 双代次可重复命中。所有副本都先核实，不能用首项掩盖另一项冲突。
            let first = verified
                .entry(resource.object)
                .or_insert((candidate, matched));
            if first.0.version != resource.version || first.1 != matched {
                return Err(Error::Rejected);
            }
        }
        Ok(Some(
            verified
                .into_values()
                .filter_map(|(row, matched)| {
                    matched.then_some(Item {
                        index: row.index,
                        object: row.object,
                        version: row.version,
                        value: &row.value.content,
                    })
                })
                .collect(),
        ))
    }
}

fn content_resource(mut resource: Resource) -> Resource {
    resource.scope.purpose = Purpose::Field;
    resource
}
