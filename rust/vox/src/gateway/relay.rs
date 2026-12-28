//! One browser connection: session setup, the message loop and teardown.

use super::GatewayState;
use super::browser::{Browser, CLOSE_GOING_AWAY, CLOSE_NORMAL};
use super::protocol::{
    BrowserCandidate, BrowserCommand, BrowserOffer, Envelope, Rejection, parse_envelope,
};
use super::setup::{ActiveGuard, attach, end_call, run_hook};
use super::wire::{self, Translation};
use crate::error::Error;
use crate::rtc::{RtcCall, RtcEvents};
use crate::rtc_event::{IceCandidate, RtcEvent};
use axum::extract::ws::{Message, WebSocket};
use axum::http::HeaderMap;
use futures_util::StreamExt;
use futures_util::stream::SplitStream;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::{mpsc, watch};

const REASON_BROWSER_GONE: &str = "browser_disconnected";
const REASON_HOOK_FAILED: &str = "session_hook_failed";
const REASON_READY_FAILED: &str = "gateway_ready_failed";

enum Flow {
    Continue,
    Stop,
}

pub(super) async fn serve(socket: WebSocket, headers: HeaderMap, state: Arc<GatewayState>) {
    let _active = ActiveGuard::enter(&state);
    let (sender, receiver) = socket.split();
    let mut browser = Browser::new(sender);
    let shutdown = state.shutdown.subscribe();
    let pending_shutdown = shutdown.borrow().clone();
    if let Some(reason) = pending_shutdown {
        browser.close(CLOSE_GOING_AWAY, &reason).await;
        return;
    }
    let (attached, events) = match attach(&state).await {
        Ok(opened) => opened,
        Err(error) => {
            state.report(&error);
            browser
                .refuse("RTC gateway could not start a session")
                .await;
            return;
        }
    };
    let tee = match run_hook(&state, headers, &attached.call).await {
        Ok(tee) => tee,
        Err(message) => {
            browser.refuse(&message).await;
            end_call(&state, &attached.call, REASON_HOOK_FAILED).await;
            return;
        }
    };
    let ready = wire::ready_data(&attached.bootstrap);
    if browser.send(None, wire::KIND_READY, ready).await.is_err() {
        end_call(&state, &attached.call, REASON_READY_FAILED).await;
        return;
    }
    let relay = Relay {
        state,
        call: attached.call,
        browser,
        tee,
        pending_offer: None,
        generated_offer: false,
        close_requested: false,
        reason: REASON_BROWSER_GONE.to_owned(),
    };
    relay.run(receiver, events, shutdown).await;
}

struct Relay {
    state: Arc<GatewayState>,
    call: Arc<RtcCall>,
    browser: Browser,
    tee: Option<mpsc::UnboundedSender<RtcEvent>>,
    pending_offer: Option<String>,
    generated_offer: bool,
    close_requested: bool,
    reason: String,
}

impl Relay {
    async fn run(
        mut self,
        mut receiver: SplitStream<WebSocket>,
        mut events: RtcEvents,
        mut shutdown: watch::Receiver<Option<String>>,
    ) {
        loop {
            let flow = tokio::select! {
                changed = shutdown.changed() => self.on_shutdown(changed.is_ok(), &shutdown).await,
                message = receiver.next() => self.on_browser(message).await,
                event = events.next() => self.on_vox(event).await,
            };
            if matches!(flow, Flow::Stop) {
                break;
            }
        }
        if !self.close_requested {
            end_call(&self.state, &self.call, &self.reason).await;
        }
    }

    async fn on_shutdown(
        &mut self,
        changed: bool,
        shutdown: &watch::Receiver<Option<String>>,
    ) -> Flow {
        let Some(reason) = shutdown.borrow().clone().filter(|_| changed) else {
            return Flow::Continue;
        };
        self.browser.close(CLOSE_GOING_AWAY, &reason).await;
        self.reason = reason;
        Flow::Stop
    }

    async fn on_browser(&mut self, message: Option<Result<Message, axum::Error>>) -> Flow {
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

    async fn execute(&mut self, envelope: &Envelope) -> Result<(), Rejection> {
        match envelope.command()? {
            BrowserCommand::Offer(offer) => self.offer(envelope.id.clone(), offer).await,
            BrowserCommand::Candidate {
                candidate,
                generation,
            } => self.candidate(candidate, generation).await,
            BrowserCommand::Close { reason } => {
                self.close_requested = true;
                self.call.close(&reason).await.map_err(rejection_from)
            }
        }
    }

    async fn offer(&mut self, id: String, offer: BrowserOffer) -> Result<(), Rejection> {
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
        candidate: Option<BrowserCandidate>,
        generation: Option<u64>,
    ) -> Result<(), Rejection> {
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
        let candidate = IceCandidate {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_m_line_index: candidate.sdp_m_line_index,
            username_fragment: candidate.username_fragment,
            generation,
        };
        self.call
            .send_candidate(candidate)
            .await
            .map_err(rejection_from)
    }

    async fn on_vox(&mut self, item: Option<Result<RtcEvent, Error>>) -> Flow {
        let Some(item) = item else {
            return Flow::Stop;
        };
        let event = match item {
            Ok(event) => event,
            Err(error) => {
                self.state.report(&error);
                return self.reply_malformed(&error.to_string()).await;
            }
        };
        if let Some(tee) = &self.tee {
            drop(tee.send(event.clone()));
        }
        match wire::translate(&event) {
            Translation::Forward(frame) => self.forward(frame).await,
            Translation::Skip => Flow::Continue,
            Translation::Malformed(detail) => self.reply_malformed(&detail).await,
        }
    }

    async fn forward(&mut self, frame: wire::Frame) -> Flow {
        let correlated =
            frame.kind == wire::KIND_ANSWER || frame.kind == wire::KIND_SIGNALING_ERROR;
        let id = if correlated {
            self.pending_offer.take()
        } else {
            None
        };
        let ended = frame.kind == wire::KIND_SESSION_CLOSED;
        let reason = frame
            .data
            .get("reason")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if self
            .browser
            .send(id.as_deref(), &frame.kind, frame.data)
            .await
            .is_err()
        {
            return Flow::Stop;
        }
        if ended {
            self.close_requested = true;
            self.reason = reason.unwrap_or_else(|| "session_closed".to_owned());
            self.browser.close(CLOSE_NORMAL, &self.reason).await;
            return Flow::Stop;
        }
        Flow::Continue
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
