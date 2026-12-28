use super::fake::{Running, start};
use super::{counting_client, open_client};
use eleven_vox::{
    Client, CreateVoiceOptions, Error, SessionConfig, StreamConfig, SynthesizeOptions, TokenSource,
    TranscribeOptions,
};

#[tokio::test]
async fn every_rpc_and_stream_open_sends_a_fresh_bearer_token() {
    let vox = start().await;
    let client = counting_client(&vox);
    client.health().await.unwrap();
    client.list_models().await.unwrap();
    client.list_voices(None).await.unwrap();
    client.show_model("parakeet").await.unwrap();
    client
        .create_voice("v", vec![1], CreateVoiceOptions::default())
        .await
        .unwrap();
    client.delete_voice("v").await.unwrap();
    client
        .transcribe(vec![0; 4], TranscribeOptions::default())
        .await
        .unwrap();
    client
        .synthesize_all("hi", SynthesizeOptions::default())
        .await
        .unwrap();
    client.create_rtc_session(Default::default()).await.unwrap();
    let (input, _events) = client
        .stream_transcription(StreamConfig::default())
        .await
        .unwrap();
    input.finish().await.unwrap();
    client.converse(SessionConfig::default()).await.unwrap();
    client.attach_rtc("sess-1").await.unwrap();

    let seen = vox.log.authorizations();
    let methods: Vec<&str> = seen.iter().map(|(method, _)| method.as_str()).collect();
    let want_methods = [
        "Health",
        "ListModels",
        "ListVoices",
        "ShowModel",
        "CreateVoice",
        "DeleteVoice",
        "Transcribe",
        "Synthesize",
        "CreateSession",
        "StreamTranscribe",
        "Converse",
        "Control",
    ];
    assert_eq!(
        methods, want_methods,
        "input: one call per RPC; got methods {methods:?}, want {want_methods:?}"
    );
    for (index, (method, header)) in seen.iter().enumerate() {
        let want = format!("Bearer tok-{}", index + 1);
        assert_eq!(
            header.as_deref(),
            Some(want.as_str()),
            "input {method}: got {header:?}, want {want:?}"
        );
    }
}

#[tokio::test]
async fn a_failing_token_source_fails_the_call_without_reaching_vox() {
    let vox = start().await;
    let tokens =
        TokenSource::new(|| async { Err::<String, _>(std::io::Error::other("refresh denied")) });
    let client = Client::new(&vox.endpoint, tokens).unwrap();
    let error = client.health().await.unwrap_err();
    let Error::TokenUnavailable(cause) = &error else {
        panic!("input: failing source; got {error:?}, want TokenUnavailable");
    };
    assert_eq!(
        cause.cause().to_string(),
        "refresh denied",
        "input: failing source; got cause {cause}, want the caller's own error"
    );
    assert!(
        vox.log.authorizations().is_empty(),
        "input: failing source; got {:?} calls at Vox, want none",
        vox.log.authorizations()
    );
}

#[tokio::test]
async fn a_token_source_failure_is_kept_out_of_the_error_text() {
    let vox = start().await;
    let tokens = TokenSource::new(|| async {
        Err::<String, _>(std::io::Error::other("refresh denied for SECRET-MARKER"))
    });
    let client = Client::new(&vox.endpoint, tokens).unwrap();
    let error = client.health().await.unwrap_err();
    let shown = format!("{error} {error:?}");
    assert!(
        !shown.contains("SECRET-MARKER"),
        "input: a cause quoting a credential; got {shown:?}, want the marker left out"
    );
}

fn client_with_token(vox: &Running, token: &str) -> Client {
    let owned = token.to_owned();
    let tokens = TokenSource::new(move || {
        let token = owned.clone();
        async move { Ok::<_, std::convert::Infallible>(token) }
    });
    Client::new(&vox.endpoint, tokens).unwrap()
}

#[tokio::test]
async fn invalid_tokens_are_rejected_before_the_network_call() {
    let vox = start().await;
    for token in ["", "two words", "naïve", "line\nbreak"] {
        let client = client_with_token(&vox, token);
        let error = client.health().await.unwrap_err();
        assert!(
            matches!(error, Error::InvalidToken),
            "input token {token:?}: got {error:?}, want InvalidToken"
        );
    }
    assert!(
        vox.log.authorizations().is_empty(),
        "got {:?} calls at Vox, want none",
        vox.log.authorizations()
    );
}

#[tokio::test]
async fn loopback_clients_send_no_authorization() {
    let vox = start().await;
    open_client(&vox).health().await.unwrap();
    assert_eq!(
        vox.log.authorizations(),
        vec![("Health".to_owned(), None)],
        "input: loopback health call; got a different authorization record"
    );
}

#[tokio::test]
async fn audio_over_the_grpc_limit_is_rejected_locally() {
    let vox = start().await;
    let audio = vec![0u8; eleven_vox::MAX_AUDIO_BYTES + 1];
    let error = open_client(&vox)
        .transcribe(audio, TranscribeOptions::default())
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::InvalidArgument(_)),
        "input: 64 MiB + 1 byte; got {error:?}, want InvalidArgument"
    );
    assert!(
        vox.log.authorizations().is_empty(),
        "got a call at Vox, want none"
    );
}
