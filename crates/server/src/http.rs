use std::convert::Infallible;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;

use super::Server;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Body, Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use nowui_runtime::api::{Error, MAX_REQUEST_BYTES, Trace};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};

type Reply = Response<Full<Bytes>>;

fn json_reply(status: StatusCode, body: Value) -> Reply {
    encoded_reply(status, body.to_string().into_bytes())
}

fn encoded_reply(status: StatusCode, bytes: Vec<u8>) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from(bytes)));
    *reply.status_mut() = status;
    reply
        .headers_mut()
        .insert("content-type", "application/json".parse().unwrap());
    reply
}

fn failure(error: Error) -> Reply {
    use StatusCode as S;
    let (status, code) = match error {
        Error::Input => (S::BAD_REQUEST, "INVALID_INPUT"),
        Error::Limit => (S::PAYLOAD_TOO_LARGE, "LIMIT"),
        Error::Forbidden => (S::FORBIDDEN, "FORBIDDEN"),
        Error::Declared(code) => return json_reply(S::CONFLICT, json!({"code":code})),
        Error::Conflict => (S::CONFLICT, "CONFLICT"),
        Error::Protection => (S::SERVICE_UNAVAILABLE, "DATABASE_UNVERIFIED"),
        Error::Busy => (S::SERVICE_UNAVAILABLE, "OVERLOADED"),
        Error::CommitUnknown => (S::SERVICE_UNAVAILABLE, "COMMIT_UNKNOWN"),
        Error::Database | Error::Plan => (S::INTERNAL_SERVER_ERROR, "EXECUTION_FAILED"),
    };
    json_reply(status, json!({"code":code}))
}

pub(super) fn header<'a, B>(request: &'a Request<B>, name: &str) -> Option<&'a str> {
    let mut all = request.headers().get_all(name).iter();
    let first = all.next()?.to_str().ok()?;
    all.next().is_none().then_some(first)
}

async fn execute(
    server: &Server,
    request: Request<Incoming>,
    trace: &mut Trace,
    current: &(impl Fn() -> bool + Sync),
) -> Result<Reply, Error> {
    let token = header(&request, "authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or(Error::Forbidden)?;
    let digest: [u8; 32] = Sha256::digest(token).into();
    let grant = server
        .users
        .get(&digest)
        .and_then(|grants| grants.iter().find(|g| g.operation_id == trace.operation_id))
        .ok_or(Error::Forbidden)?;
    if header(&request, "x-nowui-build") != Some(trace.build_id.as_str()) {
        return Ok(json_reply(
            StatusCode::CONFLICT,
            json!({"code":"BUILD_MISMATCH"}),
        ));
    }
    if !header(&request, "content-type").is_some_and(|s| {
        s.split(';')
            .next()
            .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
    }) {
        return Err(Error::Input);
    }
    let limit = (server.api.plan().max_request_bytes as usize).min(MAX_REQUEST_BYTES);
    let body = timeout(
        Duration::from_secs(3),
        Limited::new(request.into_body(), limit).collect(),
    )
    .await
    .map_err(|_| Error::Busy)?
    .map_err(|e| {
        if e.is::<http_body_util::LengthLimitError>() {
            Error::Limit
        } else {
            Error::Input
        }
    })?
    .to_bytes();
    // HTTP 可能已缓冲完整请求，分派前仍须核实传输资格。
    if !current() {
        return Err(Error::Forbidden);
    }
    match server.api.execute(grant, &body, trace).await? {
        Some(output) => Ok(encoded_reply(StatusCode::OK, output)),
        None => {
            let mut response = Response::new(Full::new(Bytes::new()));
            *response.status_mut() = StatusCode::NO_CONTENT;
            Ok(response)
        }
    }
}

async fn handle(
    server: &Server,
    request: Request<Incoming>,
    current: &(impl Fn() -> bool + Sync),
) -> Result<Reply, Infallible> {
    if !current() {
        return Ok(failure(Error::Forbidden));
    }
    let plan = server.api.plan();
    let operation = request
        .uri()
        .path()
        .strip_prefix("/api/")
        .and_then(|id| plan.operations.iter().find(|op| op.id == id));
    let Some(operation) = operation else {
        return Ok(failure(Error::Forbidden));
    };
    if request.method() != Method::POST || request.uri().query().is_some() {
        return Ok(failure(Error::Input));
    }
    let mut trace = Trace::start(&plan.build_id, &operation.id);
    let mut response = execute(server, request, &mut trace, current)
        .await
        .unwrap_or_else(failure);
    response.headers_mut().insert(
        "x-nowui-trace",
        trace.trace_id.parse().expect("UUID 可用于响应头"),
    );
    trace.response_bytes = response.body().size_hint().exact();
    if server.traces.try_send(trace).is_err() {
        static DROPPED: AtomicU64 = AtomicU64::new(0);
        let count = DROPPED.fetch_add(1, Ordering::Relaxed) + 1;
        if count.is_power_of_two() {
            eprintln!("执行记录累计丢弃 {count} 条");
        }
    }
    Ok(response)
}

pub(super) async fn connection<S>(
    socket: S,
    server: &Server,
    current: impl Fn() -> bool + Sync,
) -> Result<(), &'static str>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(|request| handle(server, request, &current));
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5))
        .max_headers(32)
        .max_buf_size(16 * 1024);
    // 到期关闭停滞连接。客户端断开时丢弃 future，未完成清理的数据库连接不回池。
    let connection = http.serve_connection(TokioIo::new(socket), service);
    timeout(Duration::from_secs(60), connection)
        .await
        .map_err(|_| "HTTP 连接超时")?
        .map_err(|_| "HTTP 连接中断")
}

/// 明文入口仅用于回环联调。
pub async fn serve(listener: TcpListener, server: Arc<Server>) -> Result<(), &'static str> {
    if !listener
        .local_addr()
        .is_ok_and(|address| address.ip().is_loopback())
    {
        return Err("本机联调只允许回环监听");
    }
    let capacity = Arc::new(Semaphore::new(64));
    loop {
        let permit = capacity
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "服务已关闭")?;
        let (socket, _) = listener.accept().await.map_err(|_| "无法接受本机连接")?;
        let server = server.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = connection(socket, &server, || true).await;
        });
    }
}
