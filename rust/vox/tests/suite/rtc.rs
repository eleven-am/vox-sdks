use super::fake::{Running, start};
use super::open_client;
use eleven_vox::{
    ConversationCommands, Error, Event, IceCandidate, RtcCall, RtcEvent, RtcSessionOptions,
    SessionConfig, StartOutcome,
};
use futures_util::StreamExt;
use std::time::Duration;
use tonic::Code;

const PATIENCE: Duration = Duration::from_secs(5);

async fn attached(vox: &Running) -> RtcCall {
    let client = open_client(vox);
    let bootstrap = client
        .create_rtc_session(RtcSessionOptions::default())
        .await
        .unwrap();
    client.attach_rtc(&bootstrap.session_id).await.unwrap()
}

#[tokio::test]
async fn create_session_maps_the_bootstrap() {
    let vox = start().await;
    let options = RtcSessionOptions {
        browser_events: Some(false),
    };
    let bootstrap = open_client(&vox).create_rtc_session(options).await.unwrap();
    assert_eq!(
        (
            bootstrap.session_id.as_str(),
            bootstrap.attach_ttl_seconds,
            bootstrap.expires_at.as_str()
        ),
        ("sess-1", 30, "2026-12-28T12:00:00Z"),
        "got {bootstrap:?}"
    );
    assert_eq!(bootstrap.ice_servers[0].urls, ["stun:stun.example:3478"]);
    assert!(
        bootstrap.ice_servers[0].username.is_none(),
        "got {:?}, want no username for an empty one",
        bootstrap.ice_servers[0].username
    );
    assert!(
        vox.log
            .control()
            .contains(&"create:browser_events=Some(false)".to_owned()),
        "got {:?}",
        vox.log.control()
    );
}

#[tokio::test]
async fn only_the_creator_may_attach() {
    let vox = start().await;
    let error = open_client(&vox)
        .attach_rtc("someone-elses-session")
        .await
        .err()
        .expect("attach should fail");
    assert!(
        matches!(
            error,
            Error::Rpc {
                code: Code::PermissionDenied,
                ..
            }
        ),
        "input: foreign session; got {error:?}, want PermissionDenied"
    );
}

#[tokio::test]
async fn signaling_round_trips_offer_answer_and_candidates() {
    let vox = start().await;
    let mut call = attached(&vox).await;
    assert_eq!(call.provider(), "fake");
    let mut events = call.events().unwrap();
    call.send_offer("v=0 offer", true, Some(4)).await.unwrap();
    let candidate = IceCandidate {
        candidate: "candidate:browser".to_owned(),
        sdp_mid: Some("0".to_owned()),
        sdp_m_line_index: Some(0),
        username_fragment: None,
        generation: Some(4),
    };
    call.send_candidate(candidate).await.unwrap();
    call.send_candidates_complete(Some(4)).await.unwrap();
    let mut received = Vec::new();
    while received.len() < 3 {
        received.push(
            tokio::time::timeout(PATIENCE, events.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
        );
    }
    assert!(
        matches!(&received[0], RtcEvent::Answer { sdp, generation: Some(4) } if sdp == "answer-to-v=0 offer"),
        "got {:?}",
        received[0]
    );
    assert!(
        matches!(&received[1], RtcEvent::Candidate(candidate) if candidate.generation == Some(4)),
        "got {:?}",
        received[1]
    );
    assert!(
        matches!(
            &received[2],
            RtcEvent::CandidatesComplete {
                generation: Some(4)
            }
        ),
        "got {:?}",
        received[2]
    );
    let log = vox.log.control();
    for want in [
        "offer:v=0 offer:restart=true:generation=Some(4)",
        "candidate:candidate:browser:generation=Some(4)",
        "candidates_complete:generation=Some(4)",
    ] {
        assert!(
            log.contains(&want.to_owned()),
            "input: signaling; got log {log:?}, want entry {want:?}"
        );
    }
}

#[tokio::test]
async fn client_events_reach_vox_as_json_and_echo_back() {
    let vox = start().await;
    let mut call = attached(&vox).await;
    let mut events = call.events().unwrap();
    call.send_client_event("card", &serde_json::json!({"title": "Hi"}))
        .await
        .unwrap();
    let Some(Ok(RtcEvent::BrowserEvent { name, json })) =
        tokio::time::timeout(PATIENCE, events.next()).await.unwrap()
    else {
        panic!("input: client event; want a BrowserEvent echo");
    };
    assert_eq!(
        (name.as_str(), json.as_str()),
        ("card", r#"{"title":"Hi"}"#)
    );
}

#[tokio::test]
async fn conversation_commands_work_on_the_rtc_call() {
    let vox = start().await;
    let mut call = attached(&vox).await;
    let mut events = call.events().unwrap();
    call.configure(SessionConfig {
        voice: Some("af_heart".to_owned()),
        ..Default::default()
    })
    .await
    .unwrap();
    let Some(Ok(RtcEvent::Conversation(Event::SessionCreated(created)))) =
        tokio::time::timeout(PATIENCE, events.next()).await.unwrap()
    else {
        panic!("input: configure; want SessionCreated");
    };
    assert_eq!(created.voice, "af_heart");
    let accepted = call
        .start_response_and_wait(Default::default(), PATIENCE)
        .await
        .unwrap();
    assert!(
        matches!(accepted, StartOutcome::Accepted(_)),
        "got {accepted:?}, want Accepted"
    );
    let rejected = call
        .start_response_and_wait(
            eleven_vox::ResponseStart {
                generation_id: Some("reject-2".to_owned()),
                ..Default::default()
            },
            PATIENCE,
        )
        .await
        .unwrap();
    assert!(
        matches!(rejected, StartOutcome::Rejected(_)),
        "input: reject-2; got {rejected:?}, want Rejected"
    );
    let timeout = call
        .start_response_and_wait(
            eleven_vox::ResponseStart {
                generation_id: Some("silent-2".to_owned()),
                ..Default::default()
            },
            Duration::from_millis(100),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(
            &timeout,
            Error::Timeout { what: "response start", generation_id: Some(id) } if id == "silent-2"
        ),
        "input: silent-2; got {timeout:?}, want Timeout carrying generation silent-2"
    );
}

#[tokio::test]
async fn closing_ends_the_session_and_later_commands_fail_with_closed() {
    let vox = start().await;
    let mut call = attached(&vox).await;
    let mut events = call.events().unwrap();
    call.close("done").await;
    let Some(Ok(RtcEvent::Closed { reason })) =
        tokio::time::timeout(PATIENCE, events.next()).await.unwrap()
    else {
        panic!("input: close(\"done\"); want Closed");
    };
    assert_eq!(reason, "done");
    assert!(
        events.next().await.is_none(),
        "want the stream to end after Closed"
    );
    let error = call.send_offer("late", false, None).await.unwrap_err();
    assert!(
        matches!(error, Error::Closed),
        "input: offer after close; got {error:?}, want Closed"
    );
}

#[tokio::test]
async fn an_attach_answered_with_an_error_is_rejected_with_its_code() {
    let vox = start().await;
    let error = open_client(&vox)
        .attach_rtc("sess-refused")
        .await
        .err()
        .expect("attach should fail");
    let Error::CommandRejected {
        code,
        message,
        recoverable,
    } = &error
    else {
        panic!("input: refused session; got {error:?}, want Rejected")
    };
    assert_eq!(
        (code.as_str(), message.as_str(), *recoverable),
        ("command_failed", "session is full", false),
        "input: refused session"
    );
}
