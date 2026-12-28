use super::fake::start;
use super::rtc::attached;
use eleven_vox::{ConversationCommands, SessionConfig};
use std::time::Duration;

fn slow(stt_model: Option<&str>) -> SessionConfig {
    SessionConfig {
        voice: Some("slow-answer".to_owned()),
        stt_model: stt_model.map(ToOwned::to_owned),
        ..Default::default()
    }
}

fn named(voice: &str) -> SessionConfig {
    SessionConfig {
        voice: Some(voice.to_owned()),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_timed_out_update_keeps_its_place_until_vox_answers_it() {
    let vox = start().await;
    let call = attached(&vox).await;
    let abandoned =
        tokio::time::timeout(Duration::from_millis(50), call.configure(slow(None))).await;
    assert!(
        abandoned.is_err(),
        "input: an update Vox answers late; want the caller's timeout first"
    );
    let next = call
        .configure(named("b"))
        .await
        .map(|created| created.voice);
    assert!(
        matches!(&next, Ok(voice) if voice == "b"),
        "input: a second update after the first timed out and was answered late; got {next:?}, want its own answer (voice b)"
    );
}

#[tokio::test]
async fn a_cancelled_update_keeps_its_place_and_a_late_refusal_is_not_the_next_ones() {
    let vox = start().await;
    let call = attached(&vox).await;
    tokio::select! {
        _ = call.configure(slow(Some("bad-model"))) => panic!("the slow refusal arrived before the cancel"),
        () = tokio::time::sleep(Duration::from_millis(50)) => {}
    }
    let next = call
        .configure(named("b"))
        .await
        .map(|created| created.voice);
    assert!(
        matches!(&next, Ok(voice) if voice == "b"),
        "input: a second update after the first was cancelled and then refused late; got {next:?}, want its own answer (voice b)"
    );
}
