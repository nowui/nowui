use super::{
    Authority, Error, Purpose, Resource, Result, Scope, Usage,
    lookup::{Binding, Request, Tag},
    provider::{LookupKey, OpenSslProvider, ProtectionKey, Sealed, SigningKey, VerificationKey},
};
use std::collections::HashMap;
use uuid::Uuid;

/// 只能交给原进程中的提供方核验，不导出中间材料。
pub struct Protected {
    pub(super) generation: Uuid,
    pub(super) sealed: Sealed,
}

pub struct Signature {
    generation: Uuid,
    bytes: Vec<u8>,
}

enum Material {
    Field(ProtectionKey),
    Lookup(LookupKey),
    Signing {
        signer: Option<SigningKey>,
        verifier: VerificationKey,
    },
}

struct Key {
    material: Material,
    revoked: bool,
}

struct Versions {
    current: Uuid,
    pending_lookup: Option<Uuid>,
    keys: HashMap<Uuid, Key>,
}

/// 宿主独占管理权限。请求可共享借用，但无法选用写入代次或修改授权来源。
pub struct EphemeralKeys<A> {
    provider: OpenSslProvider,
    authority: A,
    scopes: HashMap<Scope, Versions>,
}

impl<A: Authority> EphemeralKeys<A> {
    pub fn new(authority: A) -> Result<Self> {
        Ok(Self {
            provider: OpenSslProvider::new()?,
            authority,
            scopes: HashMap::new(),
        })
    }

    /// 首次启用传 None，轮换须指明预期旧代次。先准备新材料，成功后才切换。
    pub fn activate(&mut self, scope: Scope, expected: Option<Uuid>) -> Result<Uuid> {
        if scope.environment.is_nil() || scope.domain.is_nil() {
            return Err(Error::InvalidInput);
        }
        let existing = self.scopes.get(&scope);
        if existing.map(|s| s.current) != expected
            || existing.is_some_and(|s| s.pending_lookup.is_some())
        {
            return Err(Error::Rejected);
        }
        let generation = new_generation()?;
        let material = match scope.purpose {
            Purpose::Lookup => Material::Lookup(self.provider.generate_lookup_key()?),
            Purpose::Field => Material::Field(self.provider.generate_protection_key()?),
            Purpose::Signing => {
                let (signer, verifier) = self.provider.generate_signing_pair()?;
                Material::Signing {
                    signer: Some(signer),
                    verifier,
                }
            }
        };
        let versions = self.scopes.entry(scope).or_insert_with(|| Versions {
            current: generation,
            pending_lookup: None,
            keys: HashMap::new(),
        });
        if versions.keys.contains_key(&generation) {
            return Err(Error::Unavailable);
        }
        if let Some(old) = versions.keys.get_mut(&versions.current)
            && let Material::Signing { signer, .. } = &mut old.material
        {
            // 历史验签仅需要公钥。
            *signer = None;
        }
        versions.keys.insert(
            generation,
            Key {
                material,
                revoked: false,
            },
        );
        versions.current = generation;
        Ok(generation)
    }

    /// 双写期间保持旧代完整。由存储适配器在独占装配中选择已核实的读取代次。
    pub(crate) fn begin_lookup(&mut self, scope: Scope, previous: Uuid) -> Result<Uuid> {
        let versions = self.scopes.get_mut(&scope).ok_or(Error::Rejected)?;
        if scope.purpose != Purpose::Lookup
            || versions.current != previous
            || versions.pending_lookup.is_some()
            || !versions.active(previous)
        {
            return Err(Error::Rejected);
        }
        let next = new_generation()?;
        if versions.keys.contains_key(&next) {
            return Err(Error::Unavailable);
        }
        let material = Material::Lookup(self.provider.generate_lookup_key()?);
        versions.keys.insert(
            next,
            Key {
                material,
                revoked: false,
            },
        );
        versions.pending_lookup = Some(next);
        Ok(next)
    }

    /// 依赖与存量由调用方独立核准。撤销旧代的使用权，保留单独的退役流程。
    pub(crate) fn finish_lookup(&mut self, scope: Scope, previous: Uuid, next: Uuid) -> Result<()> {
        let versions = self.scopes.get_mut(&scope).ok_or(Error::Rejected)?;
        if scope.purpose != Purpose::Lookup
            || versions.current != previous
            || versions.pending_lookup != Some(next)
            || !versions.active(next)
            || !versions.active(previous)
        {
            return Err(Error::Rejected);
        }
        versions
            .keys
            .get_mut(&previous)
            .ok_or(Error::Rejected)?
            .revoked = true;
        versions.current = next;
        versions.pending_lookup = None;
        Ok(())
    }

    /// 撤销后立即停用，保留历史材料供依赖核对。不可回退到上一代。
    pub fn revoke(&mut self, scope: Scope, generation: Uuid) -> Result<()> {
        let key = self
            .scopes
            .get_mut(&scope)
            .and_then(|s| s.keys.get_mut(&generation))
            .ok_or(Error::Rejected)?;
        key.revoked = true;
        Ok(())
    }

    pub fn retire(&mut self, scope: Scope, generation: Uuid) -> Result<()> {
        let versions = self.scopes.get_mut(&scope).ok_or(Error::Rejected)?;
        if versions.current == generation
            || versions.pending_lookup == Some(generation)
            || !versions.keys.contains_key(&generation)
        {
            return Err(Error::Rejected);
        }
        self.authority.authorize_retirement(scope, generation)?;
        versions.keys.remove(&generation);
        Ok(())
    }

    fn resolve(
        &self,
        subject: Uuid,
        usage: Usage,
        resource: &Resource,
        prior: Option<Uuid>,
    ) -> Result<(Uuid, &Material)> {
        if subject.is_nil()
            || resource.owner.is_nil()
            || resource.object.is_nil()
            || resource.field.is_nil()
        {
            return Err(Error::InvalidInput);
        }
        let versions = self.scopes.get(&resource.scope).ok_or(Error::Rejected)?;
        let generation = match (resource.scope.purpose, usage, prior) {
            (Purpose::Lookup, Usage::Index(_), None) if versions.pending_lookup.is_none() => {
                versions.current
            }
            (Purpose::Lookup, Usage::Index(_), Some(id))
                if versions.pending_lookup.is_some()
                    && (id == versions.current || Some(id) == versions.pending_lookup) =>
            {
                id
            }
            (
                Purpose::Field,
                Usage::Encrypt | Usage::Reprotect | Usage::ProtectInput { .. },
                None,
            )
            | (Purpose::Signing, Usage::Sign, None) => versions.current,
            (Purpose::Lookup, Usage::Lookup(_), Some(id))
            | (
                Purpose::Field,
                Usage::Decrypt
                | Usage::Reprotect
                | Usage::Reindex
                | Usage::Mask { .. }
                | Usage::Recheck(_),
                Some(id),
            )
            | (Purpose::Signing, Usage::Verify, Some(id)) => id,
            _ => return Err(Error::Rejected),
        };
        let key = versions.keys.get(&generation).ok_or(Error::Rejected)?;
        if key.revoked {
            return Err(Error::Rejected);
        }
        self.authority
            .authorize(subject, usage, resource, generation)?;
        Ok((generation, &key.material))
    }

    pub(super) fn index_tag(
        &self,
        subject: Uuid,
        binding: Binding,
        resource: &Resource,
        encoded: &[u8],
    ) -> Result<(Uuid, Tag)> {
        self.index_for(subject, binding, resource, encoded, None)
    }

    pub(super) fn index_pair(
        &self,
        subject: Uuid,
        binding: Binding,
        resource: &Resource,
        encoded: &[u8],
        (previous, next): (Uuid, Uuid),
    ) -> Result<(Tag, Tag)> {
        let versions = self.scopes.get(&resource.scope).ok_or(Error::Rejected)?;
        if versions.current != previous || versions.pending_lookup != Some(next) {
            return Err(Error::Rejected);
        }
        let tag = |id| {
            self.index_for(subject, binding, resource, encoded, Some(id))
                .map(|(_, tag)| tag)
        };
        Ok((tag(previous)?, tag(next)?))
    }

    fn index_for(
        &self,
        subject: Uuid,
        binding: Binding,
        resource: &Resource,
        encoded: &[u8],
        generation: Option<Uuid>,
    ) -> Result<(Uuid, Tag)> {
        let (generation, Material::Lookup(key)) =
            self.resolve(subject, Usage::Index(binding), resource, generation)?
        else {
            return Err(Error::Rejected);
        };
        Ok((
            generation,
            self.provider
                .lookup(key, &binding.context(generation), encoded)?,
        ))
    }

    pub(super) fn query_tag(
        &self,
        subject: Uuid,
        request: Request,
        prior: Option<Uuid>,
        encoded: &[u8],
    ) -> Result<(Uuid, Tag)> {
        let versions = self
            .scopes
            .get(&request.binding.scope)
            .ok_or(Error::Rejected)?;
        let generation = prior.unwrap_or(versions.current);
        let Some(Key {
            material: Material::Lookup(key),
            revoked: false,
        }) = versions.keys.get(&generation)
        else {
            return Err(Error::Rejected);
        };
        if subject.is_nil() {
            return Err(Error::InvalidInput);
        }
        self.authority
            .authorize_lookup(subject, &request, generation)?;
        Ok((
            generation,
            self.provider
                .lookup(key, &request.binding.context(generation), encoded)?,
        ))
    }

    pub(super) fn check_candidate(
        &self,
        subject: Uuid,
        request: Request,
        resource: &Resource,
        generation: Uuid,
    ) -> Result<()> {
        self.resolve(subject, Usage::Lookup(request), resource, Some(generation))?;
        Ok(())
    }

    pub fn encrypt(&self, subject: Uuid, resource: &Resource, bytes: &[u8]) -> Result<Protected> {
        self.seal(subject, Usage::Encrypt, resource, bytes)
    }

    pub(super) fn seal(
        &self,
        subject: Uuid,
        usage: Usage,
        resource: &Resource,
        bytes: &[u8],
    ) -> Result<Protected> {
        let (generation, Material::Field(key)) = self.resolve(subject, usage, resource, None)?
        else {
            return Err(Error::Rejected);
        };
        let sealed = self
            .provider
            .seal(key, &context(resource, generation), bytes)?;
        Ok(Protected { generation, sealed })
    }

    pub fn decrypt(
        &self,
        subject: Uuid,
        resource: &Resource,
        value: &Protected,
    ) -> Result<impl AsRef<[u8]>> {
        self.open(subject, Usage::Decrypt, resource, value)
    }

    pub(super) fn open(
        &self,
        subject: Uuid,
        usage: Usage,
        resource: &Resource,
        value: &Protected,
    ) -> Result<impl AsRef<[u8]>> {
        let (generation, Material::Field(key)) =
            self.resolve(subject, usage, resource, Some(value.generation))?
        else {
            return Err(Error::Rejected);
        };
        self.provider
            .open(key, &context(resource, generation), &value.sealed)
    }

    pub fn sign(&self, subject: Uuid, resource: &Resource, message: &[u8]) -> Result<Signature> {
        let (
            generation,
            Material::Signing {
                signer: Some(key), ..
            },
        ) = self.resolve(subject, Usage::Sign, resource, None)?
        else {
            return Err(Error::Rejected);
        };
        let bytes = self
            .provider
            .sign(key, &context(resource, generation), message)?;
        Ok(Signature { generation, bytes })
    }

    pub fn verify(
        &self,
        subject: Uuid,
        resource: &Resource,
        message: &[u8],
        signature: &Signature,
    ) -> Result<()> {
        let (generation, Material::Signing { verifier, .. }) =
            self.resolve(subject, Usage::Verify, resource, Some(signature.generation))?
        else {
            return Err(Error::Rejected);
        };
        self.provider.verify(
            verifier,
            &context(resource, generation),
            message,
            &signature.bytes,
        )
    }

    /// 只核对内容摘要，不提供发送者身份或口令验证。
    pub fn digest(&self, bytes: &[u8]) -> Result<[u8; 32]> {
        self.provider.digest(bytes)
    }
}

// 固定宽度，不含操作者，允许另一名独立获准的主体读取同一版本。
impl Versions {
    fn active(&self, generation: Uuid) -> bool {
        self.keys.get(&generation).is_some_and(|key| !key.revoked)
    }
}

fn new_generation() -> Result<Uuid> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| Error::Unavailable)?;
    Ok(uuid::Builder::from_random_bytes(random).into_uuid())
}

fn context(resource: &Resource, generation: Uuid) -> Vec<u8> {
    let scope = resource.scope;
    let mut bytes = Vec::with_capacity(1 + 6 * 16 + 8);
    bytes.push(match scope.purpose {
        Purpose::Field => 1,
        Purpose::Signing => 2,
        Purpose::Lookup => 3,
    });
    for id in [
        scope.environment,
        scope.domain,
        resource.owner,
        resource.object,
        resource.field,
        generation,
    ] {
        bytes.extend_from_slice(id.as_bytes());
    }
    bytes.extend_from_slice(&resource.version.get().to_be_bytes());
    bytes
}
