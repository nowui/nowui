use deadpool_postgres::{Hook, HookError, Manager, Object, Pool, Runtime};
use nowui_ir::{Field, FieldKind};
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio_postgres::{
    Config, NoTls,
    types::{ToSql, Type},
};

use super::{Error, Result, calendar, input};
#[cfg(feature = "security-openssl")]
use crate::security::transport::{Endpoint, policy::Scope, postgres::Connector};

// 同一根事务内的创建和各列组更新共用数据库事务时间。
pub(super) const TRANSACTION_TIME: &str = "CURRENT_TIMESTAMP(6)";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Database {
    port: u16,
    name: String,
    user: String,
    #[cfg(feature = "security-openssl")]
    #[serde(skip)]
    transport: Option<Connector>,
    password: String,
    schema: String,
}

pub(super) struct Target {
    port: u16,
    pub schema: String,
    name: String,
    pub user: String,
    #[cfg(feature = "security-openssl")]
    transport: Option<Connector>,
    observed: OnceLock<String>,
    changed: AtomicBool,
}

impl Target {
    pub fn changed(&self) -> bool {
        #[cfg(feature = "security-openssl")]
        if self.transport.as_ref().is_some_and(|tls| !tls.active()) {
            return true;
        }
        self.changed.load(Ordering::Acquire)
    }

    // 一旦任一物理连接见到另一目标或不安全的环境，旧池不能自动改认新节点。
    fn accept(&self, identity: String, valid: bool) -> Result<String> {
        if !valid || self.observed.get_or_init(|| identity.clone()) != &identity {
            self.changed.store(true, Ordering::Release);
        }
        if self.changed() {
            return Err(Error::Protection);
        }
        Ok(identity)
    }

    pub async fn verify(&self, client: &tokio_postgres::Client) -> Result<String> {
        if self.changed() {
            return Err(Error::Protection);
        }
        let row = client
            .query_opt(
                include_str!("environment.sql"),
                &[&self.schema, &self.name, &self.user],
            )
            .await?;
        let Some(row) = row else {
            self.changed.store(true, Ordering::Release);
            return Err(Error::Protection);
        };
        self.accept(row.try_get(0)?, row.try_get(1)?)
    }

    // 初始化仍要求真正空的命名空间。迁移只复用所有权检查，另核受锁的部署。
    pub(super) async fn verify_owner(
        &self,
        client: &tokio_postgres::Client,
        owner: &str,
    ) -> Result<()> {
        self.verify_owner_target(client, owner, true).await
    }

    pub(super) async fn verify_owner_target(
        &self,
        client: &tokio_postgres::Client,
        owner: &str,
        require_empty: bool,
    ) -> Result<()> {
        let observed = self.observed()?;
        let row = client
            .query_one(
                include_str!("environment.sql"),
                &[&self.schema, &self.name, &self.user],
            )
            .await?;
        let allowed = client
            .query_opt(
                "SELECT FROM pg_catalog.pg_namespace n
             WHERE n.nspname = $1 AND current_schema() = n.nspname
               AND current_database() = $3 AND current_user = $4
               AND current_user = session_user
               AND n.nspowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
               AND pg_my_temp_schema() = 0
               AND EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = $2
                   AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolreplication))
               AND NOT has_schema_privilege($2::name, n.oid, 'CREATE')
               AND NOT pg_has_role($2::name, n.nspowner, 'MEMBER')
               AND NOT EXISTS (SELECT FROM aclexplode(n.nspacl) a
                   WHERE a.grantee <> n.nspowner AND a.privilege_type = 'CREATE')
               AND (NOT $5::boolean OR (
                   NOT EXISTS (SELECT FROM pg_catalog.pg_depend
                       WHERE refclassid = 'pg_namespace'::regclass AND refobjid = n.oid)
                   AND NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE relnamespace = n.oid)
                   AND NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace = n.oid)
                   AND NOT EXISTS (SELECT FROM pg_catalog.pg_type WHERE typnamespace = n.oid)))",
                &[&self.schema, &self.user, &self.name, &owner, &require_empty],
            )
            .await?;
        if self.changed() || row.try_get::<_, &str>(0)? != observed || allowed.is_none() {
            return Err(Error::Protection);
        }
        Ok(())
    }

    pub(super) fn observed(&self) -> Result<&str> {
        self.observed
            .get()
            .map(String::as_str)
            .ok_or(Error::Protection)
    }
}

// 所有者客户端被丢弃时，驱动可能还在关闭连接。必须等驱动结束才归还名额。
fn drive(connection: impl Future + Send + 'static, slot: tokio::sync::OwnedSemaphorePermit) {
    tokio::spawn(async move {
        let _slot = slot;
        let _ = connection.await;
    });
}

impl Database {
    /// 仅由可信宿主在创建执行器前绑定，业务配置不能传入端点或改变目的地。
    #[cfg(feature = "security-openssl")]
    pub fn with_tls(mut self, endpoint: Arc<Endpoint>, scope: Scope) -> Result<Self> {
        if self.transport.is_some() {
            return Err(Error::Protection);
        }
        self.transport = Some(Connector::new(endpoint, scope).map_err(|_| Error::Protection)?);
        Ok(self)
    }

    fn secure_config(&self) -> Result<Option<Config>> {
        #[cfg(feature = "security-openssl")]
        if let Some(tls) = &self.transport {
            return tls.config().map(Some).map_err(|_| Error::Protection);
        }
        Ok(None)
    }

    fn config(&self) -> Result<Config> {
        if !self.schema.starts_with("nu_")
            || self.schema.len() > 63
            || !self
                .schema
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        {
            return Err(Error::Plan);
        }
        let mut config = if let Some(tls) = self.secure_config()? {
            tls
        } else {
            let mut local = Config::new();
            local.host("127.0.0.1");
            local
        };
        config.port(self.port).user(&self.user).password(&self.password)
            .dbname(&self.name).connect_timeout(Duration::from_secs(3))
            .options(format!("-c search_path={} -c statement_timeout=5000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=6000", self.schema));
        Ok(config)
    }

    // 独立所有者连接绝不进入服务连接池。
    pub(super) async fn owner(&self, target: &Target) -> Result<tokio_postgres::Client> {
        if !self.owner_for(target) {
            return Err(Error::Plan);
        }
        let slot = super::capacity::process().connections(1)?;
        #[cfg(feature = "security-openssl")]
        if let Some(tls) = &self.transport {
            let (client, connection) = self.config()?.connect(tls.clone()).await?;
            drive(connection, slot);
            return Ok(client);
        }
        let (client, connection) = self.config()?.connect(NoTls).await?;
        drive(connection, slot);
        Ok(client)
    }

    fn owner_for(&self, target: &Target) -> bool {
        #[cfg(feature = "security-openssl")]
        match (&self.transport, &target.transport) {
            (None, None) => (),
            (Some(owner), Some(service))
                if owner.active() && service.active() && owner.same_server(service) => {}
            _ => return false,
        }
        self.port == target.port
            && self.name == target.name
            && self.schema == target.schema
            && self.user != target.user
    }

    pub(super) fn user(&self) -> &str {
        &self.user
    }

    pub(super) fn pool(self) -> Result<(Pool, Arc<Target>)> {
        let size = super::capacity::process().pool_size.ok_or(Error::Plan)?;
        self.open_pool(size)
    }

    pub(super) fn background_pool(self) -> Result<(Pool, Arc<Target>)> {
        self.open_pool(super::capacity::process().background_size)
    }

    fn open_pool(self, size: u32) -> Result<(Pool, Arc<Target>)> {
        let config = self.config()?;
        let target = Arc::new(Target {
            #[cfg(feature = "security-openssl")]
            transport: self.transport.clone(),
            port: self.port,
            schema: self.schema,
            name: self.name,
            user: self.user,
            observed: OnceLock::new(),
            changed: AtomicBool::new(false),
        });
        let check = target.clone();
        #[cfg(feature = "security-openssl")]
        let manager = match self.transport {
            Some(tls) => Manager::new(config, tls),
            None => Manager::new(config, NoTls),
        };
        #[cfg(not(feature = "security-openssl"))]
        let manager = Manager::new(config, NoTls);
        let capacity = super::capacity::process();
        let allocation = capacity.connections(size)?;
        let pool = Pool::builder(manager)
            .max_size(size as usize)
            .post_create(Hook::async_fn(move |connection, _| {
                // 所有克隆共享同一池和这一份配额，空闲连接仍占名额。
                let _keep = &allocation;
                let target = check.clone();
                Box::pin(async move {
                    target
                        .verify(connection)
                        .await
                        .map(|_| ())
                        .map_err(|_| HookError::message("连接环境无法确认"))
                })
            }))
            .runtime(Runtime::Tokio1)
            .wait_timeout(Some(Duration::from_millis(200)))
            .create_timeout(Some(Duration::from_secs(4)))
            .build()
            .map_err(|_| Error::Plan)?;
        Ok((pool, target))
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    wait_micros: u128,
    held_micros: u128,
    disposition: Disposition,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum Disposition {
    Returned,
    Discarded,
}

// 仅业务连接取得后分配。Trace 可在持有期间继续记录语句，直到连接结束才有完整事实。
#[derive(Default)]
pub(super) struct ConnectionRecord(Option<Arc<OnceLock<Usage>>>);

impl ConnectionRecord {
    fn usage(&self) -> Option<&Usage> {
        self.0.as_ref()?.get()
    }

    pub(super) fn is_empty(&self) -> bool {
        self.usage().is_none()
    }

    pub(super) fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serde::Serialize::serialize(&self.usage(), serializer)
    }
}

struct Timing {
    acquired: Instant,
    wait: Duration,
    record: Arc<OnceLock<Usage>>,
}

impl Timing {
    fn start(record: &mut ConnectionRecord, requested: Instant, acquired: Instant) -> Self {
        let slot = record.0.insert(Arc::new(OnceLock::new()));
        Self {
            acquired,
            wait: acquired.duration_since(requested),
            record: Arc::clone(slot),
        }
    }

    fn finish(self, disposition: Disposition) {
        let _ = self.record.set(Usage {
            wait_micros: self.wait.as_micros(),
            held_micros: self.acquired.elapsed().as_micros(),
            disposition,
        });
    }
}

// 只有明确结束的连接才归池。中途取消或事务清理失败时直接弃用。
pub struct Lease {
    client: Option<Object>,
    // 借用期间保留池的连接份额，直到归还或弃用。
    _pool: Pool,
    timing: Option<Timing>,
}

impl Lease {
    pub async fn acquire(pool: &Pool) -> Result<Self> {
        let client = pool.get().await.map_err(|_| Error::Busy)?;
        Ok(Self {
            client: Some(client),
            _pool: pool.clone(),
            timing: None,
        })
    }
    pub(super) fn observe(&mut self, record: &mut ConnectionRecord, requested: Instant) {
        self.timing = Some(Timing::start(record, requested, Instant::now()));
    }
    pub fn client(&mut self) -> &mut Object {
        self.client.as_mut().expect("连接仍在使用")
    }
    pub fn shared(&self) -> &tokio_postgres::Client {
        self.client.as_ref().expect("连接仍在使用")
    }
    pub fn is_open(&self) -> bool {
        self.client
            .as_ref()
            .is_some_and(|client| !client.is_closed())
    }
    pub fn release(mut self) {
        drop(self.client.take());
        if let Some(timing) = self.timing.take() {
            timing.finish(Disposition::Returned);
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(client) = self.client.take() {
            drop(Object::take(client));
        }
        if let Some(timing) = self.timing.take() {
            timing.finish(Disposition::Discarded);
        }
    }
}

// 查询和写入后的逐项核对共用同一编码。仅瞬时转换为 UTC，保留六位微秒和 SQL NULL。
pub(super) fn json_value(column: &str, field: &Field) -> String {
    match field.kind {
        FieldKind::Version | FieldKind::Int64 | FieldKind::Decimal => format!("{column}::text"),
        FieldKind::DateOnly => format!("to_char({column}::timestamp, 'YYYY-MM-DD')"),
        // 用距午夜的时间间隔格式化钟点，无需引入当天日期或会话时区。
        FieldKind::TimeOnly => format!("to_char({column} - TIME '00:00:00', 'HH24:MI:SS.US')"),
        FieldKind::LocalDateTime => format!(r#"to_char({column}, 'YYYY-MM-DD"T"HH24:MI:SS.US')"#),
        FieldKind::Instant | FieldKind::CreatedAt | FieldKind::UpdatedAt => {
            format!(r#"to_char({column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')"#)
        }
        _ => column.to_owned(),
    }
}

// 仅在进程内保留 SQL 和绑定。执行记录与独立采样共用这一份生成结果。
pub(super) struct BoundSql {
    pub sql: String,
    pub args: Bindings,
    pub statement: super::trace::Statement,
}

type Parameter = dyn ToSql + Send + Sync;
#[derive(Default, Clone)]
pub struct Bindings {
    values: Vec<(Arc<Parameter>, Type)>,
    elements: usize,
}

// 只把显式的可空值绑定为 SQL NULL，错误类型或解析失败不能丢成空值。
fn parse_values<T>(
    field: &Field,
    values: &[&Value],
    parse: impl Fn(&Value) -> Result<T>,
) -> Result<Vec<Option<T>>> {
    values
        .iter()
        .map(|value| match value {
            Value::Null if field.nullable => Ok(None),
            _ => parse(value).map(Some),
        })
        .collect()
}

fn parse_strings<T>(
    field: &Field,
    values: &[&Value],
    parse: impl Fn(&str) -> Result<T>,
) -> Result<Vec<Option<T>>> {
    parse_values(field, values, |value| {
        parse(value.as_str().ok_or(Error::Input)?)
    })
}

fn integer_parameter(field: &Field, value: &Value) -> Result<i64> {
    let n = value.as_i64().ok_or(Error::Input)?;
    match field.kind {
        FieldKind::Integer if input::integer_range(field).contains(&n) => Ok(n),
        FieldKind::Version if n > 0 => Ok(n),
        _ => Err(Error::Input),
    }
}

impl Bindings {
    pub fn push(&mut self, value: impl ToSql + Send + Sync + 'static, kind: Type) -> String {
        debug_assert!(!matches!(
            kind.kind(),
            tokio_postgres::types::Kind::Array(_)
        ));
        self.elements += 1;
        self.values.push((Arc::new(value), kind));
        format!("${}", self.values.len())
    }

    // 在抹去 Rust 值类型前按实际长度计数。数组里的 NULL 也占一个绑定元素。
    pub fn push_array<T>(&mut self, values: Vec<T>, kind: Type) -> String
    where
        Vec<T>: ToSql + Send + Sync + 'static,
    {
        debug_assert!(matches!(kind.kind(), tokio_postgres::types::Kind::Array(_)));
        self.elements += values.len();
        self.values.push((Arc::new(values), kind));
        format!("${}", self.values.len())
    }

    pub fn parameter_count(&self) -> usize {
        self.values.len()
    }
    pub fn element_count(&self) -> usize {
        self.elements
    }

    // 等值筛选和集合写入使用同一数据库类型。显式空值不能用普通等号比较。
    pub fn scalar(&mut self, field: &Field, value: Value) -> Result<String> {
        use Value::{Bool, Number, String};
        Ok(match (field.kind, value) {
            (FieldKind::PrimaryKey | FieldKind::Reference, String(s)) => {
                self.push(input::key(&s)?, Type::UUID)
            }
            (FieldKind::Integer | FieldKind::Version, n @ Number(_)) => {
                self.push(integer_parameter(field, &n)?, Type::INT8)
            }
            (FieldKind::Int64, String(s)) => self.push(input::int64(&s)?, Type::INT8),
            (FieldKind::Boolean, Bool(b)) => self.push(b, Type::BOOL),
            (FieldKind::Text | FieldKind::Enum, String(s)) => self.push(s, Type::TEXT),
            (FieldKind::DateOnly, String(s)) => self.push(calendar::date(&s)?, Type::DATE),
            (FieldKind::TimeOnly, String(s)) => self.push(calendar::clock(&s)?, Type::TIME),
            (FieldKind::LocalDateTime, String(s)) => {
                self.push(calendar::local(&s)?, Type::TIMESTAMP)
            }
            (FieldKind::Instant | FieldKind::CreatedAt | FieldKind::UpdatedAt, String(s)) => {
                self.push(calendar::instant(&s)?, Type::TIMESTAMPTZ)
            }
            _ => return Err(Error::Input),
        })
    }

    pub fn array(&mut self, field: &Field, values: &[&Value]) -> Result<String> {
        Ok(match field.kind {
            FieldKind::CreatedAt | FieldKind::UpdatedAt => return Err(Error::Plan),
            FieldKind::PrimaryKey | FieldKind::Reference => {
                self.push_array(parse_strings(field, values, input::key)?, Type::UUID_ARRAY)
            }
            FieldKind::Integer | FieldKind::Version => self.push_array(
                parse_values(field, values, |value| integer_parameter(field, value))?,
                Type::INT8_ARRAY,
            ),
            FieldKind::Boolean => self.push_array(
                parse_values(field, values, |value| value.as_bool().ok_or(Error::Input))?,
                Type::BOOL_ARRAY,
            ),
            FieldKind::DateOnly => self.push_array(
                parse_strings(field, values, calendar::date)?,
                Type::DATE_ARRAY,
            ),
            FieldKind::TimeOnly => self.push_array(
                parse_strings(field, values, calendar::clock)?,
                Type::TIME_ARRAY,
            ),
            FieldKind::LocalDateTime => self.push_array(
                parse_strings(field, values, calendar::local)?,
                Type::TIMESTAMP_ARRAY,
            ),
            FieldKind::Instant => self.push_array(
                parse_strings(field, values, calendar::instant)?,
                Type::TIMESTAMPTZ_ARRAY,
            ),
            FieldKind::Int64 => self.push_array(
                parse_strings(field, values, input::int64)?,
                Type::INT8_ARRAY,
            ),
            // 隔离初始化也只接受已核准的原文。按参数数组在库内转型，不经过浮点或缩位。
            FieldKind::Decimal => {
                let texts = parse_strings(field, values, |s| Ok(s.to_owned()))?;
                let param = self.push_array(texts, Type::TEXT_ARRAY);
                format!("{param}::numeric[]")
            }
            FieldKind::Text | FieldKind::Enum | FieldKind::Currency => self.push_array(
                parse_strings(field, values, |s| Ok(s.to_owned()))?,
                Type::TEXT_ARRAY,
            ),
        })
    }

    pub fn params(&self) -> Vec<(&(dyn ToSql + Sync), Type)> {
        self.values
            .iter()
            .map(|(v, t)| (v.as_ref() as &(dyn ToSql + Sync), t.clone()))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Trace;
    use serde_json::json;

    // 不建立数据库连接，仅用空句柄测试归还、提前退出时的计时和记录生命周期。
    fn observed(trace: &mut Trace) -> Lease {
        let acquired = Instant::now() - Duration::from_micros(11);
        let requested = acquired - Duration::from_micros(7);
        Lease {
            client: None,
            _pool: Pool::builder(Manager::new(Config::new(), NoTls))
                .build()
                .unwrap(),
            timing: Some(Timing::start(&mut trace.connection, requested, acquired)),
        }
    }

    #[test]
    fn connection_is_reported_only_after_release() {
        let mut trace = Trace::start("build", "op");
        assert!(json!(&trace).get("connection").is_none());
        let lease = observed(&mut trace);
        assert!(json!(&trace).get("connection").is_none());
        lease.release();
        let record = json!(&trace);
        let usage = &record["connection"];
        assert_eq!(usage["waitMicros"], 7);
        assert!(usage["heldMicros"].as_u64().unwrap() >= 11);
        assert_eq!(usage["disposition"], "returned");
        assert_eq!(record, json!(&trace));
    }

    #[test]
    fn cancelled_work_records_discard_without_adding_a_driver_call() {
        let mut trace = Trace::start("build", "op");
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let work = async {
                let _lease = observed(&mut trace);
                std::future::pending::<()>().await
            };
            assert!(tokio::time::timeout(Duration::ZERO, work).await.is_err());
        });
        let usage = &json!(&trace)["connection"];
        assert_eq!(usage["disposition"], "discarded");
        assert_eq!(usage["waitMicros"], 7);
        assert!(usage["heldMicros"].as_u64().unwrap() >= 11);
        assert_eq!(
            (
                trace.sql_count,
                trace.driver_call_count,
                trace.protection_check_count
            ),
            (0, 0, 0)
        );
    }

    #[test]
    fn driver_keeps_microseconds_and_real_nulls() {
        use super::super::calendar::instant;
        use tokio_postgres::types::FromSql;

        let values = vec![
            Some(instant("0001-01-01T00:00:00.000000Z").unwrap()),
            Some(instant("1999-12-31T23:59:59.999999Z").unwrap()),
            None,
            Some(instant("2000-01-01T00:00:00.000000Z").unwrap()),
            Some(instant("9999-12-31T23:59:59.999999Z").unwrap()),
        ];
        let mut bytes = Default::default();
        let kind = Type::TIMESTAMPTZ_ARRAY;
        values.to_sql(&kind, &mut bytes).unwrap();
        let decoded = Vec::<Option<time::UtcDateTime>>::from_sql(&kind, &bytes).unwrap();
        assert_eq!(values, decoded);
    }

    #[test]
    fn owner_must_be_distinct_on_the_same_loopback_target() {
        let target = Target {
            #[cfg(feature = "security-openssl")]
            transport: None,
            port: 5432,
            schema: "nu_test".into(),
            name: "db".into(),
            user: "writer".into(),
            observed: OnceLock::new(),
            changed: AtomicBool::new(false),
        };
        let mut owner = Database {
            #[cfg(feature = "security-openssl")]
            transport: None,
            port: target.port,
            schema: target.schema.clone(),
            name: target.name.clone(),
            user: "owner".into(),
            password: String::new(),
        };
        assert!(owner.owner_for(&target));
        owner.port += 1;
        assert!(!owner.owner_for(&target));
        owner.port = target.port;
        owner.user = target.user.clone();
        assert!(!owner.owner_for(&target));
    }

    #[test]
    fn changed_target_stops_old_and_new_connections_in_the_pool() {
        let target = Arc::new(Target {
            #[cfg(feature = "security-openssl")]
            transport: None,
            port: 5432,
            name: "db".into(),
            user: "role".into(),
            schema: "nu_test".into(),
            observed: OnceLock::new(),
            changed: AtomicBool::new(false),
        });
        let other = target.clone();
        assert!(target.accept("first".into(), true).is_ok());
        assert!(other.accept("first".into(), true).is_ok());
        assert_eq!(other.accept("second".into(), true), Err(Error::Protection));
        assert!(target.changed());
        assert_eq!(target.accept("first".into(), true), Err(Error::Protection));
    }
}
