//! The conversation model shared by PCM calls and WebRTC calls: commands, events and response helpers.

mod codes;
mod command;
mod commands;
mod decode;
mod encode;
mod event;
mod pending;
pub(crate) mod pump;

pub use codes::{ErrorCode, TurnState};
pub use command::{Command, ResponseOutput, ResponseStart, SessionConfig};
pub use commands::{ConversationCommands, DEFAULT_RESPONSE_START_TIMEOUT};
pub(crate) use decode::event_from;
pub use event::{
    AudioDelta, ErrorEvent, Event, Interruption, PlaybackCandidate, ResponseCreated,
    SessionCreated, TranscriptDone, TurnEouPredicted,
};
pub use pending::{Accepted, Rejected, StartOutcome};
pub(crate) use pending::{CallCore, PendingStarts};
