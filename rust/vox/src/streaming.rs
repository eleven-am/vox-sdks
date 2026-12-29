//! Live transcription through `StreamingService.StreamTranscribe`.

use crate::audio::{check_config_rate, check_opus, pcm_rate_on_wire};
use crate::client::Client;
use crate::error::{CloseReason, Error, Result};
use crate::opening::{Opened, Opening};
use crate::proto;
use crate::proto::stream_input::Msg as Input;
use crate::proto::stream_output::Msg as Output;
use crate::proto::streaming_service_client::StreamingServiceClient;
use crate::speech_context::SpeechContext;
use crate::terminal::{Terminal, recording_the_end};
use crate::transcription::{Segment, Word, segment_from, word_from};
use futures_util::StreamExt;
use futures_util::stream::BoxStream;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

/// How long [`Client::stream_transcription`] waits for Vox's ready signal.
pub const DEFAULT_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// Stream of transcription events; it ends when Vox ends the stream.
pub type TranscriptionEvents = BoxStream<'static, Result<TranscriptionEvent>>;

/// Settings sent as the first message of a transcription stream.
#[derive(Debug, Clone, Default)]
pub struct StreamConfig {
    /// Language code such as `en`.
    pub language: Option<String>,
    /// Sample rate of the PCM sent with [`TranscriptionInput::send_pcm`] when none is given per frame.
    pub sample_rate: Option<u32>,
    /// Speech model name.
    pub model: Option<String>,
    /// Ask for partial transcripts.
    pub partials: bool,
    /// Window length Vox uses for partials, in milliseconds.
    pub partial_window_ms: Option<u32>,
    /// Interval between partials, in milliseconds.
    pub partial_stride_ms: Option<u32>,
    /// Ask for per-word timings on final transcripts.
    pub include_word_timestamps: bool,
    /// Ask for the typed speech context on final transcripts.
    pub speech_context: bool,
}

/// A finished transcript for one stretch of speech.
#[derive(Debug, Clone, PartialEq)]
pub struct FinalTranscript {
    /// The transcript text.
    pub text: String,
    /// Start in milliseconds from the start of the stream.
    pub start_ms: u32,
    /// End in milliseconds from the start of the stream.
    pub end_ms: u32,
    /// Length of the audio decoded, in milliseconds.
    pub audio_duration_ms: u32,
    /// Time Vox spent decoding, in milliseconds.
    pub processing_duration_ms: u32,
    /// The model that produced the text.
    pub model: String,
    /// End-of-utterance probability when Vox reports one.
    pub eou_probability: Option<f32>,
    /// Word timings; empty unless requested.
    pub words: Vec<Word>,
    /// Segments in order.
    pub segments: Vec<Segment>,
    /// Present when requested, produced, well formed and of a supported version;
    /// otherwise omitted, and the transcript is still delivered.
    pub speech_context: Option<SpeechContext>,
}

/// One event from a transcription stream.
#[derive(Debug, Clone, PartialEq)]
pub enum TranscriptionEvent {
    /// Speech began at `ms` from the start of the stream.
    SpeechStarted {
        /// Milliseconds from the start of the stream.
        ms: u32,
    },
    /// Speech ended at `ms` from the start of the stream.
    SpeechStopped {
        /// Milliseconds from the start of the stream.
        ms: u32,
    },
    /// A provisional transcript that a later event may revise.
    Partial {
        /// The provisional text.
        text: String,
        /// Start in milliseconds from the start of the stream.
        start_ms: u32,
        /// End in milliseconds from the start of the stream.
        end_ms: u32,
    },
    /// A finished transcript.
    Final(FinalTranscript),
    /// Vox reported a stream error.
    Error {
        /// Human-readable description; not stable API.
        message: String,
    },
}

/// Sending half of a transcription stream.
///
/// Every send fails with [`Error::Closed`] once the event stream has reported its end or its
/// first failure, so the write after an observed end never succeeds.
#[derive(Debug)]
pub struct TranscriptionInput {
    frames: mpsc::Sender<proto::StreamInput>,
    terminal: Arc<Terminal>,
}

impl TranscriptionInput {
    /// Sends 16-bit little-endian mono PCM; `sample_rate` overrides the configured rate for this
    /// frame and fails with [`Error::InvalidArgument`] when it is zero.
    pub async fn send_pcm(&self, pcm16: Vec<u8>, sample_rate: Option<u32>) -> Result<()> {
        let frame = proto::AudioFrame {
            pcm16,
            sample_rate: pcm_rate_on_wire(sample_rate)?,
        };
        self.send(Input::Audio(frame)).await
    }

    /// Sends one Opus packet recorded at `sample_rate` with `channels` channels; zero means Vox's
    /// default of 48 kHz mono.
    ///
    /// Fails with [`Error::InvalidArgument`] for an empty or oversized packet, a rate other than
    /// 8, 12, 16, 24 or 48 kHz, or more than two channels.
    pub async fn send_opus(&self, data: Vec<u8>, sample_rate: u32, channels: u32) -> Result<()> {
        check_opus(data.len(), sample_rate, channels)?;
        let frame = proto::OpusFrame {
            data,
            sample_rate,
            channels,
        };
        self.send(Input::OpusFrame(frame)).await
    }

    /// Sends container-encoded audio, such as `wav`, named by `format`.
    pub async fn send_encoded(&self, data: Vec<u8>, format: &str) -> Result<()> {
        let frame = proto::EncodedAudioFrame {
            data,
            format: format.to_owned(),
        };
        self.send(Input::EncodedAudio(frame)).await
    }

    /// Sends end-of-stream and half-closes; Vox then flushes remaining transcripts and ends the stream.
    pub async fn finish(self) -> Result<()> {
        self.send(Input::EndOfStream(proto::EndOfStream {})).await
    }

    async fn send(&self, message: Input) -> Result<()> {
        if let Some(reason) = self.terminal.closed() {
            return Err(Error::Closed(reason));
        }
        self.frames
            .send(proto::StreamInput { msg: Some(message) })
            .await
            .map_err(|_| Error::Closed(CloseReason::Ended))
    }
}

impl Client {
    /// Opens a transcription stream, waiting up to [`DEFAULT_READY_TIMEOUT`] for Vox's ready signal.
    ///
    /// See [`Client::stream_transcription_within`].
    pub async fn stream_transcription(
        &self,
        config: StreamConfig,
    ) -> Result<(TranscriptionInput, TranscriptionEvents)> {
        self.stream_transcription_within(config, DEFAULT_READY_TIMEOUT)
            .await
    }

    /// Opens `StreamingService.StreamTranscribe`, sends `config` first and waits up to `timeout`
    /// for Vox's ready signal, connecting included.
    ///
    /// Returns the sending half and the ordered event stream. Fails with [`Error::Timeout`] without
    /// a ready signal in time, with [`Error::InvalidArgument`] for a sample rate outside 8-48 kHz,
    /// with [`Error::Protocol`] when the first message is not ready, and
    /// with the token and RPC errors of any call. Messages of a variant this SDK does not know are
    /// skipped; an interrupted stream yields [`Error::Closed`]. The event stream ends after its
    /// first failure.
    pub async fn stream_transcription_within(
        &self,
        config: StreamConfig,
        timeout: Duration,
    ) -> Result<(TranscriptionInput, TranscriptionEvents)> {
        check_config_rate(config.sample_rate)?;
        let opening = Opening {
            first_message: proto::StreamInput {
                msg: Some(Input::Config(config_message(config))),
            },
            decode_first: ready_from,
            within: timeout,
            step: "stream ready",
        };
        let Opened {
            outbound, stream, ..
        } = self
            .open_stream(opening, |channel, request| async move {
                StreamingServiceClient::new(channel)
                    .stream_transcribe(request)
                    .await
            })
            .await?;
        let events = stream
            .filter_map(|message| async move {
                match message {
                    Ok(message) => event_from(message).transpose(),
                    Err(status) => Some(Err(Error::from_stream(status))),
                }
            })
            .boxed();
        let terminal = Arc::new(Terminal::default());
        let events = recording_the_end(events, terminal.clone());
        let input = TranscriptionInput {
            frames: outbound,
            terminal,
        };
        Ok((input, events))
    }
}

fn ready_from(message: proto::StreamOutput) -> Result<Option<()>> {
    match message.msg {
        None => Ok(None),
        Some(Output::Ready(_)) => Ok(Some(())),
        Some(other) => Err(Error::Protocol(format!(
            "stream must open with ready, Vox sent {other:?}"
        ))),
    }
}

fn config_message(config: StreamConfig) -> proto::StreamConfig {
    proto::StreamConfig {
        language: config.language.unwrap_or_default(),
        sample_rate: config.sample_rate.unwrap_or_default(),
        model: config.model.unwrap_or_default(),
        partials: config.partials,
        partial_window_ms: config.partial_window_ms.unwrap_or_default(),
        partial_stride_ms: config.partial_stride_ms.unwrap_or_default(),
        include_word_timestamps: config.include_word_timestamps,
        temperature: 0.0,
        speech_context: config.speech_context,
    }
}

fn event_from(message: proto::StreamOutput) -> Result<Option<TranscriptionEvent>> {
    let event = match message.msg {
        Some(Output::SpeechStarted(started)) => TranscriptionEvent::SpeechStarted {
            ms: started.timestamp_ms,
        },
        Some(Output::SpeechStopped(stopped)) => TranscriptionEvent::SpeechStopped {
            ms: stopped.timestamp_ms,
        },
        Some(Output::Transcript(result)) => transcript_event(result),
        Some(Output::Error(error)) => TranscriptionEvent::Error {
            message: error.message,
        },
        Some(Output::Ready(_)) => return Err(Error::Protocol("Vox sent ready twice".to_owned())),
        None => return Ok(None),
    };
    Ok(Some(event))
}

fn transcript_event(result: proto::StreamTranscriptResult) -> TranscriptionEvent {
    if result.is_partial {
        return TranscriptionEvent::Partial {
            text: result.text,
            start_ms: result.start_ms,
            end_ms: result.end_ms,
        };
    }
    TranscriptionEvent::Final(FinalTranscript {
        text: result.text,
        start_ms: result.start_ms,
        end_ms: result.end_ms,
        audio_duration_ms: result.audio_duration_ms,
        processing_duration_ms: result.processing_duration_ms,
        model: result.model,
        eou_probability: result.eou_probability,
        words: result.words.into_iter().map(word_from).collect(),
        segments: result.segments.into_iter().map(segment_from).collect(),
        speech_context: SpeechContext::from_wire(result.speech_context),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_write_after_an_observed_end_is_closed_even_while_the_channel_is_open() {
        let (frames, _receiver) = mpsc::channel(8);
        let terminal = Arc::new(Terminal::default());
        let input = TranscriptionInput {
            frames,
            terminal: terminal.clone(),
        };
        let mut events = recording_the_end(
            futures_util::stream::empty::<Result<()>>().boxed(),
            terminal,
        );
        assert!(events.next().await.is_none(), "input: an empty stream");
        let written = input.send_pcm(vec![0; 2], None).await;
        assert!(
            matches!(written, Err(Error::Closed(CloseReason::Ended))),
            "input: write right after the events ended; got {written:?}, want Closed(Ended)"
        );
    }
}
