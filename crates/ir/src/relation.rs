//! 已校验计划内的直接关系。按实际外键区分指向同一父模型的不同角色。
use crate::{ApiPlan, DeleteLock, Field, FieldKind, Model};

#[derive(Clone, Copy, Debug)]
pub struct Relation<'a> {
    pub child: &'a Model,
    pub foreign: &'a Field,
    pub parent: &'a Model,
    pub key: &'a Field,
}

impl ApiPlan {
    /// 按独立给定的永久身份核实关系两端。父表与主键必须来自这条外键的实际目标。
    pub fn relation(
        &self,
        module_id: &str,
        model_id: &str,
        foreign_key_id: &str,
        parent_model_id: &str,
        parent_key_id: &str,
    ) -> Option<Relation<'_>> {
        let relation = self.foreign_relation(module_id, model_id, foreign_key_id)?;
        (relation.parent.id == parent_model_id && relation.key.id == parent_key_id)
            .then_some(relation)
    }

    fn foreign_relation(
        &self,
        module_id: &str,
        model_id: &str,
        foreign_key_id: &str,
    ) -> Option<Relation<'_>> {
        let child = self.model_by_id(module_id, model_id)?;
        let foreign = child.fields.iter().find(|f| f.id == foreign_key_id)?;
        if foreign.nullable {
            return None;
        }
        self.display_relation(child, foreign)
    }

    // 展示可沿可空外键解析目标。锁和整组保护仍须经过上面的非空检查。
    pub(super) fn display_relation<'a>(
        &'a self,
        child: &'a Model,
        foreign: &'a Field,
    ) -> Option<Relation<'a>> {
        if foreign.kind != FieldKind::Reference {
            return None;
        }
        let target = foreign.references.as_ref()?;
        let parent = self
            .models
            .iter()
            .find(|m| m.module_id == child.module_id && m.name == *target)?;
        let mut keys = parent
            .fields
            .iter()
            .filter(|f| f.kind == FieldKind::PrimaryKey);
        let key = keys.next()?;
        if key.nullable || keys.next().is_some() {
            return None;
        }
        Some(Relation {
            child,
            foreign,
            parent,
            key,
        })
    }
}

impl<'a> Relation<'a> {
    /// 从删除使用的原列找回计划中的实际关系。锁身份、模式和授权由调用方另核。
    pub fn resolve(plan: &'a ApiPlan, child: &Model, lock: &DeleteLock) -> Option<Self> {
        if child.name != lock.foreign_key.model {
            return None;
        }
        let foreign = child
            .fields
            .iter()
            .find(|f| f.name == lock.foreign_key.field)?;
        let relation = plan.foreign_relation(&child.module_id, &child.id, &foreign.id)?;
        relation.matches_lock(lock).then_some(relation)
    }

    /// 仅在同一计划中，将锁的直接列绑定与已按身份核实的角色对照。
    pub fn matches_lock(&self, lock: &DeleteLock) -> bool {
        !self.foreign.nullable
            && lock.foreign_key.via.is_none()
            && lock.foreign_key.model == self.child.name
            && lock.foreign_key.field == self.foreign.name
            && lock.input == self.foreign.name
            && lock.key.via.is_none()
            && lock.key.model == self.parent.name
            && lock.key.field == self.key.name
    }
}
