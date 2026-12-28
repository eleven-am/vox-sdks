//! The command and response helpers every call type offers.

use super::command::{Command, RequestedFlags, ResponseStart, SessionConfig};
use super::event::SessionCreated;
use super::pending::{PendingStarts, StartOutcome};
use crate::audio::check_config_rate;
use crate::error::{Error, Result};
use std::future::Future;
use std::time::Duration;
use tokio::time::Instant;
use uuid::Uuid;

/// How long [`ConversationCommands::speak_text`] waits for Vox to accept a response.
pub const DEFAULT_RESPONSE_START_TIMEOUT: Duration = Duration::from_secs(10);

const CONFIGURE_TIMEOUT: Duration = Duration::from_secs(5);
const SESSION_UPDATE_STEP: &str = "session update";

/// What a call type must provide for the shared conversation commands; not implementable outside this crate.
pub trait CallCore {
    /// The call's response-start waiters.
    fn pending(&self) -> &PendingStarts;

    /// Sends one command, failing with [`crate::Error::Closed`] once the call has ended.
    fn send_command(&self, command: Command) -> impl Future<Output = Result<()>> + Send;
}

/// Commands available on both [`crate::Conversation`] and [`crate::RtcCall`].
///
/// Every method fails with [`crate::Error::Closed`] once the call's stream has ended. Vox answers
/// commands with events on the call's event stream; in-call `error` events are events, not
/// failures of these methods, except where a method says it returns a rejection.
#[allow(
    async_fn_in_trait,
    reason = "the trait is sealed and only implemented by this crate's Send-safe call types"
)]
pub trait ConversationCommands: CallCore {
    /// Applies session settings and waits for Vox's answer, which is the settings in effect.
    /// Vox expects this before audio or responses on a WebRTC call.
    ///
    /// One update is in flight per call; a second waits for the first. Vox's answers carry no id,
    /// so a sent update keeps its place until Vox answers it or the call ends, even when its caller
    /// timed out or stopped waiting. Fails with
    /// [`crate::Error::CommandRejected`] when Vox refuses the update, with
    /// [`crate::Error::Timeout`] when no answer arrives within five seconds, queueing and waiting
    /// for an earlier update included, with [`crate::Error::Closed`] when the call ends first and
    /// with [`crate::Error::InvalidArgument`] when the sample rate is outside 8-48 kHz.
    async fn configure(&self, config: SessionConfig) -> Result<SessionCreated> {
        check_config_rate(config.sample_rate)?;
        let deadline = Instant::now() + CONFIGURE_TIMEOUT;
        let flags = RequestedFlags::from(&config);
        let mut answer = tokio::time::timeout_at(deadline, self.pending().begin_configure(flags))
            .await
            .map_err(|_| Error::timeout(SESSION_UPDATE_STEP))??;
        tokio::time::timeout_at(deadline, self.send_command(Command::Configure(config)))
            .await
            .map_err(|_| Error::timeout(SESSION_UPDATE_STEP))??;
        answer.mark_sent();
        answer.answer_by(deadline).await
    }

    /// Starts a response without waiting for Vox's answer and returns its generation id.
    ///
    /// The id is `start.generation_id`, or a new UUID v4 when none was given.
    async fn start_response(&self, start: ResponseStart) -> Result<String> {
        let started = assign_generation(start);
        self.send_command(Command::StartResponse(started.start))
            .await?;
        Ok(started.generation_id)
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
    /// given and is returned in either outcome. Fails with [`crate::Error::Timeout`] when the start
    /// cannot be queued or answered within `timeout`, queueing included; its `generation_id` names
    /// the start, so the caller can still cancel it.
    /// Fails with [`crate::Error::Closed`] if the call ends first and with [`crate::Error::InvalidArgument`]
    /// when the same generation id is already waiting.
    async fn start_response_and_wait(
        &self,
        start: ResponseStart,
        timeout: Duration,
    ) -> Result<StartOutcome> {
        let deadline = Instant::now() + timeout;
        let started = assign_generation(start);
        let mut registration = self.pending().register(&started.generation_id)?;
        let sent = tokio::time::timeout_at(
            deadline,
            self.send_command(Command::StartResponse(started.start)),
        )
        .await
        .map_err(|_| registration.timed_out())?;
        sent?;
        registration.outcome_by(deadline).await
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

struct Started {
    generation_id: String,
    start: ResponseStart,
}

fn assign_generation(start: ResponseStart) -> Started {
    let generation_id = start
        .generation_id
        .clone()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    Started {
        start: ResponseStart {
            generation_id: Some(generation_id.clone()),
            ..start
        },
        generation_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::Error;

    struct StalledQueue(PendingStarts);

    impl CallCore for StalledQueue {
        fn pending(&self) -> &PendingStarts {
            &self.0
        }

        async fn send_command(&self, _command: Command) -> Result<()> {
            std::future::pending().await
        }
    }

    impl ConversationCommands for StalledQueue {}

    #[tokio::test(start_paused = true)]
    async fn a_stalled_queue_cannot_hold_a_start_past_its_deadline() {
        let call = StalledQueue(PendingStarts::default());
        let start = ResponseStart {
            generation_id: Some("g".to_owned()),
            ..Default::default()
        };
        let bounded = tokio::time::timeout(
            Duration::from_secs(60),
            call.start_response_and_wait(start, Duration::from_secs(2)),
        )
        .await;
        assert!(
            matches!(&bounded, Ok(Err(Error::Timeout { generation_id: Some(id), .. })) if id == "g"),
            "input: queue that never accepts the start, deadline 2 s; got {bounded:?}, want Timeout carrying g"
        );
    }
}
