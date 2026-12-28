use super::fake::{Running, start};
use super::open_client;
use eleven_vox::{
    ConversationCommands, ResponseOutput, ResponseStart, SessionConfig, StreamConfig,
};
use std::time::Duration;

const PATIENCE: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(20);

async fn expect_logged(vox: &Running, input: &str, prefix: &str, needle: &str) {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let log = vox.log.control();
        let found = log
            .iter()
            .any(|entry| entry.starts_with(prefix) && entry.contains(needle));
        if found {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "input: {input}; got Vox log {log:?}, want an entry with {needle:?}"
        );
        tokio::time::sleep(POLL).await;
    }
}

#[tokio::test]
async fn stream_config_fields_reach_the_wire() {
    let vox = start().await;
    let config = StreamConfig {
        language: Some("fr".to_owned()),
        sample_rate: Some(8_000),
        model: Some("parakeet".to_owned()),
        partials: true,
        partial_window_ms: Some(500),
        partial_stride_ms: Some(100),
        include_word_timestamps: true,
        speech_context: true,
    };
    let (input, _events) = open_client(&vox)
        .stream_transcription(config)
        .await
        .unwrap();
    input.send_opus(vec![1, 2, 3], 48_000, 2).await.unwrap();
    input.finish().await.unwrap();
    for want in [
        "language: \"fr\"",
        "sample_rate: 8000",
        "model: \"parakeet\"",
        "partials: true",
        "partial_window_ms: 500",
        "partial_stride_ms: 100",
        "include_word_timestamps: true",
        "speech_context: true",
        "data: [1, 2, 3], sample_rate: 48000, channels: 2",
    ] {
        expect_logged(
            &vox,
            "full stream config and one opus frame",
            "stream:",
            want,
        )
        .await;
    }
}

#[tokio::test]
async fn session_config_and_response_start_fields_reach_the_wire() {
    let vox = start().await;
    let config = SessionConfig {
        stt_model: Some("parakeet".to_owned()),
        tts_model: Some("kokoro".to_owned()),
        voice: Some("af_heart".to_owned()),
        language: Some("en".to_owned()),
        sample_rate: Some(16_000),
        turn_profile: Some("patient".to_owned()),
        include_word_timestamps: true,
        speech_context: true,
        turn_previews: true,
    };
    let call = open_client(&vox).converse(config).await.unwrap();
    let start = ResponseStart {
        generation_id: Some("gen-map".to_owned()),
        allow_interruptions: Some(false),
        output: Some(ResponseOutput {
            voice: Some("bm_george".to_owned()),
            ..Default::default()
        }),
        ..Default::default()
    };
    call.start_response(start).await.unwrap();
    call.cancel(Some("gen-map")).await.unwrap();
    for (prefix, want) in [
        ("converse:", "tts_model: \"kokoro\""),
        ("converse:", "language: \"en\""),
        ("converse:", "turn_profile: \"patient\""),
        ("converse:", "include_word_timestamps: true"),
        ("converse:", "speech_context: true"),
        ("converse:", "turn_previews: true"),
        ("converse:", "allow_interruptions: Some(false)"),
        ("converse:", "voice: Some(\"bm_george\")"),
    ] {
        expect_logged(&vox, "full session config and response start", prefix, want).await;
    }
}
