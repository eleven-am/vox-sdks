//! The conversation model shared by PCM calls and WebRTC calls: commands, events and response helpers.

mod call_commands;
mod codes;
mod command;
mod decode;
mod encode;
mod event;
mod link;
mod pending;
mod policy;
pub(crate) mod pump;

pub(crate) use call_commands::CallCore;
pub use call_commands::{ConversationCommands, DEFAULT_RESPONSE_START_TIMEOUT};
pub use codes::{ErrorCode, TurnState};
pub(crate) use command::RequestedFlags;
pub use command::{Command, ResponseOutput, ResponseStart, SessionConfig};
pub(crate) use decode::{event_from, non_empty};
pub use event::{
    AudioDelta, ErrorEvent, Event, Interruption, PlaybackCandidate, ResponseCreated,
    SessionCreated, TranscriptDone, TurnEouPredicted,
};
pub(crate) use link::Link;
pub(crate) use pending::PendingStarts;
pub use pending::{Accepted, Rejected, StartOutcome};
pub use policy::TurnPolicy;
