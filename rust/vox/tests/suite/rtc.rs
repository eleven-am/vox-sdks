use super::fake::{HELD_MODEL, Running, start};
use super::open_client;
use eleven_vox::{
    ConversationCommands, Error, Event, IceCandidate, RtcCall, RtcEvent, RtcSessionOptions,
    SessionConfig, StartOutcome,
};
use futures_util::StreamExt;
use std::time::Duration;
use tonic::Code;

const PATIENCE: Duration = Duration::from_secs(5);

pub(super) async fn attached(vox: &Running) -> RtcCall {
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
        matches!(error, Error::Closed(_)),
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

#[tokio::test]
async fn a_malformed_message_before_attached_fails_the_attach_with_protocol() {
    let vox = start().await;
    let error = open_client(&vox)
        .attach_rtc("sess-malformed")
        .await
        .err()
        .expect("attach should fail");
    assert!(
        matches!(error, Error::Protocol(_)),
        "input: an answer before attached; got {error:?}, want Protocol"
    );
}

#[tokio::test]
async fn concurrent_closes_send_one_close_and_both_return() {
    let vox = start().await;
    let call = attached(&vox).await;
    tokio::time::timeout(PATIENCE, async {
        tokio::join!(call.close("first"), call.close("second"));
    })
    .await
    .unwrap();
    let closes: Vec<String> = vox
        .log
        .control()
        .into_iter()
        .filter(|entry| entry.starts_with("close:"))
        .collect();
    assert_eq!(
        closes.len(),
        1,
        "input: two concurrent closes; got {closes:?}, want one close message"
    );
}

struct Proxy {
    endpoint: String,
    task: tokio::task::JoinHandle<()>,
}

async fn proxy_to(vox: &Running) -> Proxy {
    let target = vox.endpoint.trim_start_matches("http://").to_owned();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let mut tunnels = tokio::task::JoinSet::new();
        while let Ok((inbound, _)) = listener.accept().await {
            tunnels.spawn(tunnel(inbound, target.clone()));
        }
    });
    Proxy { endpoint, task }
}

async fn tunnel(mut inbound: tokio::net::TcpStream, target: String) {
    let Ok(mut outbound) = tokio::net::TcpStream::connect(target).await else {
        return;
    };
    drop(tokio::io::copy_bidirectional(&mut inbound, &mut outbound).await);
}

#[tokio::test]
async fn a_broken_transport_gives_rpc_unavailable_to_a_pending_unary_call() {
    let vox = start().await;
    let proxy = proxy_to(&vox).await;
    let client = eleven_vox::Client::loopback(&proxy.endpoint).unwrap();
    let call = tokio::spawn(async move { client.show_model(HELD_MODEL).await });
    tokio::time::timeout(PATIENCE, async {
        while vox.log.authorizations().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    proxy.task.abort();
    let got = tokio::time::timeout(PATIENCE, call).await.unwrap().unwrap();
    assert!(
        matches!(
            got,
            Err(Error::Rpc {
                code: Code::Unavailable,
                ..
            })
        ),
        "input: transport cut during ShowModel, got {got:?}, want Rpc Unavailable"
    );
}

#[tokio::test]
async fn a_broken_transport_gives_rpc_unavailable_to_a_pending_read() {
    let vox = start().await;
    let proxy = proxy_to(&vox).await;
    let client = eleven_vox::Client::loopback(&proxy.endpoint).unwrap();
    let bootstrap = client.create_rtc_session(Default::default()).await.unwrap();
    let mut call = client.attach_rtc(&bootstrap.session_id).await.unwrap();
    let mut events = call.events().unwrap();
    let read = tokio::spawn(async move { events.next().await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    proxy.task.abort();
    let item = tokio::time::timeout(PATIENCE, read).await.unwrap().unwrap();
    assert!(
        matches!(
            item,
            Some(Err(Error::Rpc {
                code: Code::Unavailable,
                ..
            }))
        ),
        "input: transport cut while a read was pending; got {item:?}, want Rpc Unavailable"
    );
}

#[tokio::test]
async fn a_blank_offer_is_an_invalid_argument_and_sends_nothing() {
    let vox = start().await;
    let call = attached(&vox).await;
    let error = call.send_offer("  ", false, Some(1)).await.unwrap_err();
    assert!(
        matches!(error, Error::InvalidArgument(_)),
        "input: blank SDP; got {error:?}, want InvalidArgument"
    );
    assert!(
        vox.log
            .control()
            .iter()
            .all(|entry| !entry.starts_with("offer:")),
        "input: blank SDP; got Vox log {:?}, want no offer",
        vox.log.control()
    );
}

#[tokio::test]
async fn a_rejected_configuration_is_command_rejected_and_a_valid_one_still_applies() {
    let vox = start().await;
    let call = attached(&vox).await;
    let bad = SessionConfig {
        stt_model: Some("bad-model".to_owned()),
        ..Default::default()
    };
    let rejected = call.configure(bad).await;
    assert!(
        matches!(
            &rejected,
            Err(Error::CommandRejected {
                recoverable: true,
                ..
            })
        ),
        "input: an invalid session update; got {rejected:?}, want CommandRejected"
    );
    let applied = call.configure(SessionConfig::default()).await;
    assert!(
        applied.is_ok(),
        "input: a valid update after a rejected one; got {applied:?}, want Ok"
    );
}

#[tokio::test]
async fn back_to_back_configurations_are_answered_one_at_a_time_each_with_its_own_settings() {
    let vox = start().await;
    let call = attached(&vox).await;
    let first = SessionConfig {
        voice: Some("v1".to_owned()),
        ..Default::default()
    };
    let second = SessionConfig {
        voice: Some("v2".to_owned()),
        ..Default::default()
    };
    let (first, second) = tokio::join!(call.configure(first), call.configure(second));
    let voices = (
        first.map(|created| created.voice),
        second.map(|created| created.voice),
    );
    assert!(
        matches!(&voices, (Ok(a), Ok(b)) if a == "v1" && b == "v2"),
        "input: two configurations started together; got {voices:?}, want v1 and v2 in order"
    );
}
