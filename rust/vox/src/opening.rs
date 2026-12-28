//! The one way every bidirectional stream opens: queue the first message, call the RPC and wait
//! for Vox's first meaningful message, all inside one deadline.

use crate::client::Client;
use crate::error::{CloseReason, Error, Result};
use std::future::Future;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tonic::transport::Channel;
use tonic::{Request, Response, Status, Streaming};

pub(crate) const OUTBOUND_BACKLOG: usize = 64;

pub(crate) struct Opening<Outgoing, Incoming, First> {
    pub(crate) first_message: Outgoing,
    pub(crate) decode_first: fn(Incoming) -> Result<Option<First>>,
    pub(crate) within: Duration,
    pub(crate) step: &'static str,
}

pub(crate) struct Opened<Outgoing, Incoming, First> {
    pub(crate) outbound: mpsc::Sender<Outgoing>,
    pub(crate) stream: Streaming<Incoming>,
    pub(crate) first: First,
}

impl Client {
    pub(crate) async fn open_stream<Outgoing, Incoming, First, Call, Reply>(
        &self,
        opening: Opening<Outgoing, Incoming, First>,
        call: Call,
    ) -> Result<Opened<Outgoing, Incoming, First>>
    where
        Outgoing: Send + 'static,
        Incoming: Send + 'static,
        Call: FnOnce(Channel, Request<ReceiverStream<Outgoing>>) -> Reply,
        Reply: Future<Output = std::result::Result<Response<Streaming<Incoming>>, Status>>,
    {
        let (within, step) = (opening.within, opening.step);
        tokio::time::timeout(within, self.open_unbounded(opening, call))
            .await
            .map_err(|_| Error::timeout(step))?
    }

    async fn open_unbounded<Outgoing, Incoming, First, Call, Reply>(
        &self,
        opening: Opening<Outgoing, Incoming, First>,
        call: Call,
    ) -> Result<Opened<Outgoing, Incoming, First>>
    where
        Outgoing: Send + 'static,
        Incoming: Send + 'static,
        Call: FnOnce(Channel, Request<ReceiverStream<Outgoing>>) -> Reply,
        Reply: Future<Output = std::result::Result<Response<Streaming<Incoming>>, Status>>,
    {
        let (outbound, backlog) = mpsc::channel(OUTBOUND_BACKLOG);
        outbound
            .send(opening.first_message)
            .await
            .map_err(|_| Error::Closed(CloseReason::Ended))?;
        let request = self.request(ReceiverStream::new(backlog)).await?;
        let mut stream = call(self.channel(), request).await?.into_inner();
        let first = loop {
            let message = stream
                .message()
                .await
                .map_err(Error::from_stream)?
                .ok_or(Error::Closed(CloseReason::Ended))?;
            if let Some(first) = (opening.decode_first)(message)? {
                break first;
            }
        };
        Ok(Opened {
            outbound,
            stream,
            first,
        })
    }
}
