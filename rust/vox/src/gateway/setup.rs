//! Opening the Vox side of a browser session and running the application's session hook.

use super::{GatewaySession, GatewayState, SessionHook, UpgradeRequest};
use crate::conversation::pump::EVENT_BACKLOG;
use crate::conversation::{ConversationCommands, SessionConfig};
use crate::error::Result;
use crate::error::{BoxError, CloseReason, Error};
use crate::rtc::{RtcBootstrap, RtcCall, RtcEvents};
use crate::rtc_event::RtcEvent;
use futures_util::StreamExt;
use futures_util::future::BoxFuture;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until};
use tokio_stream::wrappers::ReceiverStream;

const ENDED_GRACE: Duration = Duration::from_secs(2);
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
    let (mut tee, mut running) = match &state.options.on_session {
        Some(hook) => hooked(hook, request, call),
        None => (Tee(None), default_update(call.clone())),
    };
    let mut held = Vec::new();
    let mut reading = true;
    let mut ended = false;
    let mut finished = false;
    let mut failed_by_end = false;
    let mut give_up_at: Option<Instant> = None;
    loop {
        if finished && (!failed_by_end || !reading) {
            return Ok(Admitted { tee, held, ended });
        }
        tokio::select! {
            outcome = &mut running, if !finished => {
                finished = true;
                if let Err(failure) = outcome {
                    if !(ended || call.has_ended()) {
                        return Err(failure);
                    }
                    failed_by_end = true;
                    ended = true;
                    give_up_at.get_or_insert_with(ended_deadline);
                }
            }
            () = sleep_until(give_up_at.unwrap_or_else(Instant::now)), if give_up_at.is_some() => {
                tee.close();
                return Ok(Admitted { tee, held, ended: true });
            }
            item = events.next(), if reading => match item {
                Some(_) if held.len() >= EVENT_BACKLOG => return Err(SETUP_OVERFLOW.into()),
                Some(item) => {
                    ended |= item.is_err();
                    if ended {
                        give_up_at.get_or_insert_with(ended_deadline);
                    }
                    tee.deliver(&item);
                    held.push(item);
                }
                None => {
                    tee.close();
                    reading = false;
                    ended = true;
                    give_up_at.get_or_insert_with(ended_deadline);
                }
            },
        }
    }
}

type Running = BoxFuture<'static, std::result::Result<(), BoxError>>;

fn hooked(hook: &SessionHook, request: UpgradeRequest, call: &Arc<RtcCall>) -> (Tee, Running) {
    let (sender, receiver) = mpsc::channel(EVENT_BACKLOG);
    let session = GatewaySession {
        uri: request.uri,
        headers: request.headers,
        call: call.clone(),
        events: Box::pin(ReceiverStream::new(receiver)),
    };
    (Tee(Some(sender)), hook(session))
}

fn default_update(call: Arc<RtcCall>) -> Running {
    Box::pin(async move {
        call.configure(SessionConfig::default()).await?;
        Ok(())
    })
}

fn ended_deadline() -> Instant {
    Instant::now() + ENDED_GRACE
}
