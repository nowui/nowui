use super::*;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncWriteExt, duplex};

#[derive(Clone)]
struct Source {
    signal: watch::Receiver<bool>,
    stages: Arc<Mutex<Vec<Stage>>>,
}
impl Subscription for Source {
    fn revoked(&self) -> watch::Receiver<bool> {
        self.signal.clone()
    }
    fn current(&self) -> bool {
        !*self.signal.borrow()
    }
    fn resume(&self) -> Option<String> {
        None
    }
    async fn next(&self, after: Option<&str>, _: usize) -> Result<Option<Frame>, End> {
        Ok(after.is_none().then(|| Frame::Snapshot {
            at: "p".into(),
            bytes: vec![1],
        }))
    }
    async fn confirm(&self, old: Option<&str>, at: &str) -> Result<(), End> {
        assert!(old.is_none());
        assert_eq!(at, "p");
        Ok(())
    }
    fn observe(&self, stage: Stage, _: usize) {
        self.stages.lock().unwrap().push(stage);
    }
}

#[tokio::test]
async fn only_a_complete_matching_reply_advances() {
    let window = Duration::from_secs(2);
    let role = Realtime::new(1, 64, window).unwrap();
    let (_stop, signal) = watch::channel(false);
    for reply in [b"".as_slice(), b"x", b"p"] {
        let src = Source {
            signal: signal.clone(),
            stages: Arc::default(),
        };
        let (io, mut peer) = duplex(1);
        let receive = async move {
            assert_eq!(peer.read_u32().await.unwrap(), 1);
            assert_eq!(peer.read_u8().await.unwrap(), 1);
            peer.write_u32(1).await.unwrap();
            peer.write_all(reply).await.unwrap();
        };
        let (result, ()) = tokio::join!(
            role.serve(io, src.clone(), Instant::now() + window),
            receive
        );
        let mut expected = vec![Stage::Queued, Stage::Written];
        if reply == b"p" {
            assert_eq!(result, Ok(()));
            expected.push(Stage::Applied);
        } else if reply.is_empty() {
            assert_eq!(result, Err(End::Disconnected));
        } else {
            assert_eq!(result, Err(End::Resnapshot));
        }
        assert_eq!(*src.stages.lock().unwrap(), expected);
    }
}

#[tokio::test]
async fn revoke_or_stop_ends_a_blocked_frame() {
    let window = Duration::from_secs(2);
    let role = Realtime::new(1, 64, window).unwrap();
    for reason in [End::Revoked, End::Stopped] {
        let (stop, signal) = watch::channel(false);
        let src = Source {
            signal,
            stages: Arc::default(),
        };
        let (io, mut peer) = duplex(1);
        let end = Instant::now() + window;
        let intervene = async {
            peer.read_u8().await.unwrap();
            assert_eq!(
                role.serve(duplex(1).0, src.clone(), end).await,
                Err(End::Busy)
            );
            if reason == End::Stopped {
                role.stop()
            } else {
                stop.send_replace(true);
            }
        };
        let (result, ()) = tokio::join!(role.serve(io, src.clone(), end), intervene);
        assert_eq!(result, Err(reason));
        assert_eq!(*src.stages.lock().unwrap(), [Stage::Queued]);
        if reason == End::Stopped {
            assert_eq!(role.serve(duplex(1).0, src, end).await, Err(End::Stopped));
        }
    }
}

#[tokio::test]
async fn no_reply_releases_the_connection_without_confirmation() {
    let role = Realtime::new(1, 64, Duration::from_millis(10)).unwrap();
    let (_stop, signal) = watch::channel(false);
    let src = Source {
        signal,
        stages: Arc::default(),
    };
    let (io, _peer) = duplex(8);
    let end = Instant::now() + Duration::from_secs(2);
    assert_eq!(role.serve(io, src.clone(), end).await, Err(End::Slow));
    assert_eq!(role.connections.available_permits(), 1);
    assert!(!src.stages.lock().unwrap().contains(&Stage::Applied));
}
