//! The command and response helpers every call type offers.

use super::command::{Command, ResponseStart, SessionConfig};
use super::pending::{CallCore, StartOutcome};
use crate::error::{Error, Result};
use std::time::Duration;
use uuid::Uuid;

/// How long [`ConversationCommands::speak_text`] waits for Vox to accept a response.
pub const DEFAULT_RESPONSE_START_TIMEOUT: Duration = Duration::from_secs(10);

/// Commands available on both [`crate::Conversation`] and [`crate::RtcCall`].
///
/// Every method fails with [`Error::Closed`] once the call's stream has ended. Vox answers
/// commands with events on the call's event stream; in-call `error` events are events, not
/// failures of these methods, except where a method says it returns a rejection.
#[allow(
    async_fn_in_trait,
    reason = "the trait is sealed and only implemented by this crate's Send-safe call types"
)]
pub trait ConversationCommands: CallCore {
    /// Applies session settings. Vox expects this before audio or responses on a WebRTC call.
    async fn configure(&self, config: SessionConfig) -> Result<()> {
        self.send_command(Command::Configure(config)).await
    }

    /// Starts a response without waiting for Vox's answer and returns its generation id.
    ///
    /// The id is `start.generation_id`, or a new UUID v4 when none was given.
    async fn start_response(&self, start: ResponseStart) -> Result<String> {
        let start = with_generation(start);
        let generation = start.generation_id.clone().unwrap_or_default();
        self.send_command(Command::StartResponse(start)).await?;
        Ok(generation)
    }

    /// Adds `text` to the response of `generation`, or to the active one when `None`.
    async fn append_text(&self, text: &str, generation: Option<&str>) -> Result<()> {
        self.send_command(Command::AppendText {
            text: text.to_owned(),
            generation: generation.map(ToOwned::to_owned),
        })
        .await
    }

    /// Tells Vox no more text follows for `generation`, or for the active response when `None`.
    async fn commit(&self, generation: Option<&str>) -> Result<()> {
        self.send_command(Command::Commit {
            generation: generation.map(ToOwned::to_owned),
        })
        .await
    }

    /// Abandons the response of `generation`, or the active one when `None`.
    async fn cancel(&self, generation: Option<&str>) -> Result<()> {
        self.send_command(Command::Cancel {
            generation: generation.map(ToOwned::to_owned),
        })
        .await
    }

    /// Starts a response and waits for Vox to accept or refuse it.
    ///
    /// Resolves on `ResponseCreated` ([`StartOutcome::Accepted`]) or on an `Error` event with the
    /// same generation id ([`StartOutcome::Rejected`]). A generation id is generated when none is
    /// given and is returned in either outcome. Fails with [`Error::Timeout`]`("response start")`
    /// when neither arrives within `timeout`, and with [`Error::Closed`] if the call ends first.
    async fn start_response_and_wait(
        &self,
        start: ResponseStart,
        timeout: Duration,
    ) -> Result<StartOutcome> {
        let start = with_generation(start);
        let generation = start.generation_id.clone().unwrap_or_default();
        let waiter = self.pending().register(&generation)?;
        if let Err(failure) = self.send_command(Command::StartResponse(start)).await {
            self.pending().forget(&generation);
            return Err(failure);
        }
        match tokio::time::timeout(timeout, waiter).await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(_)) => Err(Error::Closed),
            Err(_) => {
                self.pending().forget(&generation);
                Err(Error::Timeout("response start"))
            }
        }
    }

    /// Like [`ConversationCommands::start_response_and_wait`], replacing the response of `old_generation`.
    async fn supersede_response_and_wait(
        &self,
        old_generation: &str,
        start: ResponseStart,
        timeout: Duration,
    ) -> Result<StartOutcome> {
        let start = ResponseStart {
            supersedes_generation_id: Some(old_generation.to_owned()),
            ..start
        };
        self.start_response_and_wait(start, timeout).await
    }

    /// Speaks `text`: starts a response, waits up to [`DEFAULT_RESPONSE_START_TIMEOUT`] for Vox to
    /// accept it, sends one text delta and commits.
    ///
    /// Returns the outcome of the start; on [`StartOutcome::Accepted`] its `generation_id` names
    /// the response. When Vox rejects the start nothing further is sent.
    async fn speak_text(&self, text: &str, options: ResponseStart) -> Result<StartOutcome> {
        let outcome = self
            .start_response_and_wait(options, DEFAULT_RESPONSE_START_TIMEOUT)
            .await?;
        if let StartOutcome::Accepted(accepted) = &outcome {
            self.append_text(text, Some(&accepted.generation_id))
                .await?;
            self.commit(Some(&accepted.generation_id)).await?;
        }
        Ok(outcome)
    }
}

fn with_generation(start: ResponseStart) -> ResponseStart {
    ResponseStart {
        generation_id: Some(
            start
                .generation_id
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
        ),
        ..start
    }
}
