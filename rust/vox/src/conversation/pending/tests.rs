use super::*;
use crate::conversation::ResponseCreated;
use std::time::Duration;

fn created(generation: &str, response: &str) -> Event {
    Event::ResponseCreated(ResponseCreated {
        response_id: response.to_owned(),
        generation_id: generation.to_owned(),
        output: ResponseOutput::default(),
        supersedes_generation_id: None,
    })
}

#[tokio::test]
async fn a_finished_registration_does_not_remove_a_newer_waiter() {
    let pending = PendingStarts::default();
    let first = pending.register("g").unwrap();
    pending.observe(&mut created("g", "r1"));
    let mut second = pending.register("g").unwrap();
    drop(first);
    pending.observe(&mut created("g", "r2"));
    let outcome = second
        .outcome_by(Instant::now() + Duration::from_secs(1))
        .await;
    assert!(
        matches!(&outcome, Ok(StartOutcome::Accepted(accepted)) if accepted.response_id == "r2"),
        "input: generation g registered, answered, registered again, first dropped; got {outcome:?}, want the second answer"
    );
}

#[tokio::test]
async fn a_terminal_failure_reaches_the_waiting_start_as_itself() {
    let pending = PendingStarts::default();
    let mut waiting = pending.register("g").unwrap();
    let failure = Error::Rpc {
        code: tonic::Code::Unavailable,
        message: "worker lost".to_owned(),
    };
    pending.close_with(CloseReason::Ended, Some(failure));
    let outcome = waiting
        .outcome_by(Instant::now() + Duration::from_secs(1))
        .await;
    assert!(
        matches!(
            &outcome,
            Err(Error::Rpc {
                code: tonic::Code::Unavailable,
                ..
            })
        ),
        "input: the stream failed with Unavailable while a start waited; got {outcome:?}, want that Rpc error"
    );
}

fn error_for(generation: Option<&str>) -> Event {
    Event::Error(crate::conversation::ErrorEvent {
        message: "refused".to_owned(),
        code: crate::conversation::ErrorCode::from_wire("command_invalid"),
        recoverable: true,
        generation_id: generation.map(ToOwned::to_owned),
    })
}

fn session_created() -> Event {
    Event::SessionCreated(SessionCreated {
        turn_profile: String::new(),
        policy: None,
        turn_previews: false,
        turn_detector: String::new(),
        stt_model: String::new(),
        tts_model: String::new(),
        voice: String::new(),
        language: String::new(),
        sample_rate: 0,
        vad_backend: String::new(),
        include_word_timestamps: false,
        speech_context: false,
    })
}

#[tokio::test]
async fn an_error_for_a_pending_start_does_not_answer_the_configuration() {
    let pending = PendingStarts::default();
    let mut configure = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    let mut start = pending.register("g").unwrap();
    pending.observe(&mut error_for(Some("g")));
    let started = start
        .outcome_by(Instant::now() + Duration::from_secs(1))
        .await;
    let waiting = configure
        .answer_by(Instant::now() + Duration::from_millis(10))
        .await;
    assert!(
        matches!(started, Ok(StartOutcome::Rejected(_)))
            && matches!(waiting, Err(Error::Timeout { .. })),
        "input: an error carrying a pending start's generation id; got {started:?} and {waiting:?}, want the start rejected and the configuration still waiting"
    );
}

#[tokio::test]
async fn the_answer_carries_the_flags_its_own_update_asked_for() {
    let pending = PendingStarts::default();
    let asked = RequestedFlags {
        include_word_timestamps: true,
        speech_context: true,
    };
    let mut refused = pending.begin_configure(asked).await.unwrap();
    refused.mark_sent();
    pending.observe(&mut error_for(None));
    let refusal = refused
        .answer_by(Instant::now() + Duration::from_secs(1))
        .await;
    drop(refused);
    let mut accepted = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    accepted.mark_sent();
    let mut event = session_created();
    pending.observe(&mut event);
    let applied = accepted
        .answer_by(Instant::now() + Duration::from_secs(1))
        .await;
    let in_event = matches!(&event, Event::SessionCreated(created) if !created.speech_context);
    assert!(
        matches!(refusal, Err(Error::CommandRejected { .. }))
            && matches!(&applied, Ok(created) if !created.include_word_timestamps)
            && in_event,
        "input: refused update asking for both flags, then an accepted one asking for none; got {refusal:?}, {applied:?}, want CommandRejected then an answer without flags"
    );
}

#[tokio::test]
async fn a_sent_update_keeps_the_turn_after_its_caller_gives_up() {
    let pending = PendingStarts::default();
    let mut abandoned = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    abandoned.mark_sent();
    let timed_out = abandoned
        .answer_by(Instant::now() + Duration::from_millis(5))
        .await;
    drop(abandoned);
    let blocked = tokio::time::timeout(
        Duration::from_millis(20),
        pending.begin_configure(RequestedFlags::default()),
    )
    .await;
    pending.observe(&mut session_created());
    let released = tokio::time::timeout(
        Duration::from_millis(200),
        pending.begin_configure(RequestedFlags::default()),
    )
    .await;
    assert!(
        matches!(timed_out, Err(Error::Timeout { .. })) && blocked.is_err() && released.is_ok(),
        "input: a sent update whose caller timed out; got {timed_out:?}, next update {}, after the answer {}, want the next to wait until the answer",
        if blocked.is_err() {
            "waiting"
        } else {
            "started"
        },
        if released.is_ok() {
            "started"
        } else {
            "waiting"
        }
    );
}

#[tokio::test]
async fn an_update_that_was_never_sent_releases_the_turn_when_dropped() {
    let pending = PendingStarts::default();
    let unsent = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    drop(unsent);
    let next = tokio::time::timeout(
        Duration::from_millis(50),
        pending.begin_configure(RequestedFlags::default()),
    )
    .await;
    assert!(
        next.is_ok(),
        "input: an update dropped before its write; want the next update to start"
    );
}

#[tokio::test]
async fn a_stale_handle_cannot_touch_a_newer_configuration() {
    let pending = PendingStarts::default();
    let first = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    first.mark_sent();
    pending.observe(&mut session_created());
    let mut second = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    drop(first);
    second.mark_sent();
    pending.observe(&mut session_created());
    let answer = second
        .answer_by(Instant::now() + Duration::from_secs(1))
        .await;
    assert!(
        answer.is_ok(),
        "input: first update answered, second begun, first dropped; got {answer:?}, want the second's own answer"
    );
}

#[tokio::test]
async fn a_late_mark_sent_from_an_answered_update_does_not_pin_the_next_one() {
    let pending = PendingStarts::default();
    let first = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    first.mark_sent();
    pending.observe(&mut session_created());
    let second = pending
        .begin_configure(RequestedFlags::default())
        .await
        .unwrap();
    first.mark_sent();
    drop(second);
    let third = tokio::time::timeout(
        Duration::from_millis(50),
        pending.begin_configure(RequestedFlags::default()),
    )
    .await;
    assert!(
        third.is_ok(),
        "input: a late mark_sent from the answered update, then the unsent next one dropped; want a third update to start"
    );
}

#[tokio::test]
async fn waiting_for_the_reader_ends_when_the_call_closes_while_the_reader_is_busy() {
    let pending = Arc::new(PendingStarts::default());
    pending.reader_is_idle(false);
    let waiter = pending.clone();
    let waiting = tokio::spawn(async move { waiter.reader_caught_up().await });
    tokio::task::yield_now().await;
    pending.close(CloseReason::ConsumerStalled);
    let finished = tokio::time::timeout(Duration::from_secs(1), waiting).await;
    assert!(
        finished.is_ok(),
        "input: the reader is busy and the call closes with ConsumerStalled; want the wait to end within 1 s"
    );
}

fn rejected(recoverable: bool) -> Error {
    Error::CommandRejected {
        code: crate::conversation::ErrorCode::from_wire("command_invalid"),
        message: "refused".to_owned(),
        recoverable,
    }
}

#[test]
fn after_the_end_only_its_own_failure_or_a_closed_error_counts_as_the_end() {
    let pending = PendingStarts::default();
    assert!(
        !pending.is_end_error(&Error::Closed(CloseReason::Interrupted)),
        "input: a live call and a Closed error; want not the end"
    );
    pending.close_with(CloseReason::Ended, Some(rejected(true)));
    let verdicts = [
        pending.is_end_error(&rejected(true)),
        pending.is_end_error(&rejected(false)),
        pending.is_end_error(&Error::Closed(CloseReason::Ended)),
        pending.is_end_error(&Error::Protocol("other".to_owned())),
    ];
    assert_eq!(
        verdicts,
        [true, false, true, false],
        "input: the call ended with a recoverable rejection; got verdicts for the same rejection, one differing in recoverable, a Closed and an unrelated protocol error, want [true, false, true, false]"
    );
}
