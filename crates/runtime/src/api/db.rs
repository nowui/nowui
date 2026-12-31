use deadpool_postgres::{Manager, Object, Pool, Runtime};
use nowui_ir::{Field, FieldKind};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use tokio_postgres::{
    Config, NoTls,
    types::{ToSql, Type},
};

use super::{Error, Result};

pub const CONNECTIONS: usize = 4;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Database {
    port: u16,
    name: String,
    user: String,
    password: String,
    schema: String,
}

impl Database {
    pub(super) fn pool(self) -> Result<Pool> {
        if !self.schema.starts_with("nu_")
            || self.schema.len() > 63
            || !self
                .schema
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        {
            return Err(Error::Plan);
        }
        let mut config = Config::new();
        config.host("127.0.0.1").port(self.port).user(self.user).password(self.password)
            .dbname(self.name).connect_timeout(Duration::from_secs(3))
            .options(format!("-c search_path={} -c statement_timeout=5000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=6000", self.schema));
        Pool::builder(Manager::new(config, NoTls))
            .max_size(CONNECTIONS)
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(Duration::from_millis(200)))
            .create_timeout(Some(Duration::from_secs(4)))
            .build()
            .map_err(|_| Error::Plan)
    }
}

// 只有明确结束的连接才归池。中途取消或事务清理失败时直接弃用。
pub struct Lease(Option<Object>);

impl Lease {
    pub async fn acquire(pool: &Pool) -> Result<Self> {
        let client = pool.get().await.map_err(|_| Error::Busy)?;
        Ok(Self(Some(client)))
    }
    pub fn client(&mut self) -> &mut Object {
        self.0.as_mut().expect("连接仍在使用")
    }
    pub fn release(mut self) {
        drop(self.0.take());
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(client) = self.0.take() {
            drop(Object::take(client));
        }
    }
}

type Parameter = dyn ToSql + Send + Sync;
#[derive(Default)]
pub struct Bindings(Vec<(Box<Parameter>, Type)>);

impl Bindings {
    pub fn push(&mut self, value: impl ToSql + Send + Sync + 'static, kind: Type) -> String {
        self.0.push((Box::new(value), kind));
        format!("${}", self.0.len())
    }

    pub fn array(&mut self, field: &Field, values: &[&Value]) -> Result<String> {
        Ok(match field.kind {
            FieldKind::PrimaryKey | FieldKind::Reference => {
                let ids = values
                    .iter()
                    .map(|v| super::input::key(v.as_str().ok_or(Error::Input)?))
                    .collect::<Result<Vec<_>>>()?;
                self.push(ids, Type::UUID_ARRAY)
            }
            FieldKind::Integer | FieldKind::Version => self.push(
                values.iter().map(|v| v.as_i64()).collect::<Vec<_>>(),
                Type::INT8_ARRAY,
            ),
            FieldKind::Boolean => self.push(
                values.iter().map(|v| v.as_bool()).collect::<Vec<_>>(),
                Type::BOOL_ARRAY,
            ),
            _ => self.push(
                values
                    .iter()
                    .map(|v| v.as_str().map(str::to_owned))
                    .collect::<Vec<_>>(),
                Type::TEXT_ARRAY,
            ),
        })
    }

    pub fn params(&self) -> Vec<(&(dyn ToSql + Sync), Type)> {
        self.0
            .iter()
            .map(|(v, t)| (v.as_ref() as &(dyn ToSql + Sync), t.clone()))
            .collect()
    }
}
