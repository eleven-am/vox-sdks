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
    call.reader_caught_up().await;
    let already_ended = call.has_ended();
    let (mut tee, mut running) = match &state.options.on_session {
        _ if already_ended => (Tee(None), Box::pin(std::future::ready(Ok(()))) as Running),
        Some(hook) => hooked_session(hook, request, call),
        None => (Tee(None), default_update(call.clone())),
    };
    let mut held = Vec::new();
    let mut finished = already_ended;
    let mut rejected_by_end = already_ended;
    loop {
        if finished && !rejected_by_end {
            rejected_by_end = ended_once_caught_up(call).await;
        }
        if finished && !rejected_by_end {
            return Ok(Admitted {
                tee,
                held,
                ended: false,
            });
        }
        tokio::select! {
            outcome = &mut running, if !finished => {
                finished = true;
                rejected_by_end = refusal_is_the_end(outcome, call)?;
            }
            item = events.next() => {
                let ended = match item {
                    Some(item) => hold(&mut tee, &mut held, item)?,
                    None => true,
                };
                if ended {
                    tee.close();
                    return Ok(Admitted { tee, held, ended: true });
                }
            }
        }
    }
}

async fn ended_once_caught_up(call: &RtcCall) -> bool {
    call.reader_caught_up().await;
    call.has_ended()
}

fn is_end(error: &Error, call: &RtcCall) -> bool {
    matches!(error, Error::Closed(_))
        || call
            .ending_failure()
            .is_some_and(|recorded| recorded.to_string() == error.to_string())
}

fn refusal_is_the_end(
    outcome: std::result::Result<(), BoxError>,
    call: &RtcCall,
) -> std::result::Result<bool, BoxError> {
    match outcome {
        Ok(()) => Ok(false),
        Err(failure)
            if failure
                .downcast_ref::<Error>()
                .is_some_and(|error| is_end(error, call)) =>
        {
            Ok(true)
        }
        Err(failure) => Err(failure),
    }
}

fn hold(
    tee: &mut Tee,
    held: &mut Vec<Result<RtcEvent>>,
    item: Result<RtcEvent>,
) -> std::result::Result<bool, BoxError> {
    if held.len() >= EVENT_BACKLOG {
        return Err(SETUP_OVERFLOW.into());
    }
    let terminal = matches!(&item, Err(_) | Ok(RtcEvent::Closed { .. }));
    tee.deliver(&item);
    held.push(item);
    Ok(terminal)
}

type Running = BoxFuture<'static, std::result::Result<(), BoxError>>;

fn hooked_session(
    hook: &SessionHook,
    request: UpgradeRequest,
    call: &Arc<RtcCall>,
) -> (Tee, Running) {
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
