//! Opening the Vox side of a browser session and running the application's session hook.

use super::{GatewaySession, GatewayState, UpgradeRequest};
use crate::conversation::pump::EVENT_BACKLOG;
use crate::conversation::{ConversationCommands, SessionConfig};
use crate::error::Result;
use crate::error::{BoxError, CloseReason, Error};
use crate::rtc::{RtcBootstrap, RtcCall, RtcEvents};
use crate::rtc_event::RtcEvent;
use futures_util::StreamExt;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

const SETUP_OVERFLOW: &str = "too many Vox events arrived before the session hook returned";

pub(super) struct Attached {
    pub(super) bootstrap: RtcBootstrap,
    pub(super) call: Arc<RtcCall>,
    pub(super) events: RtcEvents,
}

pub(super) struct Tee(Option<mpsc::Sender<Result<RtcEvent>>>);

impl Tee {
    pub(super) fn close(&mut self) {
        self.0 = None;
    }

    pub(super) fn deliver(&mut self, item: &Result<RtcEvent>) {
        if let Some(sender) = &self.0
            && sender.try_send(item.clone()).is_err()
        {
            self.0 = None;
        }
    }
}

pub(super) struct Admitted {
    pub(super) tee: Tee,
    pub(super) held: Vec<Result<RtcEvent>>,
    pub(super) ended: bool,
}

pub(super) async fn attach(state: &GatewayState) -> Result<Attached> {
    let bootstrap = state
        .client
        .create_rtc_session(state.options.session.clone())
        .await?;
    let mut call = state.client.attach_rtc(&bootstrap.session_id).await?;
    let events = call.events().ok_or(Error::Closed(CloseReason::Ended))?;
    Ok(Attached {
        bootstrap,
        call: Arc::new(call),
        events,
    })
}

pub(super) async fn configure(
    state: &GatewayState,
    request: UpgradeRequest,
    call: &Arc<RtcCall>,
    events: &mut RtcEvents,
) -> std::result::Result<Admitted, BoxError> {
    let Some(hook) = &state.options.on_session else {
        call.configure(SessionConfig::default()).await?;
        return Ok(Admitted {
            tee: Tee(None),
            held: Vec::new(),
            ended: false,
        });
    };
    let (sender, receiver) = mpsc::channel(EVENT_BACKLOG);
    let session = GatewaySession {
        uri: request.uri,
        headers: request.headers,
        call: call.clone(),
        events: Box::pin(ReceiverStream::new(receiver)),
    };
    let mut tee = Tee(Some(sender));
    let mut held = Vec::new();
    let mut running = hook(session);
    let mut reading = true;
    let mut ended = false;
    loop {
        tokio::select! {
            outcome = &mut running => {
                outcome?;
                return Ok(Admitted { tee, held, ended });
            }
            item = events.next(), if reading => match item {
                Some(_) if held.len() >= EVENT_BACKLOG => return Err(SETUP_OVERFLOW.into()),
                Some(item) => {
                    ended |= item.is_err();
                    tee.deliver(&item);
                    held.push(item);
                }
                None => {
                    tee.close();
                    reading = false;
                    ended = true;
                }
            },
        }
    }
}
