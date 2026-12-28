//! Whole-audio transcription through `TranscriptionService.Transcribe`.

use crate::client::Client;
use crate::error::{Error, Result};
use crate::proto;
use crate::proto::transcription_service_client::TranscriptionServiceClient;
use crate::speech_context::SpeechContext;

/// Largest audio payload Vox accepts over gRPC, in bytes; larger audio belongs on the HTTP route.
pub const MAX_AUDIO_BYTES: usize = 64 * 1024 * 1024;

/// A word with its time range.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Word {
    /// The word as transcribed.
    pub word: String,
    /// Start in milliseconds from the start of the audio.
    pub start_ms: i32,
    /// End in milliseconds from the start of the audio.
    pub end_ms: i32,
    /// Recognition confidence when Vox reports one.
    pub confidence: Option<f32>,
}

/// A stretch of transcribed speech.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Segment {
    /// The segment text.
    pub text: String,
    /// Start in milliseconds from the start of the audio.
    pub start_ms: i32,
    /// End in milliseconds from the start of the audio.
    pub end_ms: i32,
    /// Word timings; empty unless word timestamps were requested.
    pub words: Vec<Word>,
}

/// Settings for [`Client::transcribe`]; every field defaults to Vox's own default.
#[derive(Debug, Clone, Default)]
pub struct TranscribeOptions {
    /// Speech model name.
    pub model: Option<String>,
    /// Language code such as `en`.
    pub language: Option<String>,
    /// Ask for per-word timings.
    pub word_timestamps: bool,
    /// Container or codec hint such as `wav` when the audio is not raw PCM.
    pub format_hint: Option<String>,
    /// Ask for the typed speech context.
    pub speech_context: bool,
}

/// The result of [`Client::transcribe`].
#[derive(Debug, Clone, PartialEq)]
pub struct Transcript {
    /// The model that produced the text.
    pub model: String,
    /// The full transcript.
    pub text: String,
    /// The detected or requested language.
    pub language: String,
    /// Audio length in milliseconds.
    pub duration_ms: i32,
    /// Time Vox spent processing, in milliseconds.
    pub processing_ms: i32,
    /// Segments in order.
    pub segments: Vec<Segment>,
    /// Present when requested, produced, well formed and of a supported version;
    /// otherwise omitted, and the transcript is still delivered.
    pub speech_context: Option<SpeechContext>,
}

impl Client {
    /// Transcribes `audio` with `TranscriptionService.Transcribe`.
    ///
    /// Fails locally with [`Error::InvalidArgument`] when `audio` exceeds [`MAX_AUDIO_BYTES`], with
    /// [`Error::TokenUnavailable`] or [`Error::InvalidToken`] when no valid token is available,
    /// and with [`Error::Rpc`] when Vox rejects the call. It has no other side effects.
    pub async fn transcribe(
        &self,
        audio: Vec<u8>,
        options: TranscribeOptions,
    ) -> Result<Transcript> {
        if audio.len() > MAX_AUDIO_BYTES {
            return Err(Error::InvalidArgument(format!(
                "audio is {} bytes, over the {MAX_AUDIO_BYTES}-byte gRPC limit; use the HTTP route",
                audio.len()
            )));
        }
        let request = self.request(transcribe_request(audio, options)).await?;
        let response = TranscriptionServiceClient::new(self.channel())
            .transcribe(request)
            .await?
            .into_inner();
        Ok(transcript_from(response))
    }
}

fn transcribe_request(audio: Vec<u8>, options: TranscribeOptions) -> proto::TranscribeRequest {
    proto::TranscribeRequest {
        audio,
        model: options.model.unwrap_or_default(),
        language: options.language.unwrap_or_default(),
        word_timestamps: options.word_timestamps,
        temperature: 0.0,
        format_hint: options.format_hint.unwrap_or_default(),
        speech_context: options.speech_context,
    }
}

fn transcript_from(response: proto::TranscribeResponse) -> Transcript {
    Transcript {
        model: response.model,
        text: response.text,
        language: response.language,
        duration_ms: response.duration_ms,
        processing_ms: response.processing_ms,
        segments: response.segments.into_iter().map(segment_from).collect(),
        speech_context: SpeechContext::from_wire(response.speech_context),
    }
}

pub(crate) fn segment_from(segment: proto::TranscriptSegment) -> Segment {
    Segment {
        text: segment.text,
        start_ms: segment.start_ms,
        end_ms: segment.end_ms,
        words: segment.words.into_iter().map(word_from).collect(),
    }
}

pub(crate) fn word_from(word: proto::WordTimestamp) -> Word {
    Word {
        word: word.word,
        start_ms: word.start_ms,
        end_ms: word.end_ms,
        confidence: word.confidence,
    }
}
