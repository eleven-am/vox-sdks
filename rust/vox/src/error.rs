//! The single error type returned by every fallible SDK operation.

use crate::conversation::ErrorCode;
use std::sync::Arc;
use thiserror::Error;
use tonic::Code;

/// Boxed error carried from caller-supplied code, such as a token source.
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Result alias used across the SDK.
pub type Result<T> = std::result::Result<T, Error>;

/// Why a stream or call ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum CloseReason {
    /// Vox ended the stream, or the caller closed it.
    #[error("ended")]
    Ended,
    /// The transport broke while the stream was open.
    #[error("interrupted")]
    Interrupted,
    /// The caller fell more than the event backlog behind, so the call was ended.
    #[error("event consumer stalled")]
    ConsumerStalled,
}

/// Failure of an SDK operation.
///
/// Conversation `error` events are delivered as [`crate::Event::Error`] values, never as this type.
/// Messages never contain access tokens.
#[derive(Debug, Clone, Error)]
pub enum Error {
    /// The caller's token source failed; the source's own error is the cause.
    #[error("access token unavailable: {0}")]
    TokenUnavailable(#[source] Arc<dyn std::error::Error + Send + Sync>),

    /// The token source returned an empty token or one with characters other than visible ASCII.
    #[error("access token is empty or contains characters other than visible ASCII")]
    InvalidToken,

    /// Vox or the transport answered with a gRPC status other than success.
    #[error("rpc failed with {code:?}: {message}")]
    Rpc {
        /// The gRPC status code.
        code: Code,
        /// The status message sent by Vox or the transport.
        message: String,
    },

    /// The stream or session has ended, so the operation can no longer be carried out.
    #[error("the stream or session has ended: {0}")]
    Closed(CloseReason),

    /// Vox refused to start a call: it answered the opening `session_update` or `attach` with an
    /// `error` event, which is a normal answer and not a contract violation.
    #[error("vox refused with {}: {message}", code.as_str())]
    CommandRejected {
        /// Why Vox refused.
        code: ErrorCode,
        /// Human-readable description; not stable API.
        message: String,
        /// Whether retrying with different settings can succeed.
        recoverable: bool,
    },

    /// A step did not finish in time.
    #[error("timed out waiting for {what}")]
    Timeout {
        /// The step that timed out, such as `"response start"`.
        what: &'static str,
        /// For a response start, the generation id that was sent, so the caller can still cancel it.
        generation_id: Option<String>,
    },

    /// The caller supplied an unusable argument, such as a malformed endpoint, a token-less remote
    /// client or audio over [`crate::MAX_AUDIO_BYTES`]. Nothing was sent to Vox.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    /// Vox sent something the contract forbids.
    #[error("protocol violation: {0}")]
    Protocol(String),
}

impl Error {
    pub(crate) fn timeout(what: &'static str) -> Self {
        Self::Timeout {
            what,
            generation_id: None,
        }
    }

    /// Converts a failed read of a running stream: an interrupted stream is [`Error::Closed`],
    /// a status Vox itself sent stays [`Error::Rpc`].
    pub(crate) fn from_stream(status: tonic::Status) -> Self {
        if status.code() == Code::Cancelled || std::error::Error::source(&status).is_some() {
            return Self::Closed(CloseReason::Interrupted);
        }
        Self::from(status)
    }
}

impl From<tonic::Status> for Error {
    fn from(status: tonic::Status) -> Self {
        Self::Rpc {
            code: status.code(),
            message: status.message().to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_reads_are_closed_and_vox_statuses_stay_typed() {
        let transport = tonic::Status::from_error(Box::new(std::io::Error::other("reset")));
        let cases = [
            (transport, "closed"),
            (tonic::Status::cancelled("local"), "closed"),
            (tonic::Status::unavailable("sent by Vox"), "rpc"),
            (tonic::Status::internal("sent by Vox"), "rpc"),
        ];
        for (status, want) in cases {
            let described = format!("{status:?}");
            let got = match Error::from_stream(status) {
                Error::Closed(CloseReason::Interrupted) => "closed",
                Error::Rpc { .. } => "rpc",
                _ => "other",
            };
            assert_eq!(got, want, "input {described}");
        }
    }
}
