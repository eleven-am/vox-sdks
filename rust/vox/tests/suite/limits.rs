use super::conversation::opened;
use super::fake::start;
use super::open_client;
use eleven_vox::{Error, SessionConfig};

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
    for rate in [7_999, 48_001] {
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
    let zero_frame = call.send_audio(vec![0; 4], Some(0)).await;
    assert!(
        matches!(zero_frame, Err(Error::InvalidArgument(_))),
        "input: a frame with an explicit rate of 0; got {zero_frame:?}, want InvalidArgument"
    );
    let failure = call.send_audio(vec![0; 4], Some(100_000)).await;
    assert!(
        matches!(failure, Err(Error::InvalidArgument(_))),
        "input: PCM at 100000 Hz; got {failure:?}, want InvalidArgument"
    );
}

#[tokio::test]
async fn a_zero_sample_rate_in_a_config_means_the_default() {
    let vox = start().await;
    let config = SessionConfig {
        sample_rate: Some(0),
        ..Default::default()
    };
    let call = open_client(&vox).converse(config).await;
    assert!(
        call.is_ok(),
        "input: session sample rate 0; got {:?}, want an open call",
        call.err()
    );
    let stream = eleven_vox::StreamConfig {
        sample_rate: Some(0),
        ..Default::default()
    };
    let opened = open_client(&vox).stream_transcription(stream).await;
    assert!(
        opened.is_ok(),
        "input: stream sample rate 0; got {:?}, want an open stream",
        opened.err()
    );
}

#[tokio::test]
async fn pcm_the_server_would_refuse_is_an_invalid_argument() {
    let vox = start().await;
    let call = opened(&vox).await;
    let cases = [
        (vec![], None),
        (vec![0; 3], None),
        (vec![0; 6_402], None),
        (vec![0; 4], Some(8_000)),
    ];
    for (pcm, rate) in cases {
        let described = format!("{} bytes at {rate:?}", pcm.len());
        let failure = call.send_audio(pcm, rate).await;
        assert!(
            matches!(failure, Err(Error::InvalidArgument(_))),
            "input: {described} on a 16 kHz session; got {failure:?}, want InvalidArgument"
        );
    }
    let accepted = call.send_audio(vec![0; 6_400], Some(16_000)).await;
    assert!(
        accepted.is_ok(),
        "input: 200 ms at the session rate; got {accepted:?}, want Ok"
    );
}
