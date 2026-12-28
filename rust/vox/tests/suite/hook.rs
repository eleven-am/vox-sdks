use super::fake::start;
use super::gateway::{
    PATIENCE, browser, expect_close, expect_default_session, next_frame, offer, send, serve,
};
use eleven_vox::{
    ConversationCommands, Event, GatewayOptions, GatewaySession, ResponseStart, RtcEvent,
    SessionConfig,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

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

#[tokio::test]
async fn session_created_reports_the_flags_the_hook_configured() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|session: GatewaySession| {
        Box::pin(async move {
            let config = SessionConfig {
                include_word_timestamps: true,
                speech_context: true,
                ..Default::default()
            };
            session.call.configure(config).await?;
            Ok(())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    let created = next_frame(&mut socket).await;
    assert_eq!(
        (
            created["data"]["session"]["include_word_timestamps"].as_bool(),
            created["data"]["session"]["speech_context"].as_bool(),
        ),
        (Some(true), Some(true)),
        "input: a hook that asked for word timestamps and speech context; got {created}"
    );
}

#[tokio::test]
async fn a_refused_session_never_becomes_ready_or_carries_traffic() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|mut session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(SessionConfig::default()).await?;
            tokio::time::timeout(PATIENCE, session.events.next())
                .await
                .map_err(|_| "no event during setup")?;
            Err("refused".into())
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let mut kinds = Vec::new();
    while let Ok(Some(Ok(message))) = tokio::time::timeout(PATIENCE, socket.next()).await {
        if let Message::Text(text) = message {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            kinds.push(frame["type"].as_str().unwrap_or_default().to_owned());
        }
    }
    assert_eq!(
        kinds,
        ["gateway.error"],
        "input: a hook that refuses after Vox answered; got frames {kinds:?}, want only the refusal"
    );
}

async fn flood_then_wait(session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    session.call.configure(SessionConfig::default()).await?;
    let start = ResponseStart {
        generation_id: Some("flood".to_owned()),
        ..Default::default()
    };
    session
        .call
        .start_response_and_wait(start, PATIENCE)
        .await?;
    for _ in 0..4_200 {
        session.call.append_text("x", Some("flood")).await?;
    }
    tokio::time::sleep(Duration::from_secs(600)).await;
    Ok(())
}

#[tokio::test]
async fn setup_ends_when_events_overflow_while_the_hook_is_pending() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook =
        Arc::new(|session: GatewaySession| Box::pin(flood_then_wait(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let refusal = next_frame(&mut socket).await;
    assert_eq!(
        refusal["type"], "gateway.error",
        "input: 4,200 events while the hook never returns; got {refusal}, want the setup refused"
    );
}

#[tokio::test]
async fn session_created_ignores_the_flags_of_a_rejected_configuration() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(SessionConfig::default()).await?;
            let bad = SessionConfig {
                stt_model: Some("bad-model".to_owned()),
                include_word_timestamps: true,
                speech_context: true,
                ..Default::default()
            };
            match session.call.configure(bad).await {
                Err(eleven_vox::Error::CommandRejected { .. }) => Ok(()),
                other => Err(format!("the invalid update was not rejected: {other:?}").into()),
            }
        })
    });
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    next_frame(&mut socket).await;
    let created = next_frame(&mut socket).await;
    assert_eq!(
        (
            created["type"].as_str(),
            created["data"]["session"]["include_word_timestamps"].as_bool(),
            created["data"]["session"]["speech_context"].as_bool(),
        ),
        (Some("session.created"), Some(false), Some(false)),
        "input: a valid update, then a rejected one asking for both flags; got {created}"
    );
}
