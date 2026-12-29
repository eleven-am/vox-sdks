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
    /// The SDK cancelled a stream that did not end within the close deadline.
    #[error("interrupted")]
    Interrupted,
    /// The caller fell more than the event backlog behind, so the call was ended.
    #[error("event consumer stalled")]
    ConsumerStalled,
}

/// The failure of a caller's token source.
///
/// The source's own error may quote credentials, so neither `Display` nor `Debug` shows it;
/// read it with [`TokenFailure::cause`] or the error's `source` chain.
#[derive(Clone)]
pub struct TokenFailure(Arc<dyn std::error::Error + Send + Sync>);

impl TokenFailure {
    pub(crate) fn new(cause: BoxError) -> Self {
        Self(Arc::from(cause))
    }

    /// The error the token source returned.
    pub fn cause(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
        self.0.as_ref()
    }
}

impl PartialEq for TokenFailure {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl std::fmt::Debug for TokenFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("TokenFailure(..)")
    }
}

impl std::fmt::Display for TokenFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("the token source failed")
    }
}

impl std::error::Error for TokenFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.0.as_ref())
    }
}

/// Failure of an SDK operation.
///
/// Conversation `error` events are delivered as [`crate::Event::Error`] values, never as this type.
/// Messages never contain access tokens.
#[derive(Debug, Clone, PartialEq, Error)]
pub enum Error {
    /// The caller's token source failed; [`TokenFailure::cause`] is the source's own error.
    #[error("access token unavailable")]
    TokenUnavailable(#[source] TokenFailure),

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

    /// Vox refused a `session_update` or `attach`: it answered with an `error` event, which is a
    /// normal answer and not a contract violation. It is returned when a call opens and by
    /// `configure` after it opened.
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

    /// Converts stream failures with the same rules as unary calls and stream opens.
    pub(crate) fn from_stream(status: tonic::Status) -> Self {
        Self::from(status)
    }
}

impl From<tonic::Status> for Error {
    /// Tonic can report a dropped connection as Unknown with a local cause.
    /// Preserve explicit gRPC statuses, including Unknown sent by Vox.
    fn from(status: tonic::Status) -> Self {
        let code = match status.code() {
            Code::Unknown if std::error::Error::source(&status).is_some() => Code::Unavailable,
            code => code,
        };
        Self::Rpc {
            code,
            message: status.message().to_owned(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_with_a_transport_cause_is_rpc_unavailable() {
        let mut status = tonic::Status::unknown("transport failure");
        status.set_source(Arc::new(std::io::Error::other("connection dropped")));
        let got = Error::from(status);
        assert!(
            matches!(
                got,
                Error::Rpc {
                    code: Code::Unavailable,
                    ..
                }
            ),
            "input Unknown with source, got {got:?}, want Rpc Unavailable"
        );
    }

    #[test]
    fn explicit_stream_statuses_keep_their_rpc_code() {
        for status in [
            tonic::Status::unknown("sent by Vox"),
            tonic::Status::cancelled("sent by Vox"),
            tonic::Status::unavailable("sent by Vox"),
            tonic::Status::internal("sent by Vox"),
        ] {
            let want = status.code();
            let input = format!("{status:?}");
            let got = Error::from_stream(status);
            assert!(
                matches!(got, Error::Rpc {code, ..} if code == want),
                "input {input}, got {got:?}, want Rpc {want:?}"
            );
        }
    }
}
