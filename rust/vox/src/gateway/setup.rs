//! Opening and ending the Vox side of a browser session.

use super::{GatewaySession, GatewayState};
use crate::error::Error;
use crate::rtc::{RtcBootstrap, RtcCall, RtcEvents, RtcSessionOptions};
use crate::rtc_event::RtcEvent;
use axum::http::HeaderMap;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use tokio::sync::mpsc;

pub(super) struct ActiveGuard(Arc<GatewayState>);

impl ActiveGuard {
    pub(super) fn enter(state: &Arc<GatewayState>) -> Self {
        state.active.fetch_add(1, Ordering::AcqRel);
        Self(state.clone())
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if self.0.active.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.drained.notify_waiters();
        }
    }
}

pub(super) struct Attached {
    pub(super) bootstrap: RtcBootstrap,
    pub(super) call: Arc<RtcCall>,
}

pub(super) async fn attach(state: &GatewayState) -> Result<(Attached, RtcEvents), Error> {
    let options = RtcSessionOptions {
        browser_events: state.options.browser_events,
    };
    let bootstrap = state.client.create_rtc_session(options).await?;
    let mut call = state.client.attach_rtc(&bootstrap.session_id).await?;
    let events = call.events().ok_or(Error::Closed)?;
    let call = Arc::new(call);
    Ok((Attached { bootstrap, call }, events))
}

pub(super) async fn run_hook(
    state: &GatewayState,
    headers: HeaderMap,
    call: &Arc<RtcCall>,
) -> Result<Option<mpsc::UnboundedSender<RtcEvent>>, String> {
    let Some(hook) = &state.options.on_session else {
        return Ok(None);
    };
    let (tee, events) = mpsc::unbounded_channel();
    let session = GatewaySession {
        headers,
        call: call.clone(),
        events,
    };
    hook(session).await.map_err(|error| error.to_string())?;
    Ok(Some(tee))
}

pub(super) async fn end_call(state: &GatewayState, call: &RtcCall, reason: &str) {
    match call.close(reason).await {
        Ok(()) | Err(Error::Closed) => {}
        Err(error) => state.report(&error),
    }
}
