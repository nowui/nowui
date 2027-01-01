//! 命令行的准入与停机记录不采样。stderr 可能无限阻塞，写线程不能由 Tokio 等待回收。
use std::{io::Write, process::ExitCode, time::Duration};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(2);
const FAILED: &str = "诊断记录写出未确认";

// None 只确认队列尾项，不输出空行。
type Line = (Option<String>, oneshot::Sender<()>);

#[derive(Clone)]
pub(super) struct Diagnostics {
    lines: mpsc::Sender<Line>,
    failed: watch::Sender<bool>,
}

impl Diagnostics {
    pub fn new(mut writer: impl Write + Send + 'static) -> std::io::Result<Self> {
        // 一次刷新可伴随失效、追踪损失及结束消息。写不出时不能持续积压报告。
        let (lines, mut incoming) = mpsc::channel::<Line>(4);
        let failed = watch::Sender::new(false);
        let error = failed.clone();
        std::thread::Builder::new()
            .name("nowui-diagnostics".into())
            .spawn(move || {
                while let Some((text, written)) = incoming.blocking_recv() {
                    if *error.borrow() {
                        break;
                    }
                    let write = match text {
                        Some(line) => writeln!(writer, "{line}"),
                        None => Ok(()),
                    };
                    if write.and_then(|_| writer.flush()).is_err() {
                        error.send_replace(true);
                        break;
                    }
                    let _ = written.send(());
                }
            })?;
        Ok(Self { lines, failed })
    }

    fn submit(&self, text: Option<String>) -> oneshot::Receiver<()> {
        let (written, ack) = oneshot::channel();
        if !*self.failed.borrow() && self.lines.try_send((text, written)).is_err() {
            self.failed.send_replace(true);
        }
        ack
    }

    // 失效回调不得在持有准入锁时等待。下一次报告或最终消息同时确认此前的写出。
    pub fn record(&self, text: String) {
        drop(self.submit(Some(text)));
    }

    pub async fn write(&self, text: String) -> Result<(), &'static str> {
        self.confirm(Some(text)).await
    }

    async fn confirm(&self, text: Option<String>) -> Result<(), &'static str> {
        if matches!(timeout(LIMIT, self.submit(text)).await, Ok(Ok(()))) && !*self.failed.borrow() {
            Ok(())
        } else {
            self.failed.send_replace(true);
            Err(FAILED)
        }
    }

    pub async fn failed(&self) {
        let mut failure = self.failed.subscribe();
        let _ = failure.wait_for(|failed| *failed).await;
    }

    // 不能让 main 返回 Err，Rust 会再次同步写入同一 stderr。
    pub async fn finish(&self, result: Result<(), &'static str>) -> ExitCode {
        let message = result.err().map(|reason| format!("Error: {reason:?}"));
        if self.confirm(message).await.is_err() {
            ExitCode::from(2)
        } else if result.is_err() {
            ExitCode::FAILURE
        } else {
            ExitCode::SUCCESS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io, sync::mpsc as sync};

    struct Held {
        entered: Option<oneshot::Sender<()>>,
        resume: sync::Receiver<()>,
    }

    impl Write for Held {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if let Some(entered) = self.entered.take() {
                entered.send(()).unwrap();
                self.resume.recv_timeout(LIMIT * 3).unwrap();
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    async fn hold() -> (Diagnostics, sync::Sender<()>) {
        let (entered, wait) = oneshot::channel();
        let (release, resume) = sync::channel();
        let output = Diagnostics::new(Held {
            entered: Some(entered),
            resume,
        })
        .unwrap();
        output.record("invalidated".into());
        wait.await.unwrap();
        (output, release)
    }

    #[tokio::test]
    async fn cancellation_does_not_let_a_pending_report_escape_final_confirmation() {
        let (output, release) = hold().await;
        assert!(
            timeout(Duration::from_millis(10), output.write("report".into()))
                .await
                .is_err()
        );
        assert_eq!(output.finish(Ok(())).await, ExitCode::from(2));
        release.send(()).unwrap();
    }

    #[tokio::test]
    async fn full_queue_stops_admission_and_cannot_be_reopened() {
        let (output, release) = hold().await;
        for _ in 0..=4 {
            output.record("event".into());
        }
        timeout(LIMIT, output.failed()).await.unwrap();
        release.send(()).unwrap();
        assert_eq!(output.write("report".into()).await, Err(FAILED));
        assert_eq!(output.finish(Err("stop")).await, ExitCode::from(2));
    }
}
