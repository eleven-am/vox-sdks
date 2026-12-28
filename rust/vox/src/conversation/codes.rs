//! Fixed vocabularies of the conversation protocol, each with a fallback for values Vox adds later.

use serde::{Serialize, Serializer};

/// Machine-readable reason of an error event or signaling error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErrorCode {
    /// `response_start` arrived in a turn state that cannot accept it; retry after the next state event.
    ResponseRejectedTurnState,
    /// `response_start` arrived during active user speech.
    ResponseRejectedUserSpeech,
    /// A delta or commit referenced a generation that is no longer active.
    ResponseStaleGeneration,
    /// `response_start` arrived while another generation was running.
    ResponseAlreadyActive,
    /// Synthesis failed; that response is over but the session remains usable.
    ResponseFailed,
    /// A malformed or inapplicable command payload.
    CommandInvalid,
    /// Vox could not carry out a valid control command.
    CommandFailed,
    /// Unrecoverable session error; close and recreate the session.
    SessionFailed,
    /// A code this SDK version does not know, including the empty code of old servers.
    Unknown(String),
}

impl ErrorCode {
    pub(crate) fn from_wire(code: &str) -> Self {
        match code {
            "response_rejected_turn_state" => Self::ResponseRejectedTurnState,
            "response_rejected_user_speech" => Self::ResponseRejectedUserSpeech,
            "response_stale_generation" => Self::ResponseStaleGeneration,
            "response_already_active" => Self::ResponseAlreadyActive,
            "response_failed" => Self::ResponseFailed,
            "command_invalid" => Self::CommandInvalid,
            "command_failed" => Self::CommandFailed,
            "session_failed" => Self::SessionFailed,
            other => Self::Unknown(other.to_owned()),
        }
    }

    /// The wire spelling of the code.
    pub fn as_str(&self) -> &str {
        match self {
            Self::ResponseRejectedTurnState => "response_rejected_turn_state",
            Self::ResponseRejectedUserSpeech => "response_rejected_user_speech",
            Self::ResponseStaleGeneration => "response_stale_generation",
            Self::ResponseAlreadyActive => "response_already_active",
            Self::ResponseFailed => "response_failed",
            Self::CommandInvalid => "command_invalid",
            Self::CommandFailed => "command_failed",
            Self::SessionFailed => "session_failed",
            Self::Unknown(other) => other,
        }
    }
}

impl Serialize for ErrorCode {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

/// Turn state reported by `StateChanged` events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnState {
    /// No active user or assistant speech.
    Idle,
    /// The user is speaking, or Vox is waiting for a possible continuation.
    Listening,
    /// The user turn is complete and the assistant response is due.
    Thinking,
    /// The assistant is speaking.
    Speaking,
    /// Legacy state kept for wire compatibility.
    Paused,
    /// The user interrupted the assistant.
    Interrupted,
    /// A state this SDK version does not know.
    Unknown(String),
}

impl TurnState {
    pub(crate) fn from_wire(state: &str) -> Self {
        match state {
            "idle" => Self::Idle,
            "listening" => Self::Listening,
            "thinking" => Self::Thinking,
            "speaking" => Self::Speaking,
            "paused" => Self::Paused,
            "interrupted" => Self::Interrupted,
            other => Self::Unknown(other.to_owned()),
        }
    }

    /// The wire spelling of the state.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Idle => "idle",
            Self::Listening => "listening",
            Self::Thinking => "thinking",
            Self::Speaking => "speaking",
            Self::Paused => "paused",
            Self::Interrupted => "interrupted",
            Self::Unknown(other) => other,
        }
    }
}

impl Serialize for TurnState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_and_unknown_codes_round_trip() {
        for wire in ["command_failed", "session_failed", "brand_new_code", ""] {
            assert_eq!(
                ErrorCode::from_wire(wire).as_str(),
                wire,
                "input {wire:?}: got a different spelling back"
            );
        }
        assert_eq!(
            ErrorCode::from_wire("brand_new_code"),
            ErrorCode::Unknown("brand_new_code".into())
        );
    }

    #[test]
    fn known_and_unknown_states_round_trip() {
        for wire in ["idle", "paused", "interrupted", "dreaming"] {
            assert_eq!(
                TurnState::from_wire(wire).as_str(),
                wire,
                "input {wire:?}: got a different spelling back"
            );
        }
    }
}
