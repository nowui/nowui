use std::convert::Infallible;
use std::sync::Arc;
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
use tokio::{net::TcpListener, task::JoinSet, time::timeout};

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
    server.observations.record(trace);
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
    if *server.stopping.borrow() {
        return Ok(());
    }
    use std::sync::atomic::{AtomicBool, Ordering};
    let entered = AtomicBool::new(false);
    let service = service_fn(|request| async {
        // 已建立连接上可能还有缓冲的后续请求，单独关闭监听无法挡住它们。
        if *server.stopping.borrow() {
            return Ok(failure(Error::Busy));
        }
        entered.store(true, Ordering::Relaxed);
        let observation = server.observations.begin();
        let response = handle(server, request, &current).await?;
        observation.finish(response.status());
        Ok::<_, Infallible>(response)
    });
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(Duration::from_secs(5))
        .max_headers(32)
        .max_buf_size(16 * 1024);
    let open = http.serve_connection(TokioIo::new(socket), service);
    tokio::pin!(open);
    tokio::select! {
        biased;
        _ = server.stopping() => {
            // 首次请求的头尚未读完时，没有需要排空的响应。
            if !entered.load(Ordering::Relaxed) {
                return Ok(());
            }
        }
        _ = tokio::time::sleep(Duration::from_secs(60)) => {}
        result = &mut open => return result.map_err(|_| "HTTP 连接中断"),
    }
    // 继续轮询直到响应写完。到期仍无法确认时丢弃连接，不能推断业务回滚。
    open.as_mut().graceful_shutdown();
    timeout(DRAIN, open)
        .await
        .map_err(|_| "HTTP 连接排空超时")?
        .map_err(|_| "HTTP 连接中断")
}

pub(super) const DRAIN: Duration = Duration::from_secs(10);

/// 明文入口仅用于回环联调。所有连接都归当前监听任务管理。
pub async fn serve(listener: TcpListener, server: Arc<Server>) -> Result<(), &'static str> {
    if !listener
        .local_addr()
        .is_ok_and(|address| address.ip().is_loopback())
    {
        return Err("本机联调只允许回环监听");
    }
    let mut connections = JoinSet::new();
    let result = loop {
        tokio::select! {
            biased;
            _ = server.stopping() => break Ok(()),
            Some(finished) = connections.join_next(), if !connections.is_empty() => {
                if finished.is_err() {
                    break Err("HTTP 连接任务异常");
                }
            }
            incoming = listener.accept(), if connections.len() < 64 => {
                let Ok((socket, _)) = incoming else { break Err("无法接受本机连接") };
                let active = server.clone();
                connections.spawn(async move {
                    connection(socket, &active, || true).await
                });
            }
        }
    };
    server.stop();
    drop(listener);
    let remaining = async {
        let mut complete = true;
        while let Some(task) = connections.join_next().await {
            complete &= matches!(task, Ok(Ok(())));
        }
        complete
    };
    match timeout(DRAIN, remaining).await {
        Ok(true) => result,
        Ok(false) => Err("停机期间有连接中断"),
        Err(_) => {
            connections.shutdown().await;
            Err("HTTP 未在期限内排空，未确认的提交须按原意图核对")
        }
    }
}
