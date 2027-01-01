//! 受信宿主的进程内原值等值核对。仅处理已提供的候选，不证明范围完整或库内唯一。
//! 不进行大小写折叠、修剪或 Unicode 规范化。规则版本变化须单独重新核准。
use super::{
    Authority, EphemeralKeys, Error, Protected, Purpose, Resource, Result, Scope, Usage,
    fields::{Item, encode_text},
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

pub struct BoundLookup {
    binding: Binding,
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
        Ok(Self {
            binding,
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
        let (generation, tag) = keys.index_tag(subject, binding, &resource, &encoded)?;
        let content = keys.encrypt(subject, &content_resource(resource), &encoded)?;
        Ok(Item {
            index: item.index,
            object: item.object,
            version: item.version,
            value: Entry {
                resource,
                module: binding.module,
                rule: binding.rule,
                generation,
                tag,
                content,
            },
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
        let (test, value) = match input {
            Input::Missing if !self.required => return Ok(None),
            Input::Missing => return Err(Error::InvalidInput),
            Input::Null => (Test::IsNull, None),
            Input::Text(text) => (Test::Equal, Some(text)),
        };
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
            let observation = (candidate.version, matched);
            if let Some(previous) = verified.insert(candidate.object, observation)
                && previous != observation
            {
                return Err(Error::Rejected);
            }
        }
        Ok(Some(
            verified
                .into_iter()
                .filter_map(|(id, (_, matched))| matched.then_some(id))
                .collect(),
        ))
    }
}

fn content_resource(mut resource: Resource) -> Resource {
    resource.scope.purpose = Purpose::Field;
    resource
}
