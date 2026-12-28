//! The WebRTC call: `RtcService`.

use crate::client::Client;
use crate::conversation::pump::{self, EventStream, Pump};
use crate::conversation::{CallCore, Command, ConversationCommands, PendingStarts};
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::rtc_control_client_message::Msg;
use crate::proto::rtc_control_server_message::Msg as ServerMsg;
use crate::proto::rtc_service_client::RtcServiceClient;
use crate::rtc_event::{IceCandidate, RtcEvent, rtc_event_from};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

/// How long [`Client::attach_rtc`] waits for Vox to confirm the attachment.
pub const DEFAULT_ATTACH_TIMEOUT: Duration = Duration::from_secs(10);

const OUTBOUND_BACKLOG: usize = 64;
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
    outbound: mpsc::Sender<proto::RtcControlClientMessage>,
    pending: Arc<PendingStarts>,
    events: Option<RtcEvents>,
    provider: String,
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

    /// Opens the control stream of `session_id`, waiting up to `timeout` for `attached`.
    ///
    /// Sends `attach` first, as Vox requires. Fails with [`Error::Timeout`]`("rtc attached")`,
    /// [`Error::Protocol`] when the first message is not `attached`, [`Error::Rpc`] when Vox
    /// refuses the attachment (for instance to a caller that did not create the session),
    /// [`Error::Closed`] when Vox ends the stream first, and the token errors of any call.
    pub async fn attach_rtc_within(&self, session_id: &str, timeout: Duration) -> Result<RtcCall> {
        let (outbound, backlog) = mpsc::channel(OUTBOUND_BACKLOG);
        let attach = proto::RtcControlAttach {
            session_id: session_id.to_owned(),
        };
        let first = proto::RtcControlClientMessage {
            msg: Some(Msg::Attach(attach)),
        };
        outbound.send(first).await.map_err(|_| Error::Closed)?;
        let request = self.request(ReceiverStream::new(backlog)).await?;
        let mut stream = RtcServiceClient::new(self.channel())
            .control(request)
            .await?
            .into_inner();
        let first = tokio::time::timeout(timeout, stream.message())
            .await
            .map_err(|_| Error::Timeout("rtc attached"))??
            .ok_or(Error::Closed)?;
        let provider = match first.msg {
            Some(ServerMsg::Attached(attached)) => attached.provider,
            other => {
                return Err(Error::Protocol(format!(
                    "the control stream must open with attached, Vox sent {other:?}"
                )));
            }
        };
        let pending = Arc::new(PendingStarts::default());
        let Pump { events, .. } = pump::spawn(stream, rtc_event_from, pending.clone());
        Ok(RtcCall {
            outbound,
            pending,
            events: Some(events),
            provider,
        })
    }
}

impl RtcCall {
    /// The media provider Vox reported when attaching.
    pub fn provider(&self) -> &str {
        &self.provider
    }

    /// Sends the browser's SDP offer; `restart` asks for an ICE restart.
    ///
    /// `generation` numbers the negotiation and is echoed by the answer and candidates. Vox's
    /// answer arrives as [`RtcEvent::Answer`]. Fails with [`Error::Closed`] once the call has ended.
    pub async fn send_offer(
        &self,
        sdp: &str,
        restart: bool,
        generation: Option<u64>,
    ) -> Result<()> {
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
    /// Events are queued without limit from the moment the call attaches. Stream items fail
    /// with [`Error::Rpc`] if the transport breaks and with [`Error::Protocol`] for a message the
    /// contract forbids; the stream continues after the latter.
    pub fn events(&mut self) -> Option<RtcEvents> {
        self.events.take()
    }

    /// Asks Vox to end the session with `reason`.
    ///
    /// Vox answers with [`RtcEvent::Closed`] and ends the stream. Fails with [`Error::Closed`]
    /// when the call has already ended.
    pub async fn close(&self, reason: &str) -> Result<()> {
        let close = proto::RtcControlClose {
            reason: reason.to_owned(),
        };
        self.send(Msg::Close(close)).await
    }

    async fn send(&self, message: Msg) -> Result<()> {
        self.transmit(proto::RtcControlClientMessage { msg: Some(message) })
            .await
    }

    async fn transmit(&self, message: proto::RtcControlClientMessage) -> Result<()> {
        if self.pending.is_closed() {
            return Err(Error::Closed);
        }
        self.outbound.send(message).await.map_err(|_| Error::Closed)
    }
}

impl CallCore for RtcCall {
    fn pending(&self) -> &PendingStarts {
        &self.pending
    }

    async fn send_command(&self, command: Command) -> Result<()> {
        self.transmit(command.into()).await
    }
}

impl ConversationCommands for RtcCall {}

fn ice_server_from(server: proto::RtcIceServer) -> IceServer {
    IceServer {
        urls: server.urls,
        username: Some(server.username).filter(|name| !name.is_empty()),
        credential: Some(server.credential).filter(|secret| !secret.is_empty()),
    }
}
