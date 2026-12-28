use super::fake::start;
use super::open_client;
use eleven_vox::{
    CloseReason, Conversation, ConversationCommands, Error, ErrorCode, Event, ResponseOutput,
    ResponseStart, SessionConfig, StartOutcome,
};
use futures_util::StreamExt;
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(5);

async fn opened(endpoint: &super::fake::Running) -> Conversation {
    let config = SessionConfig {
        stt_model: Some("parakeet".to_owned()),
        sample_rate: Some(16_000),
        ..Default::default()
    };
    open_client(endpoint).converse(config).await.unwrap()
}

fn start_with(generation: &str) -> ResponseStart {
    ResponseStart {
        generation_id: Some(generation.to_owned()),
        ..Default::default()
    }
}

#[tokio::test]
async fn converse_returns_after_session_created_and_reports_effective_settings() {
    let vox = start().await;
    let call = opened(&vox).await;
    let session = call.session();
    assert_eq!(
        (session.stt_model.as_str(), session.sample_rate),
        ("parakeet", 16_000),
        "input: stt parakeet at 16000; got {session:?}"
    );
}

#[tokio::test]
async fn a_refused_configuration_fails_the_open_with_the_reason() {
    let vox = start().await;
    let config = SessionConfig {
        stt_model: Some("bad-model".to_owned()),
        ..Default::default()
    };
    let error = open_client(&vox)
        .converse(config)
        .await
        .err()
        .expect("open should fail");
    let Error::CommandRejected {
        code,
        message,
        recoverable,
    } = &error
    else {
        panic!("input: bad model; got {error:?}, want Rejected")
    };
    assert_eq!(
        (code, message.contains("unknown model"), *recoverable),
        (&ErrorCode::CommandInvalid, true, true),
        "input: bad model; got message {message:?}"
    );
}

#[tokio::test]
async fn audio_in_produces_a_typed_transcript_event() {
    let vox = start().await;
    let mut call = opened(&vox).await;
    let mut events = call.events().unwrap();
    call.send_audio(vec![0; 320], Some(16_000)).await.unwrap();
    let Some(Ok(Event::TranscriptDone(done))) =
        tokio::time::timeout(PATIENCE, events.next()).await.unwrap()
    else {
        panic!("input: 320 bytes at 16000; want a TranscriptDone event");
    };
    assert_eq!(done.transcript, "heard 320 bytes at 16000");
    assert!(
        call.events().is_none(),
        "got a second event stream, want the stream to be taken once"
    );
}

#[tokio::test]
async fn start_response_and_wait_is_accepted_and_returns_the_generation() {
    let vox = start().await;
    let call = opened(&vox).await;
    let start = ResponseStart {
        output: Some(ResponseOutput {
            voice: Some("af_heart".to_owned()),
            ..Default::default()
        }),
        ..start_with("gen-1")
    };
    let outcome = call.start_response_and_wait(start, PATIENCE).await.unwrap();
    let StartOutcome::Accepted(accepted) = outcome else {
        panic!("input: gen-1; got {outcome:?}, want Accepted")
    };
    assert_eq!(
        (
            accepted.generation_id.as_str(),
            accepted.response_id.as_str()
        ),
        ("gen-1", "resp-gen-1")
    );
    assert_eq!(accepted.output.voice.as_deref(), Some("af_heart"));
}

#[tokio::test]
async fn start_response_and_wait_generates_a_uuid_when_none_is_given() {
    let vox = start().await;
    let call = opened(&vox).await;
    let outcome = call
        .start_response_and_wait(ResponseStart::default(), PATIENCE)
        .await
        .unwrap();
    let StartOutcome::Accepted(accepted) = outcome else {
        panic!("got {outcome:?}, want Accepted")
    };
    assert_eq!(
        accepted.generation_id.len(),
        36,
        "input: no generation id; got {:?}, want a uuid",
        accepted.generation_id
    );
}

#[tokio::test]
async fn start_response_and_wait_returns_a_typed_rejection() {
    let vox = start().await;
    let call = opened(&vox).await;
    let outcome = call
        .start_response_and_wait(start_with("reject-1"), PATIENCE)
        .await
        .unwrap();
    let StartOutcome::Rejected(rejected) = outcome else {
        panic!("input: reject-1; got {outcome:?}, want Rejected")
    };
    assert_eq!(
        (
            rejected.code,
            rejected.recoverable,
            rejected.generation_id.as_str()
        ),
        (ErrorCode::ResponseRejectedUserSpeech, true, "reject-1")
    );
}

#[tokio::test]
async fn start_response_and_wait_times_out_when_vox_stays_silent() {
    let vox = start().await;
    let call = opened(&vox).await;
    let error = call
        .start_response_and_wait(start_with("silent-1"), Duration::from_millis(150))
        .await
        .unwrap_err();
    assert!(
        matches!(
            &error,
            Error::Timeout { what: "response start", generation_id: Some(id) } if id == "silent-1"
        ),
        "input: silent-1; got {error:?}, want Timeout carrying generation silent-1"
    );
}

#[tokio::test]
async fn supersede_sets_the_old_generation_on_the_wire() {
    let vox = start().await;
    let call = opened(&vox).await;
    let mut call = call;
    let mut events = call.events().unwrap();
    let outcome = call
        .supersede_response_and_wait("gen-1", start_with("gen-2"), PATIENCE)
        .await
        .unwrap();
    let StartOutcome::Accepted(accepted) = outcome else {
        panic!("got {outcome:?}, want Accepted")
    };
    assert_eq!(accepted.generation_id, "gen-2");
    let Some(Ok(Event::ResponseCreated(created))) = events.next().await else {
        panic!("input: supersede gen-1 by gen-2; want ResponseCreated")
    };
    assert_eq!(
        created.supersedes_generation_id.as_deref(),
        Some("gen-1"),
        "input: supersede gen-1 by gen-2; got {created:?}"
    );
}

#[tokio::test]
async fn waiting_does_not_steal_events_from_the_stream() {
    let vox = start().await;
    let mut call = opened(&vox).await;
    let mut events = call.events().unwrap();
    call.start_response_and_wait(start_with("gen-1"), PATIENCE)
        .await
        .unwrap();
    let Some(Ok(Event::ResponseCreated(created))) =
        tokio::time::timeout(PATIENCE, events.next()).await.unwrap()
    else {
        panic!("input: accepted start; want ResponseCreated on the event stream too");
    };
    assert_eq!(created.generation_id, "gen-1");
}

#[tokio::test]
async fn speak_text_starts_sends_one_delta_and_commits() {
    let vox = start().await;
    let mut call = opened(&vox).await;
    let mut events = call.events().unwrap();
    let outcome = call
        .speak_text("hello there", start_with("gen-7"))
        .await
        .unwrap();
    assert!(
        matches!(&outcome, StartOutcome::Accepted(accepted) if accepted.generation_id == "gen-7"),
        "got {outcome:?}"
    );
    let mut kinds = Vec::new();
    while kinds.len() < 3 {
        let event = tokio::time::timeout(PATIENCE, events.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        kinds.push(match event {
            Event::ResponseCreated(_) => "created".to_owned(),
            Event::AudioDelta(delta) => String::from_utf8(delta.audio).unwrap(),
            Event::ResponseDone { generation_id, .. } => format!("done:{generation_id}"),
            other => panic!("unexpected event {other:?}"),
        });
    }
    assert_eq!(
        kinds,
        ["created", "hello there", "done:gen-7"],
        "input: speak_text(\"hello there\"); got {kinds:?}"
    );
}

#[tokio::test]
async fn speak_text_does_not_send_text_after_a_rejection() {
    let vox = start().await;
    let mut call = opened(&vox).await;
    let mut events = call.events().unwrap();
    let outcome = call
        .speak_text("ignored", start_with("reject-9"))
        .await
        .unwrap();
    assert!(
        matches!(outcome, StartOutcome::Rejected(_)),
        "input: reject-9; got {outcome:?}, want Rejected"
    );
    call.start_response_and_wait(start_with("gen-after"), PATIENCE)
        .await
        .unwrap();
    let mut kinds = Vec::new();
    while kinds.len() < 2 {
        let event = tokio::time::timeout(PATIENCE, events.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        kinds.push(match event {
            Event::Error(_) => "error",
            Event::ResponseCreated(_) => "created",
            Event::AudioDelta(_) => "audio",
            other => panic!("unexpected event {other:?}"),
        });
    }
    assert_eq!(
        kinds,
        ["error", "created"],
        "input: speak_text rejected, then a start; got {kinds:?}, want no audio in between"
    );
}

#[tokio::test]
async fn messages_of_an_unknown_variant_are_skipped() {
    let vox = start().await;
    let config = SessionConfig {
        voice: Some("unknown-variant".to_owned()),
        ..Default::default()
    };
    let call = open_client(&vox).converse(config).await.unwrap();
    assert_eq!(
        call.session().voice,
        "unknown-variant",
        "input: an empty message before session_created; want it skipped"
    );
}

#[tokio::test]
async fn a_consumer_that_falls_too_far_behind_ends_the_call_with_closed() {
    const OVERFLOW: usize = 5_000;
    let vox = start().await;
    let mut call = opened(&vox).await;
    call.start_response_and_wait(start_with("gen-flood"), PATIENCE)
        .await
        .unwrap();
    for _ in 0..OVERFLOW {
        if call.append_text("x", Some("gen-flood")).await.is_err() {
            break;
        }
    }
    let mut events = call.events().unwrap();
    let mut delivered = 0usize;
    let last = loop {
        match tokio::time::timeout(PATIENCE, events.next()).await.unwrap() {
            Some(Ok(_)) => delivered += 1,
            other => break other,
        }
    };
    assert!(
        matches!(last, Some(Err(Error::Closed(CloseReason::ConsumerStalled)))) && delivered == 4096,
        "input: {OVERFLOW} unread events; got {delivered} events then {last:?}, want 4096 then Closed"
    );
    assert!(
        matches!(
            call.append_text("late", None).await.unwrap_err(),
            Error::Closed(CloseReason::ConsumerStalled)
        ),
        "input: command after the stall; want Closed(ConsumerStalled)"
    );
}

#[tokio::test]
async fn when_the_stream_ends_events_end_and_commands_return_closed() {
    let vox = start().await;
    let mut call = opened(&vox).await;
    let mut events = call.events().unwrap();
    call.cancel(Some("end-stream")).await.unwrap();
    let Some(Ok(Event::ResponseCancelled { .. })) = events.next().await else {
        panic!("want ResponseCancelled first")
    };
    assert!(
        events.next().await.is_none(),
        "input: server ended the stream; want the event stream to end"
    );
    let append = call.append_text("late", None).await.unwrap_err();
    let audio = call.send_audio(vec![0; 2], None).await.unwrap_err();
    let wait = call
        .start_response_and_wait(ResponseStart::default(), PATIENCE)
        .await
        .unwrap_err();
    for (what, error) in [
        ("append_text", append),
        ("send_audio", audio),
        ("start_response_and_wait", wait),
    ] {
        assert!(
            matches!(error, Error::Closed(_)),
            "input: {what} after the stream ended; got {error:?}, want Closed"
        );
    }
}

#[tokio::test]
async fn close_is_bounded_and_safe_to_repeat() {
    let vox = start().await;
    let call = opened(&vox).await;
    tokio::time::timeout(PATIENCE, call.close()).await.unwrap();
    tokio::time::timeout(PATIENCE, call.close()).await.unwrap();
}

#[tokio::test]
async fn a_malformed_message_before_session_created_fails_the_open_with_protocol() {
    let vox = start().await;
    let config = SessionConfig {
        voice: Some("malformed-first".to_owned()),
        ..Default::default()
    };
    let error = open_client(&vox)
        .converse(config)
        .await
        .err()
        .expect("open should fail");
    assert!(
        matches!(error, Error::Protocol(_)),
        "input: a malformed response_created before session_created; got {error:?}, want Protocol"
    );
}

#[tokio::test]
async fn exactly_the_backlog_of_events_is_kept_without_ending_the_call() {
    const BACKLOG: usize = 4096;
    let vox = start().await;
    let mut call = opened(&vox).await;
    call.start_response_and_wait(start_with("gen-full"), PATIENCE)
        .await
        .unwrap();
    for _ in 0..BACKLOG - 1 {
        call.append_text("x", Some("gen-full")).await.unwrap();
    }
    let mut events = call.events().unwrap();
    for read in 0..BACKLOG {
        let item = tokio::time::timeout(PATIENCE, events.next()).await.unwrap();
        assert!(
            matches!(item, Some(Ok(_))),
            "input: exactly {BACKLOG} events; got {item:?} at read {read}, want an event"
        );
    }
    call.append_text("one more", Some("gen-full"))
        .await
        .unwrap();
    let next = tokio::time::timeout(PATIENCE, events.next()).await.unwrap();
    assert!(
        matches!(next, Some(Ok(Event::AudioDelta(_)))),
        "input: one event after a drained backlog; got {next:?}, want an audio delta"
    );
}

#[tokio::test]
async fn a_forced_close_ends_the_event_stream_with_interrupted() {
    let vox = start().await;
    let config = SessionConfig {
        voice: Some("hold-open".to_owned()),
        ..Default::default()
    };
    let mut call = open_client(&vox).converse(config).await.unwrap();
    let mut events = call.events().unwrap();
    call.close().await;
    let ended = loop {
        match tokio::time::timeout(Duration::from_secs(10), events.next())
            .await
            .unwrap()
        {
            Some(Ok(_)) => continue,
            other => break other,
        }
    };
    assert!(
        matches!(ended, Some(Err(Error::Closed(CloseReason::Interrupted)))),
        "input: close while Vox never ends the stream; got {ended:?}, want Closed(Interrupted)"
    );
}

#[tokio::test]
async fn unknown_messages_before_session_created_do_not_count_against_the_backlog() {
    let vox = start().await;
    let config = SessionConfig {
        voice: Some("many-unknown".to_owned()),
        ..Default::default()
    };
    let call = open_client(&vox).converse(config).await;
    assert!(
        call.is_ok(),
        "input: 5,000 unknown messages before session.created; got {:?}, want an open call",
        call.err()
    );
}

#[tokio::test]
async fn invalid_sample_rates_and_opus_arguments_are_invalid_arguments() {
    let vox = start().await;
    for rate in [7_999, 48_001, 0] {
        let config = SessionConfig {
            sample_rate: Some(rate),
            ..Default::default()
        };
        let error = open_client(&vox).converse(config).await.err();
        assert!(
            matches!(error, Some(Error::InvalidArgument(_))),
            "input: session sample rate {rate}; got {error:?}, want InvalidArgument"
        );
    }
    let call = opened(&vox).await;
    let failure = call.send_audio(vec![0; 4], Some(100_000)).await;
    assert!(
        matches!(failure, Err(Error::InvalidArgument(_))),
        "input: PCM at 100000 Hz; got {failure:?}, want InvalidArgument"
    );
}
