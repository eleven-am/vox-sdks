//! Commands a client sends during a conversation, shared by PCM and WebRTC calls.

use super::event::SessionCreated;
use crate::json::JsonObject;
use serde::Serialize;

/// Session settings sent with [`Command::Configure`]; unset fields use Vox's defaults.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SessionConfig {
    /// Speech recognition model.
    pub stt_model: Option<String>,
    /// Speech synthesis model.
    pub tts_model: Option<String>,
    /// Voice id.
    pub voice: Option<String>,
    /// Language code.
    pub language: Option<String>,
    /// Sample rate of the PCM sent and received, in hertz.
    pub sample_rate: Option<u32>,
    /// Turn-taking profile name.
    pub turn_profile: Option<String>,
    /// Ask for per-word timings on final transcripts; false leaves Vox's default.
    pub include_word_timestamps: bool,
    /// Ask for the typed speech context on final transcripts; false leaves Vox's default.
    pub speech_context: bool,
    /// Ask for turn previews; check `SessionCreated::turn_previews` before relying on them.
    pub turn_previews: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct RequestedFlags {
    pub(crate) include_word_timestamps: bool,
    pub(crate) speech_context: bool,
}

impl RequestedFlags {
    pub(crate) fn apply_to(self, created: &mut SessionCreated) {
        created.include_word_timestamps = self.include_word_timestamps;
        created.speech_context = self.speech_context;
    }
}

impl From<&SessionConfig> for RequestedFlags {
    fn from(config: &SessionConfig) -> Self {
        Self {
            include_word_timestamps: config.include_word_timestamps,
            speech_context: config.speech_context,
        }
    }
}

/// Per-response output overrides.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ResponseOutput {
    /// Synthesis model.
    pub model: Option<String>,
    /// Voice id.
    pub voice: Option<String>,
    /// Language code.
    pub language: Option<String>,
    /// Speaking-rate multiplier.
    pub speed: Option<f32>,
    /// Model-specific parameters.
    pub params: Option<JsonObject>,
}

/// Request to start an assistant response.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ResponseStart {
    /// Caller-chosen generation id; the SDK generates a UUID v4 when absent.
    pub generation_id: Option<String>,
    /// Whether the user may interrupt this response; Vox's default when absent.
    pub allow_interruptions: Option<bool>,
    /// Output overrides for this response.
    pub output: Option<ResponseOutput>,
    /// Generation this response replaces.
    pub supersedes_generation_id: Option<String>,
}

/// A command sent to Vox during a conversation.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    /// Applies session settings; Vox expects this before audio or responses.
    Configure(SessionConfig),
    /// Starts a response; the SDK assigns a generation id before sending when none is given.
    StartResponse(ResponseStart),
    /// Adds text to a response.
    AppendText {
        /// The text to speak.
        text: String,
        /// Target generation; the active one when absent.
        generation: Option<String>,
    },
    /// Tells Vox no more text follows for a response.
    Commit {
        /// Target generation; the active one when absent.
        generation: Option<String>,
    },
    /// Abandons a response.
    Cancel {
        /// Target generation; the active one when absent.
        generation: Option<String>,
    },
}
