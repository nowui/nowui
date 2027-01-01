//! 独立选用的受信长连接。每条连接只订阅一个可见范围，最多一帧等待应用。
//! 调用者负责已核实的传输、当前授权范围、原始快照和连续变更来源。
use nowui_runtime::api::MAX_REQUEST_BYTES;
use std::{future::poll_fn, pin::Pin, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    sync::{Semaphore, watch},
    time::{Instant, timeout_at},
};

const MAX_POSITION: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    Busy,
    Stopped,
    Revoked,
    Slow,
    Disconnected,
    Limit,
    Resnapshot,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    Queued,
    Written,
    Applied,
}

/// 原始字节包含可见内容和对应位置。提示不携带确认位置。
pub enum Frame {
    Hint(Vec<u8>),
    Snapshot {
        at: String,
        bytes: Vec<u8>,
    },
    Changes {
        previous: String,
        at: String,
        bytes: Vec<u8>,
    },
}

/// 一个实例绑定一份安装、可见范围、授权修订、接收端和连接代次。
/// 原连接被替换或授权失效时，宿主必须立即通知并永久停用该代。
pub trait Subscription: Send + Sync {
    fn revoked(&self) -> watch::Receiver<bool>;
    fn current(&self) -> bool;
    /// 只能恢复本范围内已经连续应用并核实的位置。
    fn resume(&self) -> Option<String>;
    /// 不在这里等待客户端。没有新数据时等待唤醒，返回 None 结束订阅。
    /// 限制编码前的输入和中间结果，断档时返回 Resnapshot。
    fn next(
        &self,
        after: Option<&str>,
        max_bytes: usize,
    ) -> impl Future<Output = Result<Option<Frame>, End>> + Send;
    /// 按原代次、旧位置和实际应用确认一起比较并推进。不能由旧连接覆盖新进度。
    fn confirm(
        &self,
        after: Option<&str>,
        at: &str,
    ) -> impl Future<Output = Result<(), End>> + Send;
    /// 非阻塞观察。写完不证明已经应用，应用不证明用户已读。
    fn observe(&self, stage: Stage, bytes: usize);
}

/// 每个实例按可用内存和最坏单连接占用分配。没有离线积压队列。
pub struct Realtime {
    connections: Semaphore,
    max_frame: usize,
    timeout: Duration,
    stopped: watch::Sender<bool>,
}

impl Realtime {
    pub fn new(connections: usize, max_frame: usize, timeout: Duration) -> Result<Self, End> {
        if !(1..=Semaphore::MAX_PERMITS).contains(&connections)
            || !(1..=MAX_REQUEST_BYTES).contains(&max_frame)
            || timeout.is_zero()
            || Instant::now().checked_add(timeout).is_none()
        {
            return Err(End::Limit);
        }
        Ok(Self {
            connections: Semaphore::new(connections),
            max_frame,
            timeout,
            stopped: watch::channel(false).0,
        })
    }

    pub fn stop(&self) {
        self.connections.close();
        self.stopped.send_replace(true);
    }

    /// 截止时间来自本次可信绑定。停机或撤权直接释放连接，未确认内容从原断点重新读取。
    pub async fn serve<T, S>(&self, io: T, source: S, until: Instant) -> Result<(), End>
    where
        T: AsyncRead + AsyncWrite + Unpin + Send,
        S: Subscription,
    {
        let mut stopped = self.stopped.subscribe();
        let _slot = self.connections.try_acquire().map_err(|_| {
            if self.connections.is_closed() {
                End::Stopped
            } else {
                End::Busy
            }
        })?;
        let mut revoked = source.revoked();
        tokio::select! {
            biased;
            _ = stopped.wait_for(|&s| s) => Err(End::Stopped),
            _ = revoked.wait_for(|&r| r) => Err(End::Revoked),
            _ = tokio::time::sleep_until(until) => Err(End::Revoked),
            result = self.run(io, &source, until) => result,
        }
    }

    async fn run<T: AsyncRead + AsyncWrite + Unpin>(
        &self,
        mut io: T,
        source: &impl Subscription,
        until: Instant,
    ) -> Result<(), End> {
        let check = || {
            if self.connections.is_closed() {
                Err(End::Stopped)
            } else if !source.current() || Instant::now() >= until {
                Err(End::Revoked)
            } else {
                Ok(())
            }
        };
        check()?;
        let mut after = source.resume();
        if after.as_ref().is_some_and(|p| !position(p)) {
            return Err(End::Resnapshot);
        }
        loop {
            check()?;
            let Some(frame) = source.next(after.as_deref(), self.max_frame).await? else {
                return Ok(());
            };
            let (bytes, at) = match frame {
                Frame::Hint(bytes) => (bytes, None),
                Frame::Snapshot { at, bytes } if after.is_none() => (bytes, Some(at)),
                Frame::Changes {
                    previous,
                    at,
                    bytes,
                } if after.as_ref() == Some(&previous) && previous != at => (bytes, Some(at)),
                _ => return Err(End::Resnapshot),
            };
            if bytes.is_empty()
                || bytes.len() > self.max_frame
                || at.as_ref().is_some_and(|p| !position(p))
            {
                return Err(End::Limit);
            }
            check()?;
            let end = Instant::now().checked_add(self.timeout).ok_or(End::Limit)?;
            timeout_at(end, async {
                source.observe(Stage::Queued, bytes.len());
                let current = || {
                    check()?;
                    if Instant::now() >= end {
                        Err(End::Slow)
                    } else {
                        Ok(())
                    }
                };
                // 在每次继续写入前重核。中途失效就丢弃连接，绝不拼接下一帧。
                write(&mut io, &(bytes.len() as u32).to_be_bytes(), current).await?;
                write(&mut io, &bytes, current).await?;
                poll_fn(|cx| {
                    current()?;
                    Pin::new(&mut io)
                        .poll_flush(cx)
                        .map_err(|_| End::Disconnected)
                })
                .await?;
                source.observe(Stage::Written, bytes.len());
                if let Some(next) = at {
                    current()?;
                    acknowledge(&mut io, &next).await?;
                    current()?;
                    source.confirm(after.as_deref(), &next).await?;
                    current()?;
                    after = Some(next);
                    source.observe(Stage::Applied, bytes.len());
                }
                Ok(())
            })
            .await
            .map_err(|_| End::Slow)??;
        }
    }
}

fn position(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_POSITION
}

async fn write<T: AsyncWrite + Unpin>(
    io: &mut T,
    mut bytes: &[u8],
    check: impl Fn() -> Result<(), End>,
) -> Result<(), End> {
    while !bytes.is_empty() {
        let written = poll_fn(|cx| {
            check()?;
            Pin::new(&mut *io)
                .poll_write(cx, bytes)
                .map_err(|_| End::Disconnected)
        })
        .await?;
        if written == 0 {
            return Err(End::Disconnected);
        }
        bytes = &bytes[written..];
    }
    Ok(())
}

async fn acknowledge<T: AsyncRead + Unpin>(io: &mut T, at: &str) -> Result<(), End> {
    let size = io.read_u32().await.map_err(|_| End::Disconnected)? as usize;
    if size != at.len() {
        return Err(End::Resnapshot);
    }
    let mut received = vec![0; size];
    io.read_exact(&mut received)
        .await
        .map_err(|_| End::Disconnected)?;
    if received != at.as_bytes() {
        return Err(End::Resnapshot);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
