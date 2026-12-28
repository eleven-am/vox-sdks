//! The WebRTC call: `RtcService`.

use crate::client::Client;
use crate::conversation::pump::{self, EventStream, Pump};
use crate::conversation::{
    CallCore, Command, ConversationCommands, ErrorCode, Link, PendingStarts, RequestedFlags,
    non_empty,
};
use crate::error::{Error, Result};
use crate::opening::{Opened, Opening};
use crate::proto;
use crate::proto::rtc_control_client_message::Msg;
use crate::proto::rtc_control_server_message::Msg as ServerMsg;
use crate::proto::rtc_service_client::RtcServiceClient;
use crate::rtc_event::{IceCandidate, RtcEvent, rtc_event_from};
use std::sync::Arc;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

/// How long [`Client::attach_rtc`] waits for Vox to confirm the attachment.
pub const DEFAULT_ATTACH_TIMEOUT: Duration = Duration::from_secs(10);

const OFFER_TYPE: &str = "offer";

/// The ordered stream of a WebRTC call's events; it ends when Vox ends the control stream.
pub type RtcEvents = EventStream<RtcEvent>;

/// Settings for [`Client::create_rtc_session`].
#[derive(Debug, Clone, Default)]
pub struct RtcSessionOptions {
    /// Whether Vox forwards conversation events to the browser's data channel; Vox's default when absent.
    pub browser_events: Option<bool>,
}

/// A STUN or TURN server the browser should use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IceServer {
    /// Server URLs.
    pub urls: Vec<String>,
    /// TURN username, when the server needs one.
    pub username: Option<String>,
    /// TURN credential, when the server needs one.
    pub credential: Option<String>,
}

/// A created WebRTC session, ready for the browser and for [`Client::attach_rtc`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtcBootstrap {
    /// The session id.
    pub session_id: String,
    /// When the session expires, as Vox formats it.
    pub expires_at: String,
    /// How long the creator has to attach, in seconds.
    pub attach_ttl_seconds: u32,
    /// ICE servers for the browser's peer connection.
    pub ice_servers: Vec<IceServer>,
}

/// The backend's control stream for one Vox-hosted WebRTC session.
///
/// Only the creator of a session may attach to it. Vox does not let a backend reattach after its
/// control stream drops, a known Vox gap; this SDK does not fake a reconnect, so a dropped stream
/// ends the call and the session must be recreated. `ResponseDone` means Vox sent the last packet
/// of a response, not that the device played it. The commands of [`ConversationCommands`] are
/// available on this type.
pub struct RtcCall {
    link: Link<proto::RtcControlClientMessage>,
    events: Option<RtcEvents>,
    provider: String,
    requested: Mutex<RequestedFlags>,
}

impl Client {
    /// Creates a WebRTC session with `RtcService.CreateSession`.
    ///
    /// Creates server-side state that expires after `attach_ttl_seconds` unless attached. Fails
    /// with the token and RPC errors of any call.
    pub async fn create_rtc_session(&self, options: RtcSessionOptions) -> Result<RtcBootstrap> {
        let request = proto::RtcCreateSessionRequest {
            browser_events: options.browser_events,
        };
        let response = RtcServiceClient::new(self.channel())
            .create_session(self.request(request).await?)
            .await?
            .into_inner();
        Ok(RtcBootstrap {
            session_id: response.session_id,
            expires_at: response.expires_at,
            attach_ttl_seconds: response.attach_ttl_seconds,
            ice_servers: response
                .ice_servers
                .into_iter()
                .map(ice_server_from)
                .collect(),
        })
    }

    /// Opens the control stream of `session_id`, waiting up to [`DEFAULT_ATTACH_TIMEOUT`] for `attached`.
    ///
    /// See [`Client::attach_rtc_within`].
    pub async fn attach_rtc(&self, session_id: &str) -> Result<RtcCall> {
        self.attach_rtc_within(session_id, DEFAULT_ATTACH_TIMEOUT)
            .await
    }

    /// Opens the control stream of `session_id`, waiting up to `timeout` for `attached`, connecting included.
    ///
    /// Sends `attach` first, as Vox requires. Fails with [`Error::Timeout`], [`Error::CommandRejected`]
    /// when Vox answers the attach with an error, [`Error::Protocol`] when the first message is
    /// anything else, [`Error::Rpc`] when Vox refuses the attachment with a status (for instance to
    /// a caller that did not create the session), [`Error::Closed`] when Vox ends the stream
    /// first, and the token errors of any call. Messages of a variant this SDK does not know are skipped.
    pub async fn attach_rtc_within(&self, session_id: &str, timeout: Duration) -> Result<RtcCall> {
        let attach = proto::RtcControlAttach {
            session_id: session_id.to_owned(),
        };
        let opening = Opening {
            first_message: proto::RtcControlClientMessage {
                msg: Some(Msg::Attach(attach)),
            },
            decode_first: attach_reply,
            within: timeout,
            step: "rtc attached",
        };
        let Opened {
            outbound,
            stream,
            first: provider,
        } = self
            .open_stream(opening, |channel, request| async move {
                RtcServiceClient::new(channel).control(request).await
            })
            .await?;
        let pending = Arc::new(PendingStarts::default());
        let Pump { events, task } = pump::spawn(stream, rtc_event_from, pending.clone());
        Ok(RtcCall {
            link: Link::new(outbound, task, pending),
            events: Some(events),
            provider,
            requested: Mutex::new(RequestedFlags::default()),
        })
    }
}

impl RtcCall {
    pub(crate) fn requested_flags(&self) -> RequestedFlags {
        *self
            .requested
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The media provider Vox reported when attaching.
    pub fn provider(&self) -> &str {
        &self.provider
    }

    /// Sends the browser's SDP offer; `restart` asks for an ICE restart.
    ///
    /// `generation` numbers the negotiation and is echoed by the answer and candidates. Vox's
    /// answer arrives as [`RtcEvent::Answer`]. Fails with [`Error::InvalidArgument`] when `sdp` is
    /// blank and with [`Error::Closed`] once the call has ended.
    pub async fn send_offer(
        &self,
        sdp: &str,
        restart: bool,
        generation: Option<u64>,
    ) -> Result<()> {
        if sdp.trim().is_empty() {
            return Err(Error::InvalidArgument("an offer needs an SDP".to_owned()));
        }
        let offer = proto::RtcControlOffer {
            offer: Some(proto::RtcSessionDescription {
                r#type: OFFER_TYPE.to_owned(),
                sdp: sdp.to_owned(),
            }),
            restart,
            generation,
        };
        self.send(Msg::Offer(offer)).await
    }

    /// Sends one trickled browser ICE candidate.
    pub async fn send_candidate(&self, candidate: IceCandidate) -> Result<()> {
        let message = proto::RtcIceCandidate {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_m_line_index: candidate.sdp_m_line_index,
            username_fragment: candidate.username_fragment,
            generation: candidate.generation,
        };
        self.send(Msg::Candidate(message)).await
    }

    /// Tells Vox the browser has no more candidates for the negotiation of `generation`.
    pub async fn send_candidates_complete(&self, generation: Option<u64>) -> Result<()> {
        let message = proto::RtcIceCandidatesComplete { generation };
        self.send(Msg::CandidatesComplete(message)).await
    }

    /// Relays an application event to the browser's data channel.
    ///
    /// Vox gives `name` and `payload` no meaning. Fails with [`Error::Closed`] once the call has ended.
    pub async fn send_client_event(&self, name: &str, payload: &serde_json::Value) -> Result<()> {
        let event = proto::RtcClientEvent {
            event: name.to_owned(),
            payload_json: payload.to_string(),
        };
        self.send(Msg::ClientEvent(event)).await
    }

    /// Takes the single ordered event stream; returns `None` if it was already taken.
    ///
    /// Up to 4,096 undelivered events are buffered from the moment the call attaches. If the
    /// caller falls further behind, the call ends and the stream finishes with [`Error::Closed`].
    /// Items fail with [`Error::Closed`] if the transport breaks, with [`Error::Rpc`] for a status
    /// Vox sent, and with [`Error::Protocol`] for a known message whose payload is malformed,
    /// which also ends the call. Messages of a variant this SDK does not know are skipped. The
    /// response helpers never depend on this stream being read.
    pub fn events(&mut self) -> Option<RtcEvents> {
        self.events.take()
    }

    /// Asks Vox to end the session with `reason`, waits up to five seconds for Vox to end the
    /// stream, then cancels it.
    ///
    /// Vox answers with [`RtcEvent::Closed`] before it ends the stream. Calling it again is safe.
    pub async fn close(&self, reason: &str) {
        let close = proto::RtcControlClose {
            reason: reason.to_owned(),
        };
        self.link
            .end_with(proto::RtcControlClientMessage {
                msg: Some(Msg::Close(close)),
            })
            .await;
    }

    async fn send(&self, message: Msg) -> Result<()> {
        self.link
            .send(proto::RtcControlClientMessage { msg: Some(message) })
            .await
    }
}

impl CallCore for RtcCall {
    fn pending(&self) -> &PendingStarts {
        self.link.pending()
    }

    async fn send_command(&self, command: Command) -> Result<()> {
        let requested = match &command {
            Command::Configure(config) => Some(RequestedFlags::from(config)),
            _ => None,
        };
        self.link.send(command.into()).await?;
        if let Some(flags) = requested {
            *self
                .requested
                .lock()
                .unwrap_or_else(PoisonError::into_inner) = flags;
        }
        Ok(())
    }
}

impl ConversationCommands for RtcCall {}

fn ice_server_from(server: proto::RtcIceServer) -> IceServer {
    IceServer {
        urls: server.urls,
        username: non_empty(server.username),
        credential: non_empty(server.credential),
    }
}

fn attach_reply(message: proto::RtcControlServerMessage) -> Result<Option<String>> {
    match message.msg {
        None => Ok(None),
        Some(ServerMsg::Attached(attached)) => Ok(Some(attached.provider)),
        Some(ServerMsg::Error(refusal)) => Err(Error::CommandRejected {
            code: ErrorCode::from_wire(&refusal.code),
            message: refusal.message,
            recoverable: refusal.recoverable,
        }),
        Some(other) => Err(Error::Protocol(format!(
            "the control stream must open with attached, Vox sent {other:?}"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conversation::SessionConfig;
    use tokio::sync::mpsc;

    #[tokio::test]
    async fn a_configuration_that_was_not_written_is_not_remembered() {
        let (outbound, receiver) = mpsc::channel(1);
        drop(receiver);
        let call = RtcCall {
            link: Link::new(
                outbound,
                tokio::spawn(async {}),
                Arc::new(PendingStarts::default()),
            ),
            events: None,
            provider: String::new(),
            requested: Mutex::new(RequestedFlags::default()),
        };
        let config = SessionConfig {
            include_word_timestamps: true,
            speech_context: true,
            ..Default::default()
        };
        let written = call.configure(config).await;
        assert!(
            written.is_err() && call.requested_flags() == RequestedFlags::default(),
            "input: configure on a queue that refuses the write; got {written:?} and {:?}, want an error and no remembered flags",
            call.requested_flags()
        );
    }
}
