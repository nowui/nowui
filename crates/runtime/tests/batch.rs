use nowui_runtime::{BatchExecutor, BatchLimits, Rejection};
use std::future::{Ready, pending, ready};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

const LIMITS: BatchLimits = BatchLimits {
    max_items: 3,
    max_bytes: 6,
    max_concurrent_batches: 2,
    max_in_flight_bytes: 8,
};

// 只推进一次，区分立即拒绝和被挂起的工作。测试不依赖计时或线程调度。
fn poll_once<F: Future>(future: F) -> Poll<F::Output> {
    pin!(future).poll(&mut Context::from_waker(Waker::noop()))
}

fn must_not_start(_: &[&str]) -> Ready<()> {
    panic!("拒绝的批次不应开始执行")
}

#[test]
fn checks_the_entire_input_before_starting_one_operation() {
    let executor = BatchExecutor::new(LIMITS).unwrap();
    let items: &[&str] = &["甲", "", "甲"];
    let result = poll_once(executor.run(items, |batch| async move {
        assert!(std::ptr::eq(batch, items));
        batch.len()
    }));
    assert_eq!(result, Poll::Ready(Ok(3)));

    for (input, reason) in [
        (&["", "", "", ""][..], Rejection::TooManyItems),
        (&["甲", "乙", "1"][..], Rejection::TooManyBytes),
    ] {
        assert_eq!(
            poll_once(executor.run(input, must_not_start)),
            Poll::Ready(Err(reason))
        );
    }
}

#[test]
fn shared_capacity_is_released_on_cancellation_and_execution_error() {
    let executor = BatchExecutor::new(LIMITS).unwrap();
    let mut first = Box::pin(executor.run(&["123456"], |_| pending::<()>()));
    assert!(poll_once(&mut first).is_pending());
    assert_eq!(
        poll_once(executor.run(&["123"], must_not_start)),
        Poll::Ready(Err(Rejection::InFlightBytesFull))
    );

    // 拒绝上一批没有消耗第二个名额，剩下的两个字节仍然可用。
    let mut second = Box::pin(executor.run(&["12"], |_| pending::<()>()));
    assert!(poll_once(&mut second).is_pending());
    assert_eq!(
        poll_once(executor.run(&[""], must_not_start)),
        Poll::Ready(Err(Rejection::ConcurrentBatchesFull))
    );

    drop(first);
    let failed = executor.run(&["123456"], |_| ready(Err::<(), _>("执行失败")));
    assert_eq!(poll_once(failed), Poll::Ready(Ok(Err("执行失败"))));
    let next = executor.run(&["123456"], |_| ready(()));
    assert_eq!(poll_once(next), Poll::Ready(Ok(())));
}

#[test]
fn rejects_limits_that_cannot_admit_a_full_batch() {
    for limits in [
        BatchLimits {
            max_concurrent_batches: 0,
            ..LIMITS
        },
        BatchLimits {
            max_in_flight_bytes: 5,
            ..LIMITS
        },
    ] {
        assert!(BatchExecutor::new(limits).is_err());
    }
}

#[test]
fn concurrent_callers_share_one_budget() {
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let executor = BatchExecutor::new(LIMITS).unwrap();
    let admitted = AtomicUsize::new(0);
    let barrier = Barrier::new(4);

    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                let mut task = pin!(executor.run(&["1234"], |_| pending::<()>()));
                barrier.wait();
                let result = poll_once(&mut task);
                // 全部尝试完成后再释放，确保四次调用争用同一份额度。
                barrier.wait();
                match result {
                    Poll::Pending => {
                        admitted.fetch_add(1, Ordering::Relaxed);
                    }
                    Poll::Ready(result) => {
                        assert_eq!(result, Err(Rejection::ConcurrentBatchesFull))
                    }
                }
            });
        }
    });

    assert_eq!(admitted.into_inner(), 2);
    let next = executor.run(&["123456"], |_| ready(()));
    assert_eq!(poll_once(next), Poll::Ready(Ok(())));
}
