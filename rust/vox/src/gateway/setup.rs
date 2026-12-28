//! Opening and ending the Vox side of a browser session.

use super::{GatewaySession, GatewayState, UpgradeRequest};
use crate::conversation::pump::EVENT_BACKLOG;
use crate::conversation::{ConversationCommands, SessionConfig};
use crate::error::Result;
use crate::error::{BoxError, CloseReason, Error};
use crate::rtc::{RtcBootstrap, RtcCall, RtcEvents};
use crate::rtc_event::RtcEvent;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

pub(super) struct Attached {
    pub(super) bootstrap: RtcBootstrap,
    pub(super) call: Arc<RtcCall>,
    pub(super) events: RtcEvents,
}

pub(super) type Tee = mpsc::Sender<Result<RtcEvent>>;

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
) -> std::result::Result<Option<Tee>, BoxError> {
    let Some(hook) = &state.options.on_session else {
        call.configure(SessionConfig::default()).await?;
        return Ok(None);
    };
    let (tee, receiver) = mpsc::channel(EVENT_BACKLOG);
    let session = GatewaySession {
        uri: request.uri,
        headers: request.headers,
        call: call.clone(),
        events: Box::pin(ReceiverStream::new(receiver)),
    };
    hook(session).await?;
    Ok(Some(tee))
}
