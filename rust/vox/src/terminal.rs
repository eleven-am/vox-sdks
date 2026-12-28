//! The first end of a stream, shared by the halves of a call that must agree on it.

use crate::error::{CloseReason, Error, Result};
use futures_util::StreamExt;
use futures_util::stream::{self, BoxStream};
use std::sync::{Arc, Mutex, PoisonError};

#[derive(Debug, Default)]
pub(crate) struct Terminal {
    reason: Mutex<Option<CloseReason>>,
}

impl Terminal {
    pub(crate) fn closed(&self) -> Option<CloseReason> {
        *self.reason.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn record(&self, reason: CloseReason) {
        self.reason
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(reason);
    }
}

pub(crate) fn ending_at_first_failure<Item: Send + 'static>(
    source: BoxStream<'static, Result<Item>>,
) -> BoxStream<'static, Result<Item>> {
    recording_the_end(source, Arc::new(Terminal::default()))
}

pub(crate) fn recording_the_end<Item: Send + 'static>(
    source: BoxStream<'static, Result<Item>>,
    terminal: Arc<Terminal>,
) -> BoxStream<'static, Result<Item>> {
    stream::unfold(Some(source), move |state| {
        let terminal = terminal.clone();
        async move {
            let mut source = state?;
            match source.next().await {
                None => {
                    terminal.record(CloseReason::Ended);
                    None
                }
                Some(Err(error)) => {
                    terminal.record(reason_of(&error));
                    Some((Err(error), None))
                }
                Some(Ok(item)) => Some((Ok(item), Some(source))),
            }
        }
    })
    .boxed()
}

fn reason_of(error: &Error) -> CloseReason {
    match error {
        Error::Closed(reason) => *reason,
        _ => CloseReason::Ended,
    }
}
