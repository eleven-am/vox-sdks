//! The sending side and ending of one call: shared by the PCM call and the WebRTC call.

use super::pending::PendingStarts;
use crate::error::{CloseReason, Error, Result};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct Link<Outgoing> {
    open: Mutex<Option<Open<Outgoing>>>,
    closed: watch::Receiver<bool>,
    pending: Arc<PendingStarts>,
}

struct Open<Outgoing> {
    outbound: mpsc::Sender<Outgoing>,
    reader: JoinHandle<()>,
    finished: watch::Sender<bool>,
}

impl<Outgoing: Send + 'static> Link<Outgoing> {
    pub(crate) fn new(
        outbound: mpsc::Sender<Outgoing>,
        reader: JoinHandle<()>,
        pending: Arc<PendingStarts>,
    ) -> Self {
        let (finished, closed) = watch::channel(false);
        let open = Open {
            outbound,
            reader,
            finished,
        };
        Self {
            open: Mutex::new(Some(open)),
            closed,
            pending,
        }
    }

    pub(crate) fn pending(&self) -> &PendingStarts {
        &self.pending
    }

    pub(crate) async fn send(&self, message: Outgoing) -> Result<()> {
        if let Some(reason) = self.pending.closed() {
            return Err(Error::Closed(reason));
        }
        let outbound = self
            .open
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .map(|open| open.outbound.clone())
            .ok_or(Error::Closed(CloseReason::Ended))?;
        outbound
            .send(message)
            .await
            .map_err(|_| Error::Closed(CloseReason::Ended))
    }

    pub(crate) async fn end_with(&self, last: Outgoing) {
        self.close(Some(last)).await;
    }

    pub(crate) async fn end(&self) {
        self.close(None).await;
    }

    async fn close(&self, last: Option<Outgoing>) {
        let first = self
            .open
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(open) = first {
            tokio::spawn(finish(open, last, self.pending.clone()));
        }
        drop(self.closed.clone().wait_for(|finished| *finished).await);
    }
}

async fn finish<Outgoing>(
    open: Open<Outgoing>,
    last: Option<Outgoing>,
    pending: Arc<PendingStarts>,
) {
    let deadline = Instant::now() + CLOSE_TIMEOUT;
    let Open {
        outbound,
        mut reader,
        finished,
    } = open;
    if let Some(last) = last {
        drop(tokio::time::timeout_at(deadline, outbound.send(last)).await);
    }
    drop(outbound);
    if tokio::time::timeout_at(deadline, &mut reader)
        .await
        .is_err()
    {
        pending.close(CloseReason::Interrupted);
        reader.abort();
        drop(reader.await);
    }
    pending.close(CloseReason::Ended);
    finished.send_replace(true);
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn drained<Item>(mut received: mpsc::Receiver<Item>) -> Vec<Item> {
        let mut items = Vec::new();
        while let Some(item) = received.recv().await {
            items.push(item);
        }
        items
    }

    #[tokio::test(start_paused = true)]
    async fn closing_is_bounded_when_the_write_cannot_complete() {
        let (outbound, _unread) = mpsc::channel(1);
        outbound.send(0u8).await.unwrap();
        let reader = tokio::spawn(std::future::pending());
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        let started = Instant::now();
        link.end_with(1).await;
        let elapsed = started.elapsed();
        assert!(
            elapsed <= CLOSE_TIMEOUT && link.pending().closed().is_some(),
            "input: full outbound queue and a reader that never ends; got closing after {elapsed:?}, want within {CLOSE_TIMEOUT:?}"
        );
    }

    #[tokio::test]
    async fn concurrent_closes_send_one_closing_message() {
        let (outbound, received) = mpsc::channel(8);
        let reader = tokio::spawn(async {});
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        tokio::join!(link.end_with(1u8), link.end_with(2u8));
        let messages = drained(received).await;
        assert_eq!(
            messages.len(),
            1,
            "input: two concurrent closes; got messages {messages:?}, want one"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_closes_with_a_full_queue_send_one_closing_message() {
        let (outbound, received) = mpsc::channel(1);
        outbound.send(0u8).await.unwrap();
        let reader = tokio::spawn(async {});
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        let closing = async { tokio::join!(link.end_with(1), link.end_with(2)) };
        let (_, messages) = tokio::join!(closing, drained(received));
        let closing_messages = messages.iter().filter(|message| **message > 0).count();
        assert_eq!(
            closing_messages, 1,
            "input: two concurrent closes while the queue is full; got messages {messages:?}, want one closing message"
        );
    }

    fn watched_reader() -> (JoinHandle<()>, tokio::sync::oneshot::Receiver<()>) {
        let (released, observer) = tokio::sync::oneshot::channel();
        let reader = tokio::spawn(async move {
            let _guard = released;
            std::future::pending::<()>().await;
        });
        (reader, observer)
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_the_first_close_does_not_detach_the_reader() {
        let (outbound, _unread) = mpsc::channel::<u8>(1);
        let (reader, mut observer) = watched_reader();
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        let abandoned = tokio::time::timeout(Duration::from_millis(1), link.end()).await;
        assert!(
            abandoned.is_err(),
            "input: first close with a stalled reader; want it still running"
        );
        link.end().await;
        tokio::task::yield_now().await;
        assert!(
            matches!(
                observer.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Closed)
            ),
            "input: first close dropped, second close finished; got a reader still running, want it terminated"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_forced_cancel_reports_interrupted_while_close_returns() {
        let (outbound, _unread) = mpsc::channel::<u8>(1);
        let (reader, _observer) = watched_reader();
        let pending = Arc::new(PendingStarts::default());
        let link = Link::new(outbound, reader, pending.clone());
        link.end().await;
        assert_eq!(
            pending.closed(),
            Some(CloseReason::Interrupted),
            "input: reader that never ends; got a different close reason, want Interrupted"
        );
    }
}
