//! Events Vox sends during a conversation, shared by PCM and WebRTC calls.

use super::codes::{ErrorCode, TurnState};
use super::command::ResponseOutput;
use super::policy::TurnPolicy;
use crate::speech_context::SpeechContext;
use crate::transcription::Word;
use serde::Serialize;

/// One event of a conversation, in the order Vox sent it.
///
/// Serialized, an event is `{"type": <wire name>, "data": {...}}` with the browser-facing wire
/// names of the conversation event guide.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", content = "data")]
pub enum Event {
    /// The session is configured; carries the settings in effect.
    #[serde(rename = "session.created")]
    SessionCreated(SessionCreated),
    /// The user started speaking.
    #[serde(rename = "input_audio_buffer.speech_started")]
    SpeechStarted {
        /// Milliseconds from the start of the session.
        timestamp_ms: u32,
    },
    /// The user stopped speaking.
    #[serde(rename = "input_audio_buffer.speech_stopped")]
    SpeechStopped {
        /// Milliseconds from the start of the session.
        timestamp_ms: u32,
    },
    /// Caption text for speech in progress.
    #[serde(rename = "conversation.item.input_audio_transcription.delta")]
    TranscriptDelta {
        /// The new text.
        delta: String,
        /// Start in milliseconds.
        start_ms: u32,
        /// End in milliseconds.
        end_ms: u32,
    },
    /// A completed user turn; the only event that authorizes acting on it.
    #[serde(rename = "conversation.item.input_audio_transcription.completed")]
    TranscriptDone(TranscriptDone),
    /// A draft transcript of a turn that may still continue.
    #[serde(rename = "turn.preview")]
    TurnPreview {
        /// Session-scoped preview id.
        preview_id: u64,
        /// Transcript snapshot.
        transcript: String,
        /// Start in milliseconds.
        start_ms: u32,
        /// End in milliseconds.
        end_ms: u32,
    },
    /// A preview is void because speech resumed.
    #[serde(rename = "turn.preview.revoked")]
    TurnPreviewRevoked {
        /// The revoked preview id.
        preview_id: u64,
    },
    /// The turn detector's end-of-utterance estimate; a tuning aid.
    #[serde(rename = "turn.eou.predicted")]
    TurnEouPredicted(TurnEouPredicted),
    /// The turn state changed.
    #[serde(rename = "turn.state_changed")]
    StateChanged {
        /// The new state.
        state: TurnState,
        /// The state before.
        previous_state: TurnState,
    },
    /// Vox accepted a response start.
    #[serde(rename = "response.created")]
    ResponseCreated(ResponseCreated),
    /// Vox received the commit of a response.
    #[serde(rename = "response.committed")]
    ResponseCommitted {
        /// The response id.
        response_id: String,
        /// The generation id.
        generation_id: String,
    },
    /// Synthesized audio for the caller to play; never forwarded to browsers.
    #[serde(skip)]
    AudioDelta(AudioDelta),
    /// Drop buffered audio of a response immediately.
    #[serde(rename = "response.audio.clear")]
    AudioClear {
        /// The response id.
        response_id: String,
        /// The generation id.
        generation_id: String,
        /// Why the audio is cleared.
        reason: String,
        /// The generation that replaced this one, if any.
        superseded_by_generation_id: Option<String>,
    },
    /// Silence playback reversibly without discarding buffered audio.
    #[serde(rename = "response.audio.suspend")]
    AudioSuspend(PlaybackCandidate),
    /// Restore playback silenced by `AudioSuspend`.
    #[serde(rename = "response.audio.resume")]
    AudioResume(PlaybackCandidate),
    /// A possible barge-in began.
    #[serde(rename = "interruption.detected")]
    InterruptionDetected(Interruption),
    /// A possible barge-in was rejected; resume normal playback.
    #[serde(rename = "interruption.false_positive")]
    InterruptionFalsePositive(Interruption),
    /// A response was cancelled.
    #[serde(rename = "response.cancelled")]
    ResponseCancelled {
        /// The response id.
        response_id: String,
        /// The generation id.
        generation_id: String,
        /// Why it was cancelled.
        reason: String,
        /// The generation that replaced this one, if any.
        superseded_by_generation_id: Option<String>,
    },
    /// The text actually spoken before a response ended.
    #[serde(rename = "response.spoken_text.resolved")]
    ResponseSpokenText {
        /// The response id.
        response_id: String,
        /// The generation id.
        generation_id: String,
        /// Text that was spoken.
        spoken_text: String,
        /// How the spoken text relates to the full text.
        partial_status: String,
        /// Milliseconds of audio played.
        played_audio_ms: u32,
    },
    /// Vox sent the last packet of a response; the device may not have played it yet.
    #[serde(rename = "response.done")]
    ResponseDone {
        /// The response id.
        response_id: String,
        /// The generation id.
        generation_id: String,
    },
    /// A command failed or the session hit an error.
    #[serde(rename = "error")]
    Error(ErrorEvent),
}

/// Settings in effect after `session_update`; Vox's report is authoritative.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SessionCreated {
    /// Canonical turn profile.
    pub turn_profile: String,
    /// The turn-taking policy in effect, when Vox reports one.
    pub policy: Option<TurnPolicy>,
    /// Whether turn previews are enabled.
    pub turn_previews: bool,
    /// Turn detector in use.
    pub turn_detector: String,
    /// Speech recognition model.
    pub stt_model: String,
    /// Speech synthesis model.
    pub tts_model: String,
    /// Voice id.
    pub voice: String,
    /// Language code.
    pub language: String,
    /// Sample rate in hertz.
    pub sample_rate: u32,
    /// Voice activity detector in use.
    pub vad_backend: String,
    /// Whether the update this answers asked for per-word timings; the SDK's record of the
    /// request, not part of Vox's report.
    pub include_word_timestamps: bool,
    /// Whether the update this answers asked for the speech context; the SDK's record of the
    /// request, not part of Vox's report.
    pub speech_context: bool,
}

/// A completed user turn.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TranscriptDone {
    /// The final text.
    pub transcript: String,
    /// Language code.
    pub language: String,
    /// Start in milliseconds.
    pub start_ms: u32,
    /// End in milliseconds.
    pub end_ms: u32,
    /// End-of-utterance probability when Vox reports one.
    pub eou_probability: Option<f32>,
    /// Word timings; empty unless requested.
    pub words: Vec<Word>,
    /// Present when requested, produced, well formed and of a supported version;
    /// otherwise omitted, and the transcript is still delivered.
    pub speech_context: Option<SpeechContext>,
    /// The preview this final matches, when an eligible draft existed.
    pub preview_id: Option<u64>,
}

/// The turn detector's end-of-utterance estimate.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TurnEouPredicted {
    /// Estimated probability the user finished.
    pub probability: f32,
    /// Threshold the probability was compared with.
    pub threshold: f32,
    /// The detector's decision.
    pub decision: String,
    /// The action taken.
    pub action: String,
    /// Endpointing delay in milliseconds.
    pub delay_ms: u32,
    /// Detector name.
    pub turn_detector: String,
    /// Start in milliseconds.
    pub start_ms: u32,
    /// End in milliseconds.
    pub end_ms: u32,
}

/// Vox accepted a response start.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ResponseCreated {
    /// Vox's id for the response.
    pub response_id: String,
    /// The generation id of the start.
    pub generation_id: String,
    /// The output settings in effect.
    pub output: ResponseOutput,
    /// The generation this response replaces, if any.
    pub supersedes_generation_id: Option<String>,
}

/// A piece of synthesized audio.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioDelta {
    /// 16-bit little-endian mono PCM.
    pub audio: Vec<u8>,
    /// Sample rate in hertz.
    pub sample_rate: u32,
    /// The response the audio belongs to.
    pub response_id: String,
    /// Position of this delta within the response.
    pub sequence: u32,
}

/// Identifies the playback a suspend or resume applies to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlaybackCandidate {
    /// The response id.
    pub response_id: String,
    /// The interruption candidate id.
    pub candidate_id: u64,
    /// The generation id.
    pub generation_id: String,
}

/// A barge-in candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Interruption {
    /// The response being interrupted.
    pub response_id: String,
    /// Milliseconds of voice activity so far.
    pub vad_active_ms: u32,
    /// Transcript so far.
    pub partial_transcript: String,
    /// The generation id.
    pub generation_id: String,
    /// Why a candidate was rejected; absent on detections.
    pub reason: Option<String>,
}

/// An `error` event: a failed command or a session failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErrorEvent {
    /// Human-readable description; not stable API.
    pub message: String,
    /// Stable machine-readable code.
    pub code: ErrorCode,
    /// Whether the session remains usable.
    pub recoverable: bool,
    /// The generation the error concerns, when it concerns one.
    pub generation_id: Option<String>,
}
