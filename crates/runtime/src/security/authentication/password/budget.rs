use super::{Cost, Error, Passwords, Result};
use cpu_time::ThreadTime;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Default)]
pub struct Counts {
    pub calls: u64,
    /// 累计工作量，不当作已测得的 CPU 时间。
    pub kib_passes: u64,
    pub elapsed: Duration,
    /// 仅累计实际量到的工作线程 CPU 时间。缺失的样本单独计数。
    pub cpu_time: Duration,
    pub unmeasured_cpu: u64,
    pub active: u64,
    pub peak_active: u64,
}

#[derive(Clone, Copy, Default)]
pub struct Usage {
    pub create: Counts,
    pub verify: Counts,
    pub upgrade: Counts,
    pub working_kib: u64,
    pub peak_kib: u64,
    pub waiting: Duration,
    /// 批量解析回调次数及实际请求的去重引用数，不代表网络往返。
    pub resolution_calls: u64,
    pub requested_records: u64,
    pub migration_busy: u64,
    pub batch_timeouts: u64,
    pub busy: u64,
    pub timed_out: u64,
}

#[derive(Default)]
pub(super) struct Meter(Mutex<Usage>);

#[derive(Clone, Copy)]
pub(super) enum Job {
    Create,
    Verify,
    Upgrade,
}

impl Usage {
    fn calls_for(&mut self, job: Job) -> &mut Counts {
        match job {
            Job::Create => &mut self.create,
            Job::Verify => &mut self.verify,
            Job::Upgrade => &mut self.upgrade,
        }
    }
}

impl Meter {
    pub(super) fn snapshot(&self) -> Usage {
        *self.0.lock().expect("口令成本计数不可用")
    }

    pub(super) fn resolution(&self, count: usize) {
        let mut usage = self.0.lock().expect("口令成本计数不可用");
        usage.resolution_calls += 1;
        usage.requested_records += count as u64;
    }

    pub(super) fn migration_busy(&self) -> Error {
        self.0.lock().expect("口令成本计数不可用").migration_busy += 1;
        Error::Unavailable
    }

    pub(super) fn batch_timeout(&self) -> Error {
        self.0.lock().expect("口令成本计数不可用").batch_timeouts += 1;
        Error::Unavailable
    }

    pub(super) fn begin(&self, job: Job, cost: Cost) -> Run<'_> {
        let mut usage = self.0.lock().expect("口令成本计数不可用");
        usage.working_kib += u64::from(cost.memory_kib);
        usage.peak_kib = usage.peak_kib.max(usage.working_kib);
        let counts = usage.calls_for(job);
        counts.active += 1;
        counts.peak_active = counts.peak_active.max(counts.active);
        Run {
            meter: self,
            job,
            cost,
            start: Instant::now(),
            cpu: ThreadTime::try_now().ok(),
        }
    }
}

pub(super) struct Run<'a> {
    meter: &'a Meter,
    job: Job,
    cost: Cost,
    start: Instant,
    cpu: Option<ThreadTime>,
}

impl Drop for Run<'_> {
    fn drop(&mut self) {
        let cpu = self.cpu.and_then(|clock| clock.try_elapsed().ok());
        let elapsed = self.start.elapsed();
        let mut usage = self.meter.0.lock().expect("口令成本计数不可用");
        let kib = u64::from(self.cost.memory_kib);
        usage.working_kib -= kib;
        let counts = usage.calls_for(self.job);
        counts.active -= 1;
        if let Some(duration) = cpu {
            counts.cpu_time = counts.cpu_time.saturating_add(duration);
        } else {
            counts.unmeasured_cpu = counts.unmeasured_cpu.saturating_add(1);
        }
        counts.calls = counts.calls.saturating_add(1);
        counts.elapsed = counts.elapsed.saturating_add(elapsed);
        counts.kib_passes = counts
            .kib_passes
            .saturating_add(kib * u64::from(self.cost.passes));
    }
}

impl Passwords {
    /// 超额直接拒绝，不把原文放入候补队列。阻塞任务持有额度，调用方取消或超时不能提前释放。
    pub(super) async fn work<T: Send + 'static>(
        &self,
        run: impl FnOnce(&Meter) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.work_with_permit(None, run).await
    }

    pub(super) async fn work_with_permit<T: Send + 'static>(
        &self,
        permit: Option<Arc<tokio::sync::OwnedSemaphorePermit>>,
        run: impl FnOnce(&Meter) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let start = Instant::now();
        let slot = self.slots.clone().try_acquire_owned().map_err(|_| {
            let mut usage = self.meter.0.lock().expect("口令成本计数不可用");
            usage.busy = usage.busy.saturating_add(1);
            Error::Unavailable
        })?;
        let meter = self.meter.clone();
        let deadline = self.deadline;
        // 等待者离开时取消尚未开始的任务。已运行的闭包继续持有额度直到退出。
        let mut worker = tokio::task::JoinSet::new();
        worker.spawn_blocking(move || {
            let _slot = slot;
            let _migration = permit;
            let wait = start.elapsed();
            {
                let mut usage = meter.0.lock().expect("口令成本计数不可用");
                usage.waiting = usage.waiting.saturating_add(wait);
            }
            if wait >= deadline {
                return Err(Error::Unavailable);
            }
            run(&meter)
        });
        let result = tokio::time::timeout(deadline, worker.join_next()).await;
        if start.elapsed() >= deadline || result.is_err() {
            let mut usage = self.meter.0.lock().expect("口令成本计数不可用");
            usage.timed_out = usage.timed_out.saturating_add(1);
            return Err(Error::Unavailable);
        }
        match result {
            Ok(Some(Ok(value))) => value,
            _ => Err(Error::Unavailable),
        }
    }
}
