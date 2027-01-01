//! 只供受控数据库适配器使用。查找代次由独占装配固定，字段修订来自同一行。
use super::{
    Authority, BoundLookup, Entry, EphemeralKeys, Error, Input, Item, Request, Resource, Result,
    Tag, Test, Usage, content_resource, encode_text,
};
use crate::security::{Protected, fields::BoundField, provider::Sealed};
use std::num::NonZeroU64;
use uuid::Uuid;
use zeroize::Zeroizing;

const HEADER: usize = 16 + 12 + 16;

// 固定格式依次为内容代次、随机数、认证标签和密文。查找依据单独存放用于等值筛选。
impl Entry {
    pub(crate) fn stored(&self, generation: Uuid) -> Result<(Vec<u8>, Vec<u8>)> {
        if self.generation != generation {
            return Err(Error::Rejected);
        }
        Ok((self.content.stored(), self.tag.to_vec()))
    }
}

impl Protected {
    fn stored(&self) -> Vec<u8> {
        let sealed = &self.sealed;
        let mut bytes = Vec::with_capacity(HEADER + sealed.ciphertext.len());
        bytes.extend_from_slice(self.generation.as_bytes());
        bytes.extend_from_slice(&sealed.nonce);
        bytes.extend_from_slice(&sealed.tag);
        bytes.extend_from_slice(&sealed.ciphertext);
        bytes
    }
}

pub(crate) struct Condition {
    pub(super) request: Request,
    pub(super) encoded: Zeroizing<Vec<u8>>,
    pub(crate) generation: Uuid,
    pub(crate) tag: Tag,
}

pub(crate) struct StoredPair {
    pub(crate) data: Vec<u8>,
    pub(crate) old_tag: Vec<u8>,
    pub(crate) new_tag: Vec<u8>,
}

impl BoundLookup {
    pub(crate) fn condition<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
    ) -> Result<Option<Condition>> {
        self.condition_for(keys, subject, input, None)
    }

    pub(crate) fn condition_at<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
        generation: Uuid,
    ) -> Result<Option<Condition>> {
        self.condition_for(keys, subject, input, Some(generation))
    }

    fn condition_for<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: Input<'_>,
        generation: Option<Uuid>,
    ) -> Result<Option<Condition>> {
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
        let (current, tag) = keys.query_tag(subject, request, generation, &encoded)?;
        Ok(Some(Condition {
            request,
            encoded,
            generation: current,
            tag,
        }))
    }

    /// 对同一份规范输入只封装一次，两代查找依据各自核对写入根的权限。
    pub(crate) fn protect_input_pair<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        input: &BoundField,
        items: &[Item<Option<&str>>],
        generations: (Uuid, Uuid),
    ) -> Result<Vec<Item<StoredPair>>> {
        let binding = super::Binding {
            operation: self.writer.ok_or(Error::Rejected)?,
            ..self.binding
        };
        let usage = input.check_input(binding)?;
        input.input_batch(items, |resource, encoded| {
            let lookup = Resource {
                scope: binding.scope,
                ..*resource
            };
            let (old, new) = keys.index_pair(subject, binding, &lookup, encoded, generations)?;
            let content = keys.seal(subject, usage, resource, encoded)?;
            Ok(StoredPair {
                data: content.stored(),
                old_tag: old.to_vec(),
                new_tag: new.to_vec(),
            })
        })
    }

    /// 始终从原字段封装复核旧代。已有的新依据必须完全相符，禁止用重建掩盖差异。
    pub(crate) fn reindex<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        service: Uuid,
        row: &Item<Protected>,
        generations: (Uuid, Uuid),
        old_tag: &[u8],
        new_tag: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>> {
        let resource = self.resource(row);
        let content = content_resource(resource);
        let value = keys.open(service, Usage::Reindex, &content, &row.value)?;
        let (old, new) = keys.index_pair(
            service,
            self.binding,
            &resource,
            value.as_ref(),
            generations,
        )?;
        check_tag(old_tag, &old)?;
        if let Some(stored) = new_tag {
            check_tag(stored, &new)?;
            Ok(None)
        } else {
            Ok(Some(new.to_vec()))
        }
    }

    pub(crate) fn restore(
        &self,
        object: Uuid,
        version: NonZeroU64,
        bytes: &[u8],
    ) -> Result<Item<Protected>> {
        if !(HEADER + 1..=HEADER + 1 + 4 * self.max_length as usize).contains(&bytes.len()) {
            return Err(Error::Rejected);
        }
        let generation = Uuid::from_slice(&bytes[..16]).map_err(|_| Error::Rejected)?;
        let sealed = Sealed {
            nonce: bytes[16..28].try_into().map_err(|_| Error::Rejected)?,
            tag: bytes[28..HEADER].try_into().map_err(|_| Error::Rejected)?,
            ciphertext: bytes[HEADER..].to_vec(),
        };
        Ok(Item {
            index: 0,
            object,
            version,
            value: Protected { generation, sealed },
        })
    }

    fn resource(&self, row: &Item<Protected>) -> Resource {
        Resource {
            scope: self.binding.scope,
            owner: self.binding.model,
            field: self.binding.field,
            object: row.object,
            version: row.version,
        }
    }

    /// 逐字段验证原封装与查找依据。只将新封装交回存储，空值也有自己的封装。
    pub(crate) fn reprotect<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        row: &Item<Protected>,
        (previous, current): (Uuid, Uuid),
        (generation, tag): (Uuid, &[u8]),
    ) -> Result<Option<Vec<u8>>> {
        let binding = self.binding;
        let resource = self.resource(row);
        let content = content_resource(resource);
        if row.value.generation != previous && row.value.generation != current {
            return Err(Error::Rejected);
        }
        let value = keys.open(subject, Usage::Reprotect, &content, &row.value)?;
        let (active, expected) = keys.index_tag(subject, binding, &resource, value.as_ref())?;
        if active != generation {
            return Err(Error::Rejected);
        }
        check_tag(tag, &expected)?;
        if row.value.generation == current {
            return Ok(None);
        }
        let new = keys.seal(subject, Usage::Reprotect, &content, value.as_ref())?;
        if new.generation != current {
            return Err(Error::Rejected);
        }
        Ok(Some(new.stored()))
    }

    pub(crate) fn display<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        output: &BoundField,
        row: &Item<Protected>,
    ) -> Result<Option<String>> {
        output.check_lookup(self.binding)?;
        let item = Item {
            index: row.index,
            object: row.object,
            version: row.version,
            value: &row.value,
        };
        output
            .display_verified(keys, subject, &[item])?
            .pop()
            .map(|v| v.value)
            .ok_or(Error::Rejected)
    }
}

fn check_tag(stored: &[u8], expected: &Tag) -> Result<()> {
    if stored.len() != expected.len() || !openssl::memcmp::eq(stored, &expected[..]) {
        return Err(Error::Rejected);
    }
    Ok(())
}

impl Condition {
    // SQL 只给候选。按本次真实对象核权、认证原列并比较，之后才能统计和展示。
    pub(crate) fn matches<A: Authority>(
        &self,
        keys: &EphemeralKeys<A>,
        subject: Uuid,
        row: &Item<Protected>,
    ) -> Result<bool> {
        let b = self.request.binding;
        let resource = Resource {
            scope: b.scope,
            owner: b.model,
            object: row.object,
            field: b.field,
            version: row.version,
        };
        keys.check_candidate(subject, self.request, &resource, self.generation)?;
        let content = content_resource(resource);
        let actual = keys.open(subject, Usage::Recheck(self.request), &content, &row.value)?;
        let actual = actual.as_ref();
        Ok(actual.len() == self.encoded.len() && openssl::memcmp::eq(actual, &self.encoded))
    }
}
