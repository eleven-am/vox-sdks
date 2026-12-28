//! Live transcription through `StreamingService.StreamTranscribe`.

use crate::client::Client;
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::stream_input::Msg as Input;
use crate::proto::stream_output::Msg as Output;
use crate::proto::streaming_service_client::StreamingServiceClient;
use crate::speech_context::SpeechContext;
use crate::transcription::{Segment, Word, segment_from, word_from};
use futures_util::StreamExt;
use futures_util::stream::BoxStream;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

const INPUT_BACKLOG: usize = 64;
const READY_TIMEOUT: Duration = Duration::from_secs(10);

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
    /// Present when requested and produced.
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
/// Every send fails with [`Error::Closed`] once Vox has ended the stream.
#[derive(Debug)]
pub struct TranscriptionInput {
    frames: mpsc::Sender<proto::StreamInput>,
}

impl TranscriptionInput {
    /// Sends 16-bit little-endian mono PCM; `sample_rate` overrides the configured rate for this frame.
    pub async fn send_pcm(&self, pcm16: Vec<u8>, sample_rate: Option<u32>) -> Result<()> {
        let frame = proto::AudioFrame {
            pcm16,
            sample_rate: sample_rate.unwrap_or_default(),
        };
        self.send(Input::Audio(frame)).await
    }

    /// Sends one Opus packet recorded at `sample_rate` with `channels` channels.
    pub async fn send_opus(&self, data: Vec<u8>, sample_rate: u32, channels: u32) -> Result<()> {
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
        self.frames
            .send(proto::StreamInput { msg: Some(message) })
            .await
            .map_err(|_| Error::Closed)
    }
}

impl Client {
    /// Opens `StreamingService.StreamTranscribe`, sends `config` first and waits for Vox's ready signal.
    ///
    /// Returns the sending half and the ordered event stream. Fails with
    /// [`Error::Timeout`]`("stream ready")` after ten seconds without a ready signal, with
    /// [`Error::Protocol`] when the first message is not ready, and with the token and RPC
    /// errors of any call.
    pub async fn stream_transcription(
        &self,
        config: StreamConfig,
    ) -> Result<(TranscriptionInput, TranscriptionEvents)> {
        let (frames, backlog) = mpsc::channel(INPUT_BACKLOG);
        let input = TranscriptionInput { frames };
        input.send(Input::Config(config_message(config))).await?;
        let request = self.request(ReceiverStream::new(backlog)).await?;
        let mut stream = StreamingServiceClient::new(self.channel())
            .stream_transcribe(request)
            .await?
            .into_inner();
        let first = tokio::time::timeout(READY_TIMEOUT, stream.message())
            .await
            .map_err(|_| Error::Timeout("stream ready"))??
            .ok_or(Error::Closed)?;
        match first.msg {
            Some(Output::Ready(_)) => {}
            other => {
                return Err(Error::Protocol(format!(
                    "stream must open with ready, Vox sent {other:?}"
                )));
            }
        }
        let events = stream.map(|message| event_from(message?)).boxed();
        Ok((input, events))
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

fn event_from(message: proto::StreamOutput) -> Result<TranscriptionEvent> {
    match message.msg {
        Some(Output::SpeechStarted(started)) => Ok(TranscriptionEvent::SpeechStarted {
            ms: started.timestamp_ms,
        }),
        Some(Output::SpeechStopped(stopped)) => Ok(TranscriptionEvent::SpeechStopped {
            ms: stopped.timestamp_ms,
        }),
        Some(Output::Transcript(result)) => Ok(transcript_event(result)),
        Some(Output::Error(error)) => Ok(TranscriptionEvent::Error {
            message: error.message,
        }),
        Some(Output::Ready(_)) => Err(Error::Protocol("Vox sent ready twice".to_owned())),
        None => Err(Error::Protocol(
            "Vox sent an empty stream message".to_owned(),
        )),
    }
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
