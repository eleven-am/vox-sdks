//! The task that reads a call's response stream, answers response waiters and queues events.

use super::event::Event;
use super::pending::PendingStarts;
use crate::error::{CloseReason, Error, Result};
use futures_util::Stream;
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio::sync::mpsc::error::TrySendError;
use tokio::task::JoinHandle;
use tonic::Streaming;

pub(crate) const EVENT_BACKLOG: usize = 4096;

pub(crate) trait Incoming {
    fn conversation_event(&mut self) -> Option<&mut Event>;

    fn ends_the_call(&self) -> bool;
}

impl Incoming for Event {
    fn conversation_event(&mut self) -> Option<&mut Event> {
        Some(self)
    }

    fn ends_the_call(&self) -> bool {
        false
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
            if item.as_ref().is_ok_and(Incoming::ends_the_call) {
                self.pending.close(CloseReason::Ended);
            }
            let failed = item.as_ref().err().cloned();
            if let Some(Error::Closed(why)) = &failed {
                reason = *why;
            }
            if matches!(self.queue.try_send(item), Err(TrySendError::Full(_))) {
                reason = CloseReason::ConsumerStalled;
                break;
            }
            if failed.is_some() {
                failure = failed;
                break;
            }
        }
        self.pending.close_with(reason, failure);
    }

    async fn next_decoded(&mut self) -> Option<Result<Item>> {
        loop {
            match self.stream.message().await {
                Ok(Some(message)) => match (self.decode)(message) {
                    Ok(Some(item)) => return Some(Ok(item)),
                    Ok(None) => {}
                    Err(error) => return Some(Err(error)),
                },
                Ok(None) => return None,
                Err(status) => return Some(Err(Error::from_stream(status))),
            }
        }
    }
}
