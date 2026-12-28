//! The task that reads a call's response stream, answers response waiters and queues events.

use super::event::Event;
use super::pending::PendingStarts;
use crate::error::{Error, Result};
use futures_util::Stream;
use std::pin::Pin;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_stream::wrappers::UnboundedReceiverStream;
use tonic::Streaming;

pub(crate) trait Incoming {
    fn conversation_event(&self) -> Option<&Event>;
}

impl Incoming for Event {
    fn conversation_event(&self) -> Option<&Event> {
        Some(self)
    }
}

pub(crate) type EventStream<Item> = Pin<Box<dyn Stream<Item = Result<Item>> + Send + Sync>>;

pub(crate) struct Pump<Item> {
    pub(crate) events: EventStream<Item>,
    pub(crate) task: JoinHandle<()>,
}

pub(crate) fn spawn<Message, Item>(
    stream: Streaming<Message>,
    decode: fn(Message) -> Result<Item>,
    pending: Arc<PendingStarts>,
) -> Pump<Item>
where
    Message: Send + 'static,
    Item: Incoming + Send + 'static,
{
    let (queue, receiver) = mpsc::unbounded_channel();
    let task = tokio::spawn(read_until_end(stream, decode, pending, queue));
    Pump {
        events: Box::pin(UnboundedReceiverStream::new(receiver)),
        task,
    }
}

async fn read_until_end<Message, Item: Incoming>(
    mut stream: Streaming<Message>,
    decode: fn(Message) -> Result<Item>,
    pending: Arc<PendingStarts>,
    queue: mpsc::UnboundedSender<Result<Item>>,
) {
    loop {
        let decoded = match stream.message().await {
            Ok(Some(message)) => decode(message),
            Ok(None) => break,
            Err(status) => {
                deliver(&queue, Err(Error::from(status)));
                break;
            }
        };
        if let Some(event) = decoded.as_ref().ok().and_then(Incoming::conversation_event) {
            pending.observe(event);
        }
        deliver(&queue, decoded);
    }
    pending.close();
}

fn deliver<Item>(queue: &mpsc::UnboundedSender<Result<Item>>, item: Result<Item>) {
    drop(queue.send(item));
}
