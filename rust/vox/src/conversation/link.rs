//! The sending side and ending of one call: shared by the PCM call and the WebRTC call.

use super::pending::PendingStarts;
use crate::error::{Error, Result};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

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
        if self.pending.is_closed() {
            return Err(Error::Closed);
        }
        let outbound = self
            .outbound
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or(Error::Closed)?;
        outbound.send(message).await.map_err(|_| Error::Closed)
    }

    pub(crate) async fn end_with(&self, last: Outgoing) {
        drop(self.send(last).await);
        self.end().await;
    }

    pub(crate) async fn end(&self) {
        self.outbound
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let reader = self
            .reader
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(mut reader) = reader
            && tokio::time::timeout(CLOSE_TIMEOUT, &mut reader)
                .await
                .is_err()
        {
            reader.abort();
        }
        self.pending.close();
    }
}
