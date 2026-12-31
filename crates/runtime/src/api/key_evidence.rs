//! 只把目录中的实际键列映射回部署时的字段。表或列被重建时不能按同名补认身份。
use super::keys::{Keys, PartialUnique};
use nowui_ir::{Field, FieldKind, Model};
use serde_json::Value;
use std::collections::BTreeSet;

struct Catalog<'a> {
    model: &'a Model,
    deployed: &'a Value,
    actual: &'a Value,
}

impl Catalog<'_> {
    fn field(&self, name: &Value) -> Option<&Field> {
        let column = name.as_str()?;
        let field = self.model.fields.iter().find(|f| f.column == column)?;
        let before = &self.deployed["columns"][column];
        let after = &self.actual["columns"][column];
        if before["position"].is_null()
            || before["position"] != after["position"]
            || before["type"] != after["type"]
            || before["collation"] != after["collation"]
            || before["required"] != after["required"]
        {
            return None;
        }
        Some(field)
    }

    fn members(&self, columns: &Value) -> Option<Vec<String>> {
        let mut ids = Vec::new();
        for column in columns.as_array()? {
            let field = self.field(column)?;
            if field.nullable || field.kind == FieldKind::Version {
                return None;
            }
            ids.push(field.id.clone());
        }
        (!ids.is_empty()).then_some(ids)
    }

    fn groups(&self, name: &str) -> Option<BTreeSet<Vec<String>>> {
        self.actual[name]
            .as_array()?
            .iter()
            .map(|group| self.members(group))
            .collect()
    }

    fn partial_unique(&self) -> Option<BTreeSet<PartialUnique>> {
        let mut result = BTreeSet::new();
        for group in self.actual["partialUniqueKeys"].as_array()? {
            let condition = self.field(&group["nullColumn"])?;
            if !condition.nullable || condition.kind == FieldKind::Version {
                return None;
            }
            let ids = self.members(&group["fields"])?;
            result.insert(PartialUnique::is_null(ids, condition.id.clone()));
        }
        Some(result)
    }
}

impl Keys {
    pub fn observed(model: &Model, deployed: &Value, actual: &Value) -> Self {
        if deployed["oid"].is_null()
            || actual["oid"] != deployed["oid"]
            || actual["kind"] != "r"
            || actual["partition"] != false
        {
            return Self::default();
        }
        let catalog = Catalog {
            model,
            deployed,
            actual,
        };
        Self {
            unique: catalog.groups("uniqueKeys"),
            indexes: catalog.groups("indexKeys"),
            partial_unique: catalog.partial_unique(),
        }
    }
}
