use super::fake::{Scenario, start};
use super::gateway::{browser, serve};
use super::hook_state::{Ended, ask_then_hang, ended};
use eleven_vox::{ConversationCommands, GatewayOptions, GatewaySession, SessionConfig};
use std::sync::Arc;
use std::time::Duration;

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

async fn dial_unavailable_updates(hook: Option<eleven_vox::SessionHook>) -> Vec<Ended> {
    let mut runs = Vec::new();
    for _ in 0..DIALS {
        let vox = start().await;
        vox.log.set_scenario(Scenario::UnavailableOnUpdate);
        let options = GatewayOptions {
            on_session: hook.clone(),
            ..Default::default()
        };
        let (_gateway, url) = serve(&vox, options).await;
        let mut socket = browser(&url).await;
        runs.push(ended(&mut socket).await);
    }
    runs
}

fn refused_as_application_errors(runs: &[Ended]) -> Vec<&Ended> {
    runs.iter()
        .filter(|run| !run.kinds.is_empty() || !run.reason.contains("upstream test"))
        .collect()
}

async fn configure_twice_then_propagate(
    session: GatewaySession,
) -> Result<(), eleven_vox::BoxError> {
    drop(session.call.configure(SessionConfig::default()).await);
    propagate_configure_failure(session).await
}

fn propagating_hook() -> eleven_vox::SessionHook {
    Arc::new(|session| Box::pin(propagate_configure_failure(session)))
}

#[tokio::test]
async fn an_upstream_configure_failure_ends_the_session_without_a_hook() {
    let runs = dial_unavailable_updates(None).await;
    let bad = refused_as_application_errors(&runs);
    assert!(
        bad.is_empty(),
        "input: Vox answers session_update with unavailable and ends, no hook, {DIALS} dials; got {} runs with a gateway.error frame or another reason {bad:?}, want none",
        bad.len()
    );
}

#[tokio::test]
async fn an_upstream_configure_failure_ends_the_session_through_a_propagating_hook() {
    let runs = dial_unavailable_updates(Some(propagating_hook())).await;
    let bad = refused_as_application_errors(&runs);
    assert!(
        bad.is_empty(),
        "input: Vox answers session_update with unavailable and ends, hook propagates, {DIALS} dials; got {} runs with a gateway.error frame or another reason {bad:?}, want none",
        bad.len()
    );
}

#[tokio::test]
async fn a_closed_error_from_another_operation_is_still_a_refusal_on_a_live_call() {
    let hook: eleven_vox::SessionHook = Arc::new(|_session| {
        Box::pin(async {
            Err(eleven_vox::Error::Closed(eleven_vox::CloseReason::Interrupted).into())
        })
    });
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
        (
            vec!["gateway.error".to_owned()],
            "the stream or session has ended: interrupted"
        ),
        "input: hook returns Closed(interrupted) from another operation while this call is live; want gateway.error and that reason"
    );
}

#[tokio::test]
async fn a_later_configure_on_an_ended_call_still_ends_the_session() {
    let hook: eleven_vox::SessionHook =
        Arc::new(|session| Box::pin(configure_twice_then_propagate(session)));
    let runs = dial_unavailable_updates(Some(hook)).await;
    let bad = refused_as_application_errors(&runs);
    assert!(
        bad.is_empty(),
        "input: Vox answers session_update with unavailable and ends, the hook configures again and propagates Closed, {DIALS} dials; got {} runs with a gateway.error frame or another reason {bad:?}, want none",
        bad.len()
    );
}
