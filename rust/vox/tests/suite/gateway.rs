use super::fake::{Running, start};
use super::open_client;
use eleven_vox::{
    ConversationCommands, Event, Gateway, GatewayOptions, GatewaySession, ResponseStart, RtcEvent,
    SessionConfig,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const PATIENCE: Duration = Duration::from_secs(5);

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn serve(vox: &Running, options: GatewayOptions) -> (Gateway, String) {
    let gateway = Gateway::new(open_client(vox), options);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = gateway.router();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (gateway, format!("ws://{address}/api/vox/rtc"))
}

async fn browser(url: &str) -> Socket {
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("x-test", "browser-7".parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

async fn next_frame(socket: &mut Socket) -> Value {
    loop {
        let message = tokio::time::timeout(PATIENCE, socket.next())
            .await
            .expect("no frame in time");
        match message {
            Some(Ok(Message::Text(text))) => return serde_json::from_str(text.as_str()).unwrap(),
            Some(Ok(Message::Close(frame))) => panic!("socket closed with {frame:?}, want a frame"),
            Some(Ok(_)) => continue,
            other => panic!("socket ended with {other:?}, want a frame"),
        }
    }
}

async fn expect_default_session(socket: &mut Socket) {
    let created = next_frame(socket).await;
    assert_eq!(
        (
            created["type"].as_str(),
            created["data"]["session"].is_object()
        ),
        (Some("session.created"), true),
        "input: gateway without a hook; got {created}, want the default session_update's session.created"
    );
}

async fn expect_close(socket: &mut Socket) -> Option<u16> {
    loop {
        match tokio::time::timeout(PATIENCE, socket.next())
            .await
            .expect("no close in time")
        {
            Some(Ok(Message::Close(frame))) => return frame.map(|frame| u16::from(frame.code)),
            Some(Ok(_)) => continue,
            _ => return None,
        }
    }
}

async fn send(socket: &mut Socket, frame: Value) {
    socket
        .send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
}

fn offer(id: &str, generation: Value) -> Value {
    json!({"id": id, "type": "rtc.offer", "data": {"offer": {"type": "offer", "sdp": "sdp1"}, "restart": false, "generation": generation}})
}

#[tokio::test]
async fn relay_round_trip_speaks_the_browser_protocol_unchanged() {
    let vox = start().await;
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;

    let ready = next_frame(&mut socket).await;
    assert_eq!(ready["type"], "gateway.ready", "got {ready}");
    assert_eq!(ready["data"]["session"]["sessionId"], "sess-1");
    assert_eq!(ready["data"]["session"]["attachTtlSeconds"], 30);
    assert_eq!(
        ready["data"]["session"]["iceServers"][0]["urls"],
        json!(["stun:stun.example:3478"])
    );
    expect_default_session(&mut socket).await;

    send(&mut socket, offer("offer-1", json!(1))).await;
    let answer = next_frame(&mut socket).await;
    assert_eq!(
        (answer["type"].as_str(), answer["id"].as_str()),
        (Some("rtc.answer"), Some("offer-1")),
        "input: offer-1; got {answer}"
    );
    assert_eq!(
        answer["data"]["answer"],
        json!({"type": "answer", "sdp": "answer-to-sdp1"})
    );

    let candidate = next_frame(&mut socket).await;
    assert_eq!(candidate["type"], "rtc.ice_candidate");
    assert_eq!(candidate["data"]["generation"], 1);
    assert_eq!(
        candidate["data"]["candidate"]["sdpMid"], "0",
        "got {candidate}"
    );
    let complete = next_frame(&mut socket).await;
    assert_eq!(
        complete["data"],
        json!({"candidate": null, "generation": 1, "session_id": "sess-1"}),
        "input: end of candidates; got {complete}"
    );

    let browser_candidate = json!({"candidate": "candidate:b", "sdpMid": "0", "sdpMLineIndex": 0, "usernameFragment": null});
    send(&mut socket, json!({"id": "c-1", "type": "rtc.ice_candidate", "data": {"candidate": browser_candidate, "generation": 1}})).await;
    send(&mut socket, json!({"id": "c-2", "type": "rtc.ice_candidate", "data": {"candidate": null, "generation": 1}})).await;
    send(
        &mut socket,
        json!({"id": "x-1", "type": "rtc.close", "data": {"reason": "bye"}}),
    )
    .await;
    let closed = next_frame(&mut socket).await;
    assert_eq!(
        (closed["type"].as_str(), closed["data"]["reason"].as_str()),
        (Some("rtc.session.closed"), Some("bye")),
        "got {closed}"
    );
    assert_eq!(expect_close(&mut socket).await, Some(1000));

    let log = vox.log.control();
    for want in [
        "offer:sdp1:restart=false:generation=Some(1)",
        "candidate:candidate:b:generation=Some(1)",
        "candidates_complete:generation=Some(1)",
        "close:bye",
    ] {
        assert!(
            log.contains(&want.to_owned()),
            "input: browser messages; got Vox log {log:?}, want entry {want:?}"
        );
    }
}

async fn drive(mut session: GatewaySession, seen: mpsc::UnboundedSender<String>) {
    let configure = SessionConfig {
        voice: Some("af_heart".to_owned()),
        ..Default::default()
    };
    session.call.configure(configure).await.unwrap();
    while let Some(Ok(event)) = session.events.next().await {
        if let RtcEvent::Conversation(Event::SessionCreated(created)) = event {
            seen.send(format!("created:{}", created.voice)).unwrap();
        }
    }
    seen.send("events-ended".to_owned()).unwrap();
}

#[tokio::test]
async fn the_session_hook_sees_headers_and_events_and_drives_the_call() {
    let vox = start().await;
    let (seen_tx, mut seen) = mpsc::unbounded_channel();
    let hook: eleven_vox::SessionHook = Arc::new(move |session: GatewaySession| {
        let seen_tx = seen_tx.clone();
        Box::pin(async move {
            let header = session
                .headers
                .get("x-test")
                .map(|value| value.to_str().unwrap().to_owned());
            seen_tx.send(format!("header:{header:?}")).unwrap();
            seen_tx
                .send(format!("query:{:?}", session.uri.query()))
                .unwrap();
            tokio::spawn(drive(session, seen_tx));
            Ok(())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&format!("{url}?room=42")).await;
    assert_eq!(next_frame(&mut socket).await["type"], "gateway.ready");
    let created = next_frame(&mut socket).await;
    assert_eq!(
        (
            created["type"].as_str(),
            created["data"]["session"]["voice"].as_str(),
        ),
        (Some("session.created"), Some("af_heart")),
        "got {created}"
    );
    assert_eq!(seen.recv().await.unwrap(), "header:Some(\"browser-7\")");
    assert_eq!(seen.recv().await.unwrap(), "query:Some(\"room=42\")");
    assert_eq!(seen.recv().await.unwrap(), "created:af_heart");
    socket.close(None).await.unwrap();
    assert_eq!(
        tokio::time::timeout(PATIENCE, seen.recv())
            .await
            .unwrap()
            .unwrap(),
        "events-ended",
        "want the hook's events to end with the session"
    );
}

#[tokio::test]
async fn bad_browser_messages_get_gateway_errors_with_the_old_codes() {
    let vox = start().await;
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    expect_default_session(&mut socket).await;

    socket.send(Message::Text("not json".into())).await.unwrap();
    let invalid_json = next_frame(&mut socket).await;
    assert_eq!(
        invalid_json,
        json!({"type": "gateway.error", "data": {"message": "RTC gateway message must be valid JSON"}})
    );

    send(&mut socket, offer("offer-2", json!(0))).await;
    let bad_generation = next_frame(&mut socket).await;
    assert_eq!(bad_generation["id"], "offer-2");
    assert_eq!(
        bad_generation["data"]["code"], "command_invalid",
        "input: generation 0; got {bad_generation}"
    );

    send(
        &mut socket,
        json!({"id": "u-1", "type": "rtc.unknown", "data": {}}),
    )
    .await;
    let unknown = next_frame(&mut socket).await;
    assert_eq!(
        unknown["data"]["message"], "Unsupported RTC gateway message type: rtc.unknown",
        "got {unknown}"
    );

    send(&mut socket, offer("offer-3", json!(1))).await;
    for _ in 0..3 {
        next_frame(&mut socket).await;
    }
    send(
        &mut socket,
        json!({"id": "c-9", "type": "rtc.ice_candidate", "data": {"candidate": null}}),
    )
    .await;
    let missing_generation = next_frame(&mut socket).await;
    assert_eq!(
        missing_generation["data"]["code"], "command_invalid",
        "input: candidate without generation after a generated offer; got {missing_generation}"
    );
}

#[tokio::test]
async fn a_failing_hook_refuses_the_browser_and_closes_the_vox_session() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook =
        Arc::new(|_session| Box::pin(async { Err("not allowed".into()) }));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let refusal = next_frame(&mut socket).await;
    assert_eq!(
        refusal,
        json!({"type": "gateway.error", "data": {"message": "not allowed"}})
    );
    assert_eq!(expect_close(&mut socket).await, Some(1011));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        vox.log.control().contains(&"close:not allowed".to_owned()),
        "got Vox log {:?}",
        vox.log.control()
    );
}

#[tokio::test]
async fn a_dropped_browser_closes_the_vox_session() {
    let vox = start().await;
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    drop(socket);
    for _ in 0..50 {
        if vox
            .log
            .control()
            .contains(&"close:browser_disconnected".to_owned())
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "input: browser dropped; got Vox log {:?}, want close:browser_disconnected",
        vox.log.control()
    );
}

#[tokio::test]
async fn closing_the_gateway_says_goodbye_to_open_browsers_and_waits_for_them() {
    let vox = start().await;
    let (gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    let closing = tokio::spawn(async move { gateway.close("deploy").await });
    assert_eq!(expect_close(&mut socket).await, Some(1001));
    tokio::time::timeout(PATIENCE, closing)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn the_default_session_created_frame_keeps_vox_s_shape() {
    let vox = start().await;
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    let created = next_frame(&mut socket).await;
    assert_eq!(
        (
            created["type"].as_str(),
            created["data"]["session_id"].as_str(),
            created["data"]["session"]["output_audio_format"].as_str(),
            created["data"].get("voice").is_none(),
        ),
        (Some("session.created"), Some("sess-1"), Some("pcm16"), true),
        "input: default session_update; got {created}"
    );
}

async fn start_gen_w(call: Arc<eleven_vox::RtcCall>) {
    let start = ResponseStart {
        generation_id: Some("gen-w".to_owned()),
        ..Default::default()
    };
    drop(call.start_response_and_wait(start, PATIENCE).await);
}

#[tokio::test]
async fn a_later_conversation_event_is_forwarded_with_its_session_id() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(SessionConfig::default()).await?;
            tokio::spawn(start_gen_w(session.call));
            Ok(())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    loop {
        let frame = next_frame(&mut socket).await;
        if frame["type"] == "response.created" {
            assert_eq!(
                frame["data"],
                json!({"response_id": "resp-gen-w", "generation_id": "gen-w", "output": {"model": null, "language": null, "speed": null, "params": {}}, "session_id": "sess-1"}),
                "input: start_response gen-w; got {frame}"
            );
            return;
        }
    }
}

#[tokio::test]
async fn a_slow_hook_that_refuses_lets_nothing_reach_vox_or_the_browser() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|_session: GatewaySession| {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            Err("not allowed".into())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    send(&mut socket, offer("early-1", json!(1))).await;
    let refusal = next_frame(&mut socket).await;
    assert_eq!(
        (
            refusal["type"].as_str(),
            refusal["data"]["message"].as_str()
        ),
        (Some("gateway.error"), Some("not allowed")),
        "input: an offer sent while the hook runs; got {refusal}, want the refusal first"
    );
    expect_close(&mut socket).await;
    let log = vox.log.control();
    assert!(
        log.iter().all(|entry| !entry.starts_with("offer:")),
        "input: an offer sent while the hook runs; got Vox log {log:?}, want no offer"
    );
}

async fn saw_session_created(session: &mut GatewaySession) -> bool {
    while let Some(Ok(event)) = session.events.next().await {
        if matches!(event, RtcEvent::Conversation(Event::SessionCreated(_))) {
            return true;
        }
    }
    false
}

#[tokio::test]
async fn a_hook_can_wait_for_session_created_before_it_returns() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|mut session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(SessionConfig::default()).await?;
            let waited = tokio::time::timeout(PATIENCE, saw_session_created(&mut session)).await;
            match waited {
                Ok(true) => Ok(()),
                _ => Err("no session.created during setup".into()),
            }
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let ready = next_frame(&mut socket).await;
    assert_eq!(
        ready["type"], "gateway.ready",
        "input: a hook awaiting SessionCreated; got {ready}, want gateway.ready"
    );
    expect_default_session(&mut socket).await;
}

#[tokio::test]
async fn a_hook_that_refuses_after_seeing_session_created_still_refuses_the_browser() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|mut session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(SessionConfig::default()).await?;
            tokio::time::timeout(PATIENCE, session.events.next())
                .await
                .map_err(|_| "no event during setup")?;
            Err("refused after the first event".into())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let refusal = next_frame(&mut socket).await;
    assert_eq!(
        (
            refusal["type"].as_str(),
            refusal["data"]["message"].as_str()
        ),
        (Some("gateway.error"), Some("refused after the first event")),
        "input: a hook that reads an event then refuses; got {refusal}"
    );
}
