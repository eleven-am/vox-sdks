//! The PCM call: `ConversationService.Converse`.

use crate::audio::{check_config_rate, pcm_packet_on_wire};
use crate::client::Client;
use crate::conversation::RequestedFlags;
use crate::conversation::pump::{self, EventStream, Pump};
use crate::conversation::{
    CallCore, Command, ConversationCommands, ErrorEvent, Event, Link, PendingStarts, SessionConfig,
    SessionCreated, event_from,
};
use crate::error::{Error, Result};
use crate::opening::{Opened, Opening};
use crate::proto;
use crate::proto::conversation_service_client::ConversationServiceClient;
use std::sync::Arc;
use std::time::Duration;

/// How long [`Client::converse`] waits for `SessionCreated`.
pub const DEFAULT_SESSION_TIMEOUT: Duration = Duration::from_secs(5);

/// The ordered stream of a call's events; it ends when Vox ends the call.
pub type ConversationEvents = EventStream<Event>;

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
    link: Link<proto::ConverseClientMessage>,
    events: Option<ConversationEvents>,
    session: SessionCreated,
}

impl Client {
    /// Opens a PCM call configured by `config`, waiting up to [`DEFAULT_SESSION_TIMEOUT`] for `SessionCreated`.
    ///
    /// Sends `session_update` first, as Vox requires. See [`Client::converse_within`].
    pub async fn converse(&self, config: SessionConfig) -> Result<Conversation> {
        self.converse_within(config, DEFAULT_SESSION_TIMEOUT).await
    }

    /// Opens a PCM call, waiting up to `timeout` for `SessionCreated`, connecting included.
    ///
    /// Fails with [`Error::InvalidArgument`] when the sample rate is outside 8-48 kHz,
    /// [`Error::CommandRejected`] when Vox answers the configuration with an `error` event (an
    /// unknown model or voice, for instance), [`Error::Timeout`] when `SessionCreated` does not
    /// arrive in time, [`Error::Protocol`] when the first event is anything else,
    /// [`Error::Closed`] when Vox ends the stream first, and the token and RPC errors of any call.
    /// Messages of a variant this SDK does not know are skipped.
    pub async fn converse_within(
        &self,
        config: SessionConfig,
        timeout: Duration,
    ) -> Result<Conversation> {
        check_config_rate(config.sample_rate)?;
        let requested = RequestedFlags::from(&config);
        let opening = Opening {
            first_message: proto::ConverseClientMessage::from(Command::Configure(config)),
            decode_first: event_from,
            within: timeout,
            step: "session created",
        };
        let Opened {
            outbound,
            stream,
            first,
        } = self
            .open_stream(opening, |channel, request| async move {
                ConversationServiceClient::new(channel)
                    .converse(request)
                    .await
            })
            .await?;
        let session = SessionCreated {
            include_word_timestamps: requested.include_word_timestamps,
            speech_context: requested.speech_context,
            ..expect_session_created(first)?
        };
        let pending = Arc::new(PendingStarts::default());
        let Pump { events, task } = pump::spawn(stream, event_from, pending.clone());
        Ok(Conversation {
            link: Link::new(outbound, task, pending),
            events: Some(events),
            session,
        })
    }
}

impl Conversation {
    /// The settings Vox reported when the call opened, authoritative over what was requested.
    /// Later accepted updates are reported by [`ConversationCommands::configure`] and by
    /// `SessionCreated` events.
    pub fn session(&self) -> &SessionCreated {
        &self.session
    }

    /// Sends 16-bit little-endian mono PCM; `sample_rate` defaults to the session's rate.
    ///
    /// Fails with [`Error::InvalidArgument`] for what Vox refuses: an empty packet, a partial
    /// sample, more than 200 ms, or an explicit rate that is not the session's. Fails with
    /// [`Error::Closed`] once the call has ended.
    pub async fn send_audio(&self, pcm16: Vec<u8>, sample_rate: Option<u32>) -> Result<()> {
        let append = proto::ConversationAudioAppend {
            sample_rate: pcm_packet_on_wire(&pcm16, sample_rate, self.session.sample_rate)?,
            pcm16,
        };
        self.link
            .send(proto::ConverseClientMessage {
                msg: Some(proto::converse_client_message::Msg::AudioAppend(append)),
            })
            .await
    }

    /// Takes the single ordered event stream; returns `None` if it was already taken.
    ///
    /// Up to 4,096 undelivered events are buffered from the moment the call opens, so none are
    /// lost before this is called. If the caller falls further behind, the call ends and the
    /// stream finishes with [`Error::Closed`]. Items fail with [`Error::Closed`] if the transport
    /// breaks, with [`Error::Rpc`] for a status Vox sent, and with [`Error::Protocol`] for a
    /// known message whose payload is malformed, which also ends the call. Messages of a variant
    /// this SDK does not know are skipped. The response helpers never depend on this stream being read.
    pub fn events(&mut self) -> Option<ConversationEvents> {
        self.events.take()
    }

    /// Half-closes the call, waits up to five seconds for Vox to end the stream, then cancels it.
    ///
    /// Events already received stay readable from a stream taken earlier. Calling it again is safe.
    pub async fn close(&self) {
        self.link.end().await;
    }
}

impl CallCore for Conversation {
    fn pending(&self) -> &PendingStarts {
        self.link.pending()
    }

    async fn send_command(&self, command: Command) -> Result<()> {
        self.link.send(command.into()).await
    }
}

impl ConversationCommands for Conversation {}

fn expect_session_created(first: Event) -> Result<SessionCreated> {
    match first {
        Event::SessionCreated(created) => Ok(created),
        Event::Error(ErrorEvent {
            code,
            message,
            recoverable,
            ..
        }) => Err(Error::CommandRejected {
            code,
            message,
            recoverable,
        }),
        other => Err(Error::Protocol(format!(
            "the call must open with session_created, Vox sent {other:?}"
        ))),
    }
}
