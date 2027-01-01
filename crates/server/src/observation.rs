//! HTTP 观测不参与业务事务。统计不使用身份、路径、操作或错误原文作标签。
use hyper::StatusCode;
use nowui_runtime::api::Trace;
use serde::Serialize;
use std::{
    io::{self, Write},
    num::NonZeroU32,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::mpsc::{self, error::TrySendError};

const QUEUE: usize = 128;
const MAX_AGE: Duration = Duration::from_secs(30);

/// 进程内累计计数。响应只表示处理器已构造响应，无法证明对端收到。
#[derive(Default, Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub started: u64,
    pub active: u64,
    pub cancelled: u64,
    pub success: u64,
    pub client_error: u64,
    pub server_error: u64,
    pub elapsed_micros: u128,
    pub trace_offered: u64,
    pub sampled_out: u64,
    pub queue_full: u64,
    pub closed: u64,
    pub expired: u64,
    pub write_failed: u64,
    pub written: u64,
}

type Counters = Arc<Mutex<Metrics>>;

struct Entry {
    queued: Instant,
    trace: Trace,
}

/// 一个服务实例共用一个有界出口。慢写入只占用独立写线程。
pub struct Observations {
    every: NonZeroU32,
    counters: Counters,
    sender: mpsc::Sender<Entry>,
    finished: Option<tokio::sync::oneshot::Receiver<()>>,
}

impl Observations {
    pub fn new(every: NonZeroU32, writer: impl Write + Send + 'static) -> io::Result<Self> {
        let (mut observations, receiver) = Self::channel(every);
        let (done, finished) = tokio::sync::oneshot::channel();
        observations.finished = Some(finished);
        let counters = observations.counters.clone();
        std::thread::Builder::new()
            .name("nowui-trace".into())
            .spawn(move || {
                export(receiver, writer, &counters);
                let _ = done.send(());
            })?;
        Ok(observations)
    }

    fn channel(every: NonZeroU32) -> (Self, mpsc::Receiver<Entry>) {
        let (sender, receiver) = mpsc::channel(QUEUE);
        (
            Self {
                every,
                counters: Counters::default(),
                sender,
                finished: None,
            },
            receiver,
        )
    }

    pub(super) async fn finish(self) -> Result<Metrics, &'static str> {
        let Self {
            sender,
            finished,
            counters,
            ..
        } = self;
        drop(sender);
        let finished = finished.ok_or("缺少追踪写出线程")?;
        tokio::time::timeout(Duration::from_secs(2), finished)
            .await
            .map_err(|_| "追踪尾项未在期限内确认")?
            .map_err(|_| "追踪写出线程中断")?;
        Ok(*counters.lock().expect("指标锁异常"))
    }

    pub fn metrics(&self) -> Metrics {
        *self.counters.lock().expect("指标锁异常")
    }

    pub(super) fn begin(&self) -> Request<'_> {
        let mut stats = self.counters.lock().expect("指标锁异常");
        stats.started += 1;
        stats.active += 1;
        Request {
            observations: self,
            start: Instant::now(),
            status: None,
        }
    }

    pub(super) fn record(&self, trace: Trace) {
        let mut stats = self.counters.lock().expect("指标锁异常");
        stats.trace_offered += 1;
        if !(stats.trace_offered - 1).is_multiple_of(self.every.get().into()) {
            stats.sampled_out += 1;
            return;
        }
        drop(stats);
        if let Err(reason) = self.sender.try_send(Entry {
            queued: Instant::now(),
            trace,
        }) {
            let mut stats = self.counters.lock().expect("指标锁异常");
            match reason {
                TrySendError::Full(_) => stats.queue_full += 1,
                TrySendError::Closed(_) => stats.closed += 1,
            }
        }
    }
}

pub(super) struct Request<'a> {
    observations: &'a Observations,
    start: Instant,
    status: Option<StatusCode>,
}

impl Request<'_> {
    pub fn finish(mut self, status: StatusCode) {
        self.status = Some(status);
    }
}

impl Drop for Request<'_> {
    fn drop(&mut self) {
        let elapsed = self.start.elapsed();
        let mut stats = self.observations.counters.lock().expect("指标锁异常");
        stats.active -= 1;
        stats.elapsed_micros += elapsed.as_micros();
        match self.status {
            None => stats.cancelled += 1,
            Some(code) if code.is_success() => stats.success += 1,
            Some(code) if code.is_client_error() => stats.client_error += 1,
            Some(_) => stats.server_error += 1,
        }
    }
}

fn export(mut receiver: mpsc::Receiver<Entry>, mut writer: impl Write, counters: &Counters) {
    while let Some(entry) = receiver.blocking_recv() {
        if entry.queued.elapsed() >= MAX_AGE {
            counters.lock().expect("指标锁异常").expired += 1;
            continue;
        }
        let written = serde_json::to_vec(&entry.trace)
            .ok()
            .is_some_and(|mut bytes| {
                bytes.push(b'\n');
                writer
                    .write_all(&bytes)
                    .and_then(|_| writer.flush())
                    .is_ok()
            });
        if !written {
            // 部分写入后不能继续拼接下一份原件。停止接收并准确计入尚未输出的尾项。
            receiver.close();
            let mut stats = counters.lock().expect("指标锁异常");
            stats.write_failed += 1;
            drop(stats);
            while receiver.blocking_recv().is_some() {
                counters.lock().expect("指标锁异常").closed += 1;
            }
            return;
        }
        counters.lock().expect("指标锁异常").written += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::num::NonZero;

    #[tokio::test]
    async fn finish_includes_results_still_in_the_queue() {
        let host = Observations::new(NonZeroU32::MIN, std::io::sink()).unwrap();
        for _ in 0..8 {
            host.record(Trace::start("build", "root"));
        }
        let stats = host.finish().await.unwrap();
        assert_eq!((stats.trace_offered, stats.written), (8, 8));
    }

    #[test]
    fn sampled_traces_and_http_results_are_counted_independently() {
        let (host, mut receiver) = Observations::channel(NonZero::new(2).unwrap());
        for status in [
            StatusCode::OK,
            StatusCode::FORBIDDEN,
            StatusCode::SERVICE_UNAVAILABLE,
        ] {
            let request = host.begin();
            host.record(Trace::start("build", "root"));
            request.finish(status);
        }
        let pending = host.begin();
        assert_eq!(host.metrics().active, 1);
        drop(pending);
        let mut oldest = receiver.try_recv().unwrap();
        oldest.queued -= MAX_AGE;
        // 重新入队供写线程按实际排队期限判断。
        host.sender.try_send(oldest).unwrap();
        let counts = host.counters.clone();
        drop(host);
        let mut bytes = Vec::new();
        export(receiver, &mut bytes, &counts);
        let stats = *counts.lock().unwrap();
        assert_eq!((stats.started, stats.active, stats.cancelled), (4, 0, 1));
        assert_eq!(
            (stats.success, stats.client_error, stats.server_error),
            (1, 1, 1)
        );
        assert_eq!(
            (
                stats.trace_offered,
                stats.sampled_out,
                stats.expired,
                stats.written
            ),
            (3, 1, 1, 1)
        );
        assert_eq!(bytes.iter().filter(|x| **x == b'\n').count(), 1);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["operationId"],
            "root"
        );
    }

    #[test]
    fn full_queue_and_broken_output_leave_no_uncounted_tail() {
        let (host, receiver) = Observations::channel(NonZeroU32::MIN);
        for _ in 0..=QUEUE {
            host.record(Trace::start("build", "root"));
        }
        export(receiver, &mut [0u8; 1][..], &host.counters);
        host.record(Trace::start("build", "root"));
        let stats = host.metrics();
        assert_eq!(stats.trace_offered, QUEUE as u64 + 2);
        assert_eq!(
            (stats.queue_full, stats.write_failed, stats.closed),
            (1, 1, QUEUE as u64)
        );
        assert_eq!(stats.written, 0);
    }
}
