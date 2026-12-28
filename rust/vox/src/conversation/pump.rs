//! The task that reads a call's response stream, answers response waiters and queues events.

use super::event::Event;
use super::pending::PendingStarts;
use crate::error::{CloseReason, Error, Result};
use futures_util::{FutureExt, Stream, StreamExt};
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;
use tokio::task::JoinHandle;
use tonic::{Status, Streaming};

pub(crate) const EVENT_BACKLOG: usize = 4096;

pub(crate) trait Incoming {
    fn conversation_event(&mut self) -> Option<&mut Event>;

    fn end_detail(&self) -> Option<&str>;
}

impl Incoming for Event {
    fn conversation_event(&mut self) -> Option<&mut Event> {
        Some(self)
    }

    fn end_detail(&self) -> Option<&str> {
        None
    }
}

pub(crate) type EventStream<Item> = Pin<Box<dyn Stream<Item = Result<Item>> + Send + Sync>>;

pub(crate) struct Pump<Item> {
    pub(crate) events: EventStream<Item>,
    pub(crate) task: JoinHandle<()>,
}

struct Backlog<Item> {
    receiver: mpsc::Receiver<Result<Item>>,
    pending: Arc<PendingStarts>,
}

pub(crate) fn spawn<Message, Item>(
    stream: Streaming<Message>,
    decode: fn(Message) -> Result<Option<Item>>,
    pending: Arc<PendingStarts>,
) -> Pump<Item>
where
    Message: Send + 'static,
    Item: Incoming + Send + Sync + 'static,
{
    let (queue, receiver) = mpsc::channel(EVENT_BACKLOG);
    let backlog = Backlog {
        receiver,
        pending: pending.clone(),
    };
    let reader = Reader {
        stream,
        decode,
        pending,
        queue,
    };
    let task = tokio::spawn(reader.run());
    let events = futures_util::stream::unfold(Some(backlog), next_item);
    Pump {
        events: Box::pin(events),
        task,
    }
}

async fn next_item<Item>(
    state: Option<Backlog<Item>>,
) -> Option<(Result<Item>, Option<Backlog<Item>>)> {
    let mut backlog = state?;
    match backlog.receiver.recv().await {
        Some(Ok(item)) => Some((Ok(item), Some(backlog))),
        Some(Err(error)) => Some((Err(error), None)),
        None => match backlog.pending.closed() {
            Some(CloseReason::Ended) | None => None,
            Some(reason) => Some((Err(Error::Closed(reason)), None)),
        },
    }
}

struct Reader<Message, Item> {
    stream: Streaming<Message>,
    decode: fn(Message) -> Result<Option<Item>>,
    pending: Arc<PendingStarts>,
    queue: mpsc::Sender<Result<Item>>,
}

impl<Message, Item: Incoming> Reader<Message, Item> {
    async fn run(mut self) {
        let mut reason = CloseReason::Ended;
        let mut failure = None;
        while let Some(mut item) = self.next_decoded().await {
            if let Some(event) = item.as_mut().ok().and_then(Incoming::conversation_event) {
                self.pending.observe(event);
            }
            let failed = item.as_ref().err().cloned();
            if let Some(Error::Closed(why)) = &failed {
                reason = *why;
            }
            match self.queue.try_reserve() {
                Ok(slot) => {
                    self.record_terminal(&item, reason);
                    slot.send(item);
                }
                Err(TrySendError::Full(())) => {
                    reason = CloseReason::ConsumerStalled;
                    break;
                }
                Err(TrySendError::Closed(())) => self.record_terminal(&item, reason),
            }
            if failed.is_some() {
                failure = failed;
                break;
            }
        }
        self.pending.close_with(reason, failure);
    }

    fn record_terminal(&self, item: &Result<Item>, reason: CloseReason) {
        match item {
            Ok(event) => {
                if let Some(detail) = event.end_detail() {
                    self.pending.close_by_event(detail);
                }
            }
            Err(error) => self.pending.close_with(reason, Some(error.clone())),
        }
    }

    async fn next_message(&mut self) -> Option<std::result::Result<Message, Status>> {
        let pending = &self.pending;
        let mut next = self.stream.next();
        std::future::poll_fn(|context| {
            let polled = next.poll_unpin(context);
            pending.reader_is_idle(polled.is_pending());
            polled
        })
        .await
    }

    async fn next_decoded(&mut self) -> Option<Result<Item>> {
        loop {
            match self.next_message().await {
                Some(Ok(message)) => match (self.decode)(message) {
                    Ok(Some(item)) => return Some(Ok(item)),
                    Ok(None) => {}
                    Err(error) => return Some(Err(error)),
                },
                None => return None,
                Some(Err(status)) => return Some(Err(Error::from_stream(status))),
            }
        }
    }
}
