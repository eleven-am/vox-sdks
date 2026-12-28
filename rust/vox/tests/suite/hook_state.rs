use super::fake::{Scenario, start};
use super::gateway::{PATIENCE, browser, next_frame, serve};
use eleven_vox::{ConversationCommands, GatewayOptions, GatewaySession, SessionConfig};
use futures_util::StreamExt;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

const CLOSE_WAIT: std::time::Duration = std::time::Duration::from_secs(12);

struct Ended {
    kinds: Vec<String>,
    reason: String,
}

async fn frame_types_until_close(socket: &mut super::gateway::Socket) -> Vec<String> {
    ended(socket).await.kinds
}

async fn ended(socket: &mut super::gateway::Socket) -> Ended {
    let mut kinds = Vec::new();
    loop {
        let next = tokio::time::timeout(CLOSE_WAIT, socket.next())
            .await
            .expect("the socket neither closed nor ended in time");
        match next {
            Some(Ok(Message::Text(text))) => {
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                kinds.push(frame["type"].as_str().unwrap_or_default().to_owned());
            }
            Some(Ok(Message::Close(frame))) => {
                let reason = frame
                    .map(|frame| frame.reason.to_string())
                    .unwrap_or_default();
                return Ended { kinds, reason };
            }
            None => {
                return Ended {
                    kinds,
                    reason: String::new(),
                };
            }
            Some(Ok(_)) => {}
            Some(Err(error)) => panic!("socket failed with {error:?}, want a close"),
        }
    }
}

async fn drain_to_the_end(mut session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    let drained = tokio::time::timeout(PATIENCE, async {
        while session.events.next().await.is_some() {}
    })
    .await;
    drained.map_err(|_| "the hook's events never ended".into())
}

async fn close_then_drain(session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    session.call.close("hook closed it").await;
    drain_to_the_end(session).await
}

async fn fail_then_drain(session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    let config = SessionConfig {
        voice: Some("malformed-first".to_owned()),
        ..Default::default()
    };
    drop(session.call.configure(config).await);
    drain_to_the_end(session).await
}

fn flags(include_word_timestamps: bool, speech_context: bool) -> SessionConfig {
    SessionConfig {
        include_word_timestamps,
        speech_context,
        ..Default::default()
    }
}

#[tokio::test]
async fn each_held_session_created_keeps_the_flags_of_its_own_update() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook = Arc::new(|session: GatewaySession| {
        Box::pin(async move {
            session.call.configure(flags(false, false)).await?;
            session.call.configure(flags(true, true)).await?;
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
    let first = next_frame(&mut socket).await;
    let second = next_frame(&mut socket).await;
    let seen = [&first, &second].map(|created| {
        (
            created["data"]["session"]["include_word_timestamps"].as_bool(),
            created["data"]["session"]["speech_context"].as_bool(),
        )
    });
    assert_eq!(
        seen,
        [(Some(false), Some(false)), (Some(true), Some(true))],
        "input: two updates configured during setup; got {first} then {second}, want each frame to carry its own flags"
    );
}

#[tokio::test]
async fn a_hook_that_drains_to_the_end_of_an_ended_call_gets_no_ready() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook =
        Arc::new(|session: GatewaySession| Box::pin(close_then_drain(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let kinds = frame_types_until_close(&mut socket).await;
    assert!(
        kinds.is_empty(),
        "input: a hook that closed the call and drained its events; got frames {kinds:?}, want none (no ready, no refusal)"
    );
}

#[tokio::test]
async fn an_early_upstream_failure_ends_the_hook_events_and_blocks_ready() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook =
        Arc::new(|session: GatewaySession| Box::pin(fail_then_drain(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let kinds = frame_types_until_close(&mut socket).await;
    assert!(
        kinds.is_empty(),
        "input: a protocol failure during setup; got frames {kinds:?}, want none (no ready, no refusal)"
    );
}

async fn wait_for_closed_then_return(
    mut session: GatewaySession,
) -> Result<(), eleven_vox::BoxError> {
    session
        .call
        .send_client_event("expire-session", &serde_json::json!({}))
        .await?;
    while let Some(item) = session.events.next().await {
        if matches!(item, Ok(eleven_vox::RtcEvent::Closed { .. })) {
            return Ok(());
        }
    }
    Err("the stream ended without a closed event".into())
}

#[tokio::test]
async fn no_ready_follows_a_closed_event_even_before_the_stream_ends() {
    let vox = start().await;
    let hook: eleven_vox::SessionHook =
        Arc::new(|session: GatewaySession| Box::pin(wait_for_closed_then_return(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let kinds = frame_types_until_close(&mut socket).await;
    assert!(
        kinds.is_empty(),
        "input: the session expired during setup and the hook returned at once; got frames {kinds:?}, want none"
    );
}

#[tokio::test]
async fn the_default_path_reports_the_closed_reason_and_never_sends_ready() {
    let vox = start().await;
    vox.log
        .set_scenario(Scenario::OnUpdate(Duration::from_millis(300)));
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    let ended = ended(&mut socket).await;
    assert_eq!(
        (ended.kinds, ended.reason.as_str()),
        (Vec::<String>::new(), "expired"),
        "input: no hook, Vox answers the default update with Closed(expired); want no frames and the close reason expired"
    );
}

async fn ask_then_hang(session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    drop(session.call.configure(SessionConfig::default()).await);
    std::future::pending::<()>().await;
    Ok(())
}

#[tokio::test]
async fn a_hung_hook_does_not_hold_a_session_whose_upstream_ended() {
    let vox = start().await;
    vox.log
        .set_scenario(Scenario::OnUpdate(Duration::from_millis(300)));
    let hook: eleven_vox::SessionHook = Arc::new(|session| Box::pin(ask_then_hang(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let started = std::time::Instant::now();
    let ended = ended(&mut socket).await;
    let elapsed = started.elapsed();
    assert_eq!(
        (
            ended.kinds,
            ended.reason.as_str(),
            elapsed < std::time::Duration::from_secs(1)
        ),
        (Vec::<String>::new(), "expired", true),
        "input: hook never returns, upstream ends after {elapsed:?}; want no frames, reason expired, closed within 1 s"
    );
    let shut = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        gateway.close("test over"),
    )
    .await;
    assert!(shut.is_ok(), "gateway close stayed held by the hung hook");
}

async fn expired_run(hooked: bool) -> Ended {
    let vox = start().await;
    vox.log.set_scenario(Scenario::OnUpdate(Duration::ZERO));
    let hook: eleven_vox::SessionHook = Arc::new(|session| Box::pin(ask_then_hang(session)));
    let options = GatewayOptions {
        on_session: hooked.then_some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    ended(&mut socket).await
}

#[tokio::test]
async fn an_end_right_behind_closed_keeps_the_closed_reason_without_a_hook() {
    let ended = expired_run(false).await;
    assert_eq!(
        (ended.kinds, ended.reason.as_str()),
        (Vec::<String>::new(), "expired"),
        "input: Closed(expired) and the stream end back to back, no hook; want no frames and reason expired"
    );
}

#[tokio::test]
async fn an_end_right_behind_closed_keeps_the_closed_reason_with_a_hook() {
    let ended = expired_run(true).await;
    assert_eq!(
        (ended.kinds, ended.reason.as_str()),
        (Vec::<String>::new(), "expired"),
        "input: Closed(expired) and the stream end back to back, hook pending; want no frames and reason expired"
    );
}

async fn return_at_once(_session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    Ok(())
}

async fn count_then_return(
    started: Arc<std::sync::atomic::AtomicUsize>,
    session: GatewaySession,
) -> Result<(), eleven_vox::BoxError> {
    started.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    return_at_once(session).await
}

async fn ended_after_attach(hooked: bool) -> (Ended, usize) {
    let vox = start().await;
    vox.log.set_scenario(Scenario::AfterAttachAtOnce);
    let started = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = started.clone();
    let hook: eleven_vox::SessionHook =
        Arc::new(move |session| Box::pin(count_then_return(counter.clone(), session)));
    let options = GatewayOptions {
        on_session: hooked.then_some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let ended = ended(&mut socket).await;
    (ended, started.load(std::sync::atomic::Ordering::SeqCst))
}

#[tokio::test]
async fn an_immediate_close_after_attach_gets_no_ready_even_when_the_hook_returns_at_once() {
    let mut runs = Vec::new();
    for _ in 0..30 {
        let (ended, _) = ended_after_attach(true).await;
        runs.push((ended.kinds, ended.reason));
    }
    let want = (Vec::<String>::new(), "expired".to_owned());
    let bad: Vec<_> = runs.iter().filter(|run| **run != want).collect();
    assert!(
        bad.is_empty(),
        "input: Closed and EOF right after attach, hook returns at once, 30 runs; got {} bad runs {bad:?}, want every run {want:?}",
        bad.len()
    );
}

#[tokio::test]
async fn the_default_path_keeps_the_reason_of_a_call_that_ended_after_attach() {
    let mut runs = Vec::new();
    for _ in 0..30 {
        let (ended, _) = ended_after_attach(false).await;
        runs.push((ended.kinds, ended.reason));
    }
    let want = (Vec::<String>::new(), "expired".to_owned());
    let bad: Vec<_> = runs.iter().filter(|run| **run != want).collect();
    assert!(
        bad.is_empty(),
        "input: Closed and EOF right after attach, no hook, 30 runs; got {} bad runs {bad:?}, want every run {want:?}",
        bad.len()
    );
}

#[tokio::test]
async fn the_hook_does_not_start_for_a_call_that_ended_after_attach() {
    let mut starts = 0;
    for _ in 0..30 {
        starts += ended_after_attach(true).await.1;
    }
    assert_eq!(
        starts, 0,
        "input: Closed and EOF right after attach, 30 runs; got {starts} hook starts, want 0"
    );
}

const TRANSPORT_HELD_OPEN: Duration = Duration::from_secs(5);

async fn run_with_transport_held_open(hooked: bool) -> (Ended, Duration) {
    let vox = start().await;
    vox.log
        .set_scenario(Scenario::OnUpdate(TRANSPORT_HELD_OPEN));
    let hook: eleven_vox::SessionHook = Arc::new(|session| Box::pin(ask_then_hang(session)));
    let options = GatewayOptions {
        on_session: hooked.then_some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let started = std::time::Instant::now();
    let ended = ended(&mut socket).await;
    (ended, started.elapsed())
}

#[tokio::test]
async fn a_typed_closed_ends_a_hung_hook_while_the_transport_stays_open() {
    let (ended, elapsed) = run_with_transport_held_open(true).await;
    assert_eq!(
        (
            ended.kinds,
            ended.reason.as_str(),
            elapsed < Duration::from_secs(1)
        ),
        (Vec::<String>::new(), "expired", true),
        "input: Closed(expired), transport held open {TRANSPORT_HELD_OPEN:?}, hook pending; got close after {elapsed:?}, want no frames, expired, under 1 s"
    );
}

#[tokio::test]
async fn a_typed_closed_ends_the_default_path_while_the_transport_stays_open() {
    let (ended, elapsed) = run_with_transport_held_open(false).await;
    assert_eq!(
        (
            ended.kinds,
            ended.reason.as_str(),
            elapsed < Duration::from_secs(1)
        ),
        (Vec::<String>::new(), "expired", true),
        "input: Closed(expired), transport held open {TRANSPORT_HELD_OPEN:?}, no hook; got close after {elapsed:?}, want no frames, expired, under 1 s"
    );
}

async fn propagate_configure_failure(session: GatewaySession) -> Result<(), eleven_vox::BoxError> {
    session.call.configure(SessionConfig::default()).await?;
    Ok(())
}

#[tokio::test]
async fn a_hook_that_propagates_the_failure_of_an_expired_call_reports_the_expiry() {
    let vox = start().await;
    vox.log
        .set_scenario(Scenario::OnUpdate(Duration::from_millis(300)));
    let hook: eleven_vox::SessionHook =
        Arc::new(|session| Box::pin(propagate_configure_failure(session)));
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let ended = ended(&mut socket).await;
    assert_eq!(
        (ended.kinds, ended.reason.as_str()),
        (Vec::<String>::new(), "expired"),
        "input: hook returns configure's failure with ? after Closed(expired); want no frames and reason expired"
    );
}

#[tokio::test]
async fn a_refusal_the_hook_returned_before_any_end_still_wins() {
    let hook: eleven_vox::SessionHook =
        Arc::new(|_session| Box::pin(async { Err("not allowed".into()) }));
    let vox = start().await;
    let options = GatewayOptions {
        on_session: Some(hook),
        ..Default::default()
    };
    let (_gateway, url) = serve(&vox, options).await;
    let mut socket = browser(&url).await;
    let ended = ended(&mut socket).await;
    assert_eq!(
        (ended.kinds, ended.reason.as_str()),
        (vec!["gateway.error".to_owned()], "not allowed"),
        "input: hook refuses with 'not allowed' on a live call; want gateway.error and that reason"
    );
}

#[tokio::test]
async fn setup_ends_promptly_when_events_flood_in_and_the_transport_stays_open() {
    let vox = start().await;
    vox.log.set_scenario(Scenario::FloodAfterAttach);
    let (_gateway, url) = serve(&vox, GatewayOptions::default()).await;
    let mut socket = browser(&url).await;
    let started = std::time::Instant::now();
    let ended = ended(&mut socket).await;
    let elapsed = started.elapsed();
    assert_eq!(
        (
            ended.kinds.contains(&"gateway.ready".to_owned()),
            elapsed < Duration::from_secs(3)
        ),
        (false, true),
        "input: 10000 events right after attach, transport held open, no hook; got frames {:?} and close after {elapsed:?}, want no ready and a close under 3 s",
        ended.kinds
    );
}

const DIALS: usize = 24;

async fn dial_unavailable_updates(hooked: bool) -> Vec<(Vec<String>, String)> {
    let mut runs = Vec::new();
    for _ in 0..DIALS {
        let vox = start().await;
        vox.log.set_scenario(Scenario::UnavailableOnUpdate);
        let hook: eleven_vox::SessionHook =
            Arc::new(|session| Box::pin(propagate_configure_failure(session)));
        let options = GatewayOptions {
            on_session: hooked.then_some(hook),
            ..Default::default()
        };
        let (_gateway, url) = serve(&vox, options).await;
        let mut socket = browser(&url).await;
        let ended = ended(&mut socket).await;
        runs.push((ended.kinds, ended.reason));
    }
    runs
}

fn refused_as_application_errors(runs: &[(Vec<String>, String)]) -> Vec<&(Vec<String>, String)> {
    runs.iter()
        .filter(|(kinds, reason)| !kinds.is_empty() || !reason.contains("upstream test"))
        .collect()
}

#[tokio::test]
async fn an_upstream_configure_failure_ends_the_session_without_a_hook() {
    let runs = dial_unavailable_updates(false).await;
    let bad = refused_as_application_errors(&runs);
    assert!(
        bad.is_empty(),
        "input: Vox answers session_update with unavailable and ends, no hook, {DIALS} dials; got {} runs with a gateway.error frame or another reason {bad:?}, want none",
        bad.len()
    );
}

#[tokio::test]
async fn an_upstream_configure_failure_ends_the_session_through_a_propagating_hook() {
    let runs = dial_unavailable_updates(true).await;
    let bad = refused_as_application_errors(&runs);
    assert!(
        bad.is_empty(),
        "input: Vox answers session_update with unavailable and ends, hook propagates, {DIALS} dials; got {} runs with a gateway.error frame or another reason {bad:?}, want none",
        bad.len()
    );
}
