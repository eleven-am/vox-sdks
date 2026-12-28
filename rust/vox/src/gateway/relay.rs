//! One browser connection: session setup, the message loop and teardown.

use super::browser::{Browser, CLOSE_GOING_AWAY, CLOSE_INTERNAL_ERROR, CLOSE_NORMAL};
use super::protocol::{BrowserCommand, BrowserOffer, Envelope, Rejection, parse_envelope};
use super::setup::{Attached, Tee, attach, configure};
use super::wire::{self, Translation};
use super::{ActiveGuard, GatewayState, UpgradeRequest};
use crate::error::{Error, Result};
use crate::rtc::{RtcCall, RtcEvents};
use crate::rtc_event::{IceCandidate, RtcEvent};
use axum::extract::ws::{Message, WebSocket};
use futures_util::StreamExt;
use futures_util::stream::SplitStream;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;
use tokio::sync::watch::error::RecvError;

const REASON_BROWSER_GONE: &str = "browser_disconnected";
const REASON_READY_FAILED: &str = "gateway_ready_failed";
const REASON_VOX_ENDED: &str = "vox_stream_ended";

enum Flow {
    Continue,
    Stop,
}

pub(super) async fn serve(
    socket: WebSocket,
    request: UpgradeRequest,
    state: Arc<GatewayState>,
    _active: ActiveGuard,
) {
    let (sender, receiver) = socket.split();
    let mut browser = Browser::new(sender);
    let mut shutdown = state.shutdown.subscribe();
    let Some(attached) = start_session(&state, &mut browser, &shutdown).await else {
        return;
    };
    let Attached {
        bootstrap,
        call,
        mut events,
    } = attached;
    let admitted = tokio::select! {
        admitted = configure(&state, request, &call, &mut events) => admitted,
        reason = shutdown_reason(&mut shutdown) => {
            browser.close(CLOSE_GOING_AWAY, &reason).await;
            call.close(&reason).await;
            return;
        }
    };
    let admitted = match admitted {
        Ok(admitted) => admitted,
        Err(failure) => {
            let refusal = failure.to_string();
            browser.refuse(&refusal).await;
            call.close(&refusal).await;
            return;
        }
    };
    if admitted.ended || call.has_ended() {
        end_before_ready(&state, &mut browser, &call, &admitted.held).await;
        return;
    }
    let ready = wire::ready_data(&bootstrap);
    if browser.send(None, wire::KIND_READY, ready).await.is_err() {
        call.close(REASON_READY_FAILED).await;
        return;
    }
    let relay = Relay {
        state,
        call,
        browser,
        tee: admitted.tee,
        held: admitted.held,
        session_id: bootstrap.session_id,
        pending_offer: None,
        generated_offer: false,
        reason: REASON_BROWSER_GONE.to_owned(),
    };
    relay.run(receiver, events, shutdown).await;
}

async fn end_before_ready(
    state: &GatewayState,
    browser: &mut Browser,
    call: &RtcCall,
    held: &[Result<RtcEvent>],
) {
    let reason = ending_reason(state, held);
    browser.close(CLOSE_INTERNAL_ERROR, &reason).await;
    call.close(&reason).await;
}

fn ending_reason(state: &GatewayState, held: &[Result<RtcEvent>]) -> String {
    for item in held {
        match item {
            Err(error) => {
                state.report(error);
                return error.to_string();
            }
            Ok(RtcEvent::Closed { reason }) => return reason.clone(),
            Ok(_) => {}
        }
    }
    REASON_VOX_ENDED.to_owned()
}

async fn start_session(
    state: &GatewayState,
    browser: &mut Browser,
    shutdown: &watch::Receiver<Option<String>>,
) -> Option<Attached> {
    let pending_shutdown = shutdown.borrow().clone();
    if let Some(reason) = pending_shutdown {
        browser.close(CLOSE_GOING_AWAY, &reason).await;
        return None;
    }
    match attach(state).await {
        Ok(attached) => Some(attached),
        Err(error) => {
            state.report(&error);
            browser
                .refuse("RTC gateway could not start a session")
                .await;
            None
        }
    }
}

async fn shutdown_reason(shutdown: &mut watch::Receiver<Option<String>>) -> String {
    let reason = shutdown
        .wait_for(Option::is_some)
        .await
        .map(|reason| reason.clone().unwrap_or_default());
    match reason {
        Ok(reason) => reason,
        Err(_) => std::future::pending().await,
    }
}

struct Relay {
    state: Arc<GatewayState>,
    call: Arc<RtcCall>,
    browser: Browser,
    tee: Tee,
    held: Vec<Result<RtcEvent>>,
    session_id: String,
    pending_offer: Option<String>,
    generated_offer: bool,
    reason: String,
}

impl Relay {
    async fn run(
        mut self,
        mut receiver: SplitStream<WebSocket>,
        mut events: RtcEvents,
        mut shutdown: watch::Receiver<Option<String>>,
    ) {
        if self.replay_held().await {
            self.call.close(&self.reason).await;
            return;
        }
        loop {
            let flow = tokio::select! {
                changed = shutdown.changed() => self.on_shutdown(changed, &shutdown).await,
                message = receiver.next() => self.on_browser(message).await,
                event = events.next() => self.on_vox(event).await,
            };
            if matches!(flow, Flow::Stop) {
                break;
            }
        }
        self.call.close(&self.reason).await;
    }

    async fn replay_held(&mut self) -> bool {
        for item in std::mem::take(&mut self.held) {
            if matches!(self.dispatch(item).await, Flow::Stop) {
                return true;
            }
        }
        false
    }

    async fn on_shutdown(
        &mut self,
        changed: std::result::Result<(), RecvError>,
        shutdown: &watch::Receiver<Option<String>>,
    ) -> Flow {
        let reason = match changed {
            Ok(()) => shutdown.borrow().clone(),
            Err(_) => None,
        };
        let Some(reason) = reason else {
            return Flow::Stop;
        };
        self.browser.close(CLOSE_GOING_AWAY, &reason).await;
        self.reason = reason;
        Flow::Stop
    }

    async fn on_browser(
        &mut self,
        message: Option<std::result::Result<Message, axum::Error>>,
    ) -> Flow {
        match message {
            Some(Ok(Message::Text(text))) => self.on_text(text.as_str()).await,
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => Flow::Continue,
            Some(Ok(Message::Binary(_))) => {
                let rejection = Rejection::plain("RTC gateway accepts text JSON only");
                self.reply_rejection(None, &rejection).await
            }
            Some(Ok(Message::Close(_)) | Err(_)) | None => Flow::Stop,
        }
    }

    async fn on_text(&mut self, text: &str) -> Flow {
        let envelope = match parse_envelope(text) {
            Ok(envelope) => envelope,
            Err(rejection) => return self.reply_rejection(None, &rejection).await,
        };
        match self.execute(&envelope).await {
            Ok(()) => Flow::Continue,
            Err(rejection) => {
                if self.pending_offer.as_deref() == Some(envelope.id.as_str()) {
                    self.pending_offer = None;
                }
                self.reply_rejection(Some(&envelope.id), &rejection).await
            }
        }
    }

    async fn execute(&mut self, envelope: &Envelope) -> std::result::Result<(), Rejection> {
        match envelope.command()? {
            BrowserCommand::Offer(offer) => self.offer(envelope.id.clone(), offer).await,
            BrowserCommand::Candidate {
                candidate,
                generation,
            } => self.candidate(candidate, generation).await,
            BrowserCommand::Close { reason } => {
                self.call.close(&reason).await;
                Ok(())
            }
        }
    }

    async fn offer(
        &mut self,
        id: String,
        offer: BrowserOffer,
    ) -> std::result::Result<(), Rejection> {
        if self.pending_offer.is_some() {
            return Err(Rejection::plain("An RTC offer is already pending"));
        }
        self.pending_offer = Some(id);
        self.call
            .send_offer(&offer.sdp, offer.restart, offer.generation)
            .await
            .map_err(rejection_from)?;
        self.generated_offer = offer.generation.is_some();
        Ok(())
    }

    async fn candidate(
        &self,
        candidate: Option<IceCandidate>,
        generation: Option<u64>,
    ) -> std::result::Result<(), Rejection> {
        if self.generated_offer && generation.is_none() {
            return Err(Rejection::invalid(
                "rtc.ice_candidate requires generation for a generated RTC negotiation",
            ));
        }
        let Some(candidate) = candidate else {
            return self
                .call
                .send_candidates_complete(generation)
                .await
                .map_err(rejection_from);
        };
        self.call
            .send_candidate(IceCandidate {
                generation,
                ..candidate
            })
            .await
            .map_err(rejection_from)
    }

    async fn on_vox(&mut self, item: Option<Result<RtcEvent>>) -> Flow {
        let Some(item) = item else {
            self.browser
                .close(CLOSE_INTERNAL_ERROR, REASON_VOX_ENDED)
                .await;
            return Flow::Stop;
        };
        self.tee.deliver(&item);
        self.dispatch(item).await
    }

    async fn dispatch(&mut self, item: Result<RtcEvent>) -> Flow {
        match item {
            Ok(event) => self.relay_event(event).await,
            Err(error) => {
                self.state.report(&error);
                self.browser
                    .close(CLOSE_INTERNAL_ERROR, &error.to_string())
                    .await;
                Flow::Stop
            }
        }
    }

    async fn relay_event(&mut self, event: RtcEvent) -> Flow {
        let correlated = match &event {
            RtcEvent::Answer { .. } | RtcEvent::SignalingError(_) => self.pending_offer.take(),
            _ => None,
        };
        let ended = match &event {
            RtcEvent::Closed { reason } => Some(reason.clone()),
            _ => None,
        };
        let frame = match wire::translate(&event, &self.session_id) {
            Translation::Forward(frame) => frame,
            Translation::Skip => return Flow::Continue,
            Translation::Malformed(detail) => return self.reply_malformed(&detail).await,
        };
        if self
            .browser
            .send(correlated.as_deref(), &frame.kind, frame.data)
            .await
            .is_err()
        {
            return Flow::Stop;
        }
        let Some(reason) = ended else {
            return Flow::Continue;
        };
        self.browser.close(CLOSE_NORMAL, &reason).await;
        self.reason = reason;
        Flow::Stop
    }

    async fn reply_rejection(&mut self, id: Option<&str>, rejection: &Rejection) -> Flow {
        let mut data = json!({"message": rejection.message});
        if let Some(code) = rejection.code {
            data["code"] = Value::String(code.to_owned());
        }
        self.reply_error(id, data).await
    }

    async fn reply_malformed(&mut self, detail: &str) -> Flow {
        self.reply_error(None, json!({"message": detail})).await
    }

    async fn reply_error(&mut self, id: Option<&str>, data: Value) -> Flow {
        match self.browser.send(id, wire::KIND_ERROR, data).await {
            Ok(()) => Flow::Continue,
            Err(_) => Flow::Stop,
        }
    }
}

fn rejection_from(error: Error) -> Rejection {
    Rejection::plain(error.to_string())
}
