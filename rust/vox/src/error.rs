//! The single error type returned by every fallible SDK operation.

use thiserror::Error;
use tonic::Code;

/// Boxed error carried from caller-supplied code, such as a token source.
pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Result alias used across the SDK.
pub type Result<T> = std::result::Result<T, Error>;

/// Failure of an SDK operation.
///
/// Conversation `error` events are delivered as [`crate::Event::Error`] values, never as this type.
/// Messages never contain access tokens.
#[derive(Debug, Error)]
pub enum Error {
    /// The caller's token source failed; the source's own error is the cause.
    #[error("access token unavailable: {0}")]
    TokenUnavailable(#[source] BoxError),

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
    #[error("the stream or session has ended")]
    Closed,

    /// A step did not finish in time; the payload names the step.
    #[error("timed out waiting for {0}")]
    Timeout(&'static str),

    /// Vox sent something the contract forbids, or the request cannot be expressed in it.
    #[error("protocol violation: {0}")]
    Protocol(String),
}

impl From<tonic::Status> for Error {
    fn from(status: tonic::Status) -> Self {
        Self::Rpc {
            code: status.code(),
            message: status.message().to_owned(),
        }
    }
}
