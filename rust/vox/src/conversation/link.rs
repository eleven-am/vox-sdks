//! The sending side and ending of one call: shared by the PCM call and the WebRTC call.

use super::pending::PendingStarts;
use crate::error::{CloseReason, Error, Result};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;

const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct Link<Outgoing> {
    outbound: Mutex<Option<mpsc::Sender<Outgoing>>>,
    reader: Mutex<Option<JoinHandle<()>>>,
    pending: Arc<PendingStarts>,
}

impl<Outgoing> Link<Outgoing> {
    pub(crate) fn new(
        outbound: mpsc::Sender<Outgoing>,
        reader: JoinHandle<()>,
        pending: Arc<PendingStarts>,
    ) -> Self {
        Self {
            outbound: Mutex::new(Some(outbound)),
            reader: Mutex::new(Some(reader)),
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
            .outbound
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or(Error::Closed(CloseReason::Ended))?;
        outbound
            .send(message)
            .await
            .map_err(|_| Error::Closed(CloseReason::Ended))
    }

    pub(crate) async fn end_with(&self, last: Outgoing) {
        let deadline = Instant::now() + CLOSE_TIMEOUT;
        if let Some(outbound) = self.take_outbound() {
            drop(tokio::time::timeout_at(deadline, outbound.send(last)).await);
        }
        self.finish(deadline).await;
    }

    pub(crate) async fn end(&self) {
        let deadline = Instant::now() + CLOSE_TIMEOUT;
        drop(self.take_outbound());
        self.finish(deadline).await;
    }

    fn take_outbound(&self) -> Option<mpsc::Sender<Outgoing>> {
        self.outbound
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }

    async fn finish(&self, deadline: Instant) {
        let reader = self
            .reader
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(mut reader) = reader
            && tokio::time::timeout_at(deadline, &mut reader)
                .await
                .is_err()
        {
            reader.abort();
        }
        self.pending.close(CloseReason::Ended);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let (outbound, mut received) = mpsc::channel(8);
        let reader = tokio::spawn(async {});
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        tokio::join!(link.end_with(1u8), link.end_with(2u8));
        let mut messages = Vec::new();
        while let Some(message) = received.recv().await {
            messages.push(message);
        }
        assert_eq!(
            messages.len(),
            1,
            "input: two concurrent closes; got messages {messages:?}, want one"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_closes_with_a_full_queue_send_one_closing_message() {
        let (outbound, mut received) = mpsc::channel(1);
        outbound.send(0u8).await.unwrap();
        let reader = tokio::spawn(async {});
        let link = Link::new(outbound, reader, Arc::new(PendingStarts::default()));
        let closing = async {
            tokio::join!(link.end_with(1), link.end_with(2));
        };
        let collecting = async {
            let mut messages = Vec::new();
            while let Some(message) = received.recv().await {
                messages.push(message);
            }
            messages
        };
        let ((), messages) = tokio::join!(closing, collecting);
        let closing_messages = messages.iter().filter(|message| **message > 0).count();
        assert_eq!(
            closing_messages, 1,
            "input: two concurrent closes while the queue is full; got messages {messages:?}, want one closing message"
        );
    }
}
