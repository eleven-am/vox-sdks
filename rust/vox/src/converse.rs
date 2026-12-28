//! The PCM call: `ConversationService.Converse`.

use crate::client::Client;
use crate::conversation::pump::{self, EventStream, Pump};
use crate::conversation::{
    CallCore, Command, ConversationCommands, Event, PendingStarts, SessionConfig, SessionCreated,
    event_from,
};
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::conversation_service_client::ConversationServiceClient;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_stream::wrappers::ReceiverStream;

/// How long [`Client::converse`] waits for `SessionCreated`.
pub const DEFAULT_SESSION_TIMEOUT: Duration = Duration::from_secs(5);

const OUTBOUND_BACKLOG: usize = 64;
const CLOSE_TIMEOUT: Duration = Duration::from_secs(10);

/// The ordered stream of a call's events; it ends when Vox ends the call.
pub type Events = EventStream<Event>;

/// A PCM conversation with Vox over one gRPC stream.
///
/// The call ends with its stream: when Vox ends it, [`Conversation::events`] ends and every later
/// command fails with [`Error::Closed`]. There is no reconnect; open a new call instead.
///
/// The caller is the audio player. It must play `AudioDelta` audio and obey `AudioSuspend`,
/// `AudioResume` and `AudioClear`; Vox does not pace or discard audio on the device. The device
/// must also do acoustic echo cancellation before sending microphone audio, or Vox hears its own
/// voice. The commands of [`ConversationCommands`] are available on this type.
pub struct Conversation {
    outbound: mpsc::Sender<proto::ConverseClientMessage>,
    pending: Arc<PendingStarts>,
    events: Option<Events>,
    reader: JoinHandle<()>,
    session: SessionCreated,
}

impl Client {
    /// Opens a PCM call configured by `config`, waiting up to [`DEFAULT_SESSION_TIMEOUT`] for `SessionCreated`.
    ///
    /// Sends `session_update` first, as Vox requires. See [`Client::converse_within`].
    pub async fn converse(&self, config: SessionConfig) -> Result<Conversation> {
        self.converse_within(config, DEFAULT_SESSION_TIMEOUT).await
    }

    /// Opens a PCM call, waiting up to `timeout` for `SessionCreated`.
    ///
    /// Fails with [`Error::Timeout`]`("session created")` when it does not arrive in time,
    /// [`Error::Protocol`] when the first event is anything else (including an `Error` event for a
    /// refused configuration, whose code and message the detail repeats), [`Error::Closed`] when
    /// Vox ends the stream first, and the token and RPC errors of any call.
    pub async fn converse_within(
        &self,
        config: SessionConfig,
        timeout: Duration,
    ) -> Result<Conversation> {
        let (outbound, backlog) = mpsc::channel(OUTBOUND_BACKLOG);
        let first = proto::ConverseClientMessage::from(Command::Configure(config));
        outbound.send(first).await.map_err(|_| Error::Closed)?;
        let request = self.request(ReceiverStream::new(backlog)).await?;
        let mut stream = ConversationServiceClient::new(self.channel())
            .converse(request)
            .await?
            .into_inner();
        let created = tokio::time::timeout(timeout, stream.message())
            .await
            .map_err(|_| Error::Timeout("session created"))??
            .ok_or(Error::Closed)?;
        let session = expect_session_created(event_from(created)?)?;
        let pending = Arc::new(PendingStarts::default());
        let Pump { events, task } = pump::spawn(stream, event_from, pending.clone());
        Ok(Conversation {
            outbound,
            pending,
            events: Some(events),
            reader: task,
            session,
        })
    }
}

impl Conversation {
    /// The settings Vox reports in effect; authoritative over what was requested.
    pub fn session(&self) -> &SessionCreated {
        &self.session
    }

    /// Sends 16-bit little-endian mono PCM; `sample_rate` defaults to the session's rate.
    ///
    /// Fails with [`Error::Closed`] once the call has ended.
    pub async fn send_audio(&self, pcm16: Vec<u8>, sample_rate: Option<u32>) -> Result<()> {
        let append = proto::ConversationAudioAppend {
            pcm16,
            sample_rate: sample_rate.unwrap_or_default(),
        };
        self.send(proto::ConverseClientMessage {
            msg: Some(proto::converse_client_message::Msg::AudioAppend(append)),
        })
        .await
    }

    /// Takes the single ordered event stream; returns `None` if it was already taken.
    ///
    /// Events are queued without limit from the moment the call opens, so none are lost before
    /// this is called. Stream items fail with [`Error::Rpc`] if the transport breaks and with
    /// [`Error::Protocol`] for a message the contract forbids; the stream continues after the
    /// latter.
    pub fn events(&mut self) -> Option<Events> {
        self.events.take()
    }

    /// Half-closes the call and waits for Vox to finish and end the stream.
    ///
    /// Events not yet read stay readable from a stream taken earlier. Fails with
    /// [`Error::Timeout`]`("conversation close")` if Vox does not end the stream in time.
    pub async fn close(self) -> Result<()> {
        drop(self.outbound);
        tokio::time::timeout(CLOSE_TIMEOUT, self.reader)
            .await
            .map_err(|_| Error::Timeout("conversation close"))?
            .map_err(|_| Error::Closed)
    }

    async fn send(&self, message: proto::ConverseClientMessage) -> Result<()> {
        if self.pending.is_closed() {
            return Err(Error::Closed);
        }
        self.outbound.send(message).await.map_err(|_| Error::Closed)
    }
}

impl CallCore for Conversation {
    fn pending(&self) -> &PendingStarts {
        &self.pending
    }

    async fn send_command(&self, command: Command) -> Result<()> {
        self.send(command.into()).await
    }
}

impl ConversationCommands for Conversation {}

fn expect_session_created(first: Event) -> Result<SessionCreated> {
    match first {
        Event::SessionCreated(created) => Ok(created),
        Event::Error(error) => Err(Error::Protocol(format!(
            "Vox refused the session configuration with {}: {}",
            error.code.as_str(),
            error.message
        ))),
        other => Err(Error::Protocol(format!(
            "the call must open with session_created, Vox sent {other:?}"
        ))),
    }
}
