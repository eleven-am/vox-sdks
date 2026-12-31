use super::fake::{
    EXTRA_CHUNK, LATE_STATUS, MISSING_FINAL, MISSING_MODEL, PCM_ECHO, UNKNOWN_FINAL, start,
};
use super::open_client;
use eleven_vox::{
    CreateVoiceOptions, Error, JsonObject, SpeechContextStatus, StreamConfig, SynthesizeOptions,
    TranscribeOptions, TranscriptionEvent,
};
use futures_util::StreamExt;
use tonic::Code;

#[tokio::test]
async fn transcribe_maps_options_and_response() {
    let vox = start().await;
    let options = TranscribeOptions {
        model: Some("parakeet".to_owned()),
        language: Some("en".to_owned()),
        word_timestamps: true,
        format_hint: Some("wav".to_owned()),
        speech_context: true,
    };
    let transcript = open_client(&vox)
        .transcribe(vec![0; 6], options)
        .await
        .unwrap();
    let want = "bytes=6 model=parakeet language=en words=true hint=wav context=true";
    assert_eq!(
        transcript.text, want,
        "input: six bytes with every option; got text {:?}, want {want:?}",
        transcript.text
    );
    assert_eq!(
        (transcript.duration_ms, transcript.processing_ms),
        (1200, 90)
    );
    assert_eq!(transcript.segments[0].words[0].confidence, Some(0.5));
    let context = transcript.speech_context.expect("speech context requested");
    assert_eq!(context.status, SpeechContextStatus::Complete);
}

#[tokio::test]
async fn transcribe_without_options_asks_for_no_speech_context() {
    let vox = start().await;
    let transcript = open_client(&vox)
        .transcribe(vec![], TranscribeOptions::default())
        .await
        .unwrap();
    assert!(
        transcript.speech_context.is_none(),
        "input: default options; got {:?}, want none",
        transcript.speech_context
    );
}

#[tokio::test]
async fn stream_transcription_waits_for_ready_and_maps_every_event() {
    let vox = start().await;
    let config = StreamConfig {
        sample_rate: Some(16_000),
        partials: true,
        ..Default::default()
    };
    let (input, mut events) = open_client(&vox)
        .stream_transcription(config)
        .await
        .unwrap();
    input.send_pcm(vec![0; 8], Some(8000)).await.unwrap();
    input.finish().await.unwrap();
    let mut seen = Vec::new();
    while let Some(event) = events.next().await {
        seen.push(event.unwrap());
    }
    assert!(
        matches!(seen[0], TranscriptionEvent::SpeechStarted { ms: 10 }),
        "got {:?}",
        seen[0]
    );
    let TranscriptionEvent::Partial {
        text,
        start_ms,
        end_ms,
    } = &seen[1]
    else {
        panic!("got {:?}, want Partial", seen[1])
    };
    assert_eq!(
        (text.as_str(), *start_ms, *end_ms),
        ("partial 8 at 8000", 10, 20)
    );
    assert!(
        matches!(seen[2], TranscriptionEvent::SpeechStopped { ms: 30 }),
        "got {:?}",
        seen[2]
    );
    let TranscriptionEvent::Final(done) = &seen[3] else {
        panic!("got {:?}, want Final", seen[3])
    };
    assert_eq!(
        done.text, "final rate 16000",
        "input: sample_rate 16000 in config; got {:?}",
        done.text
    );
    assert_eq!(done.eou_probability, Some(0.9));
    assert!(done.speech_context.is_some(), "got no speech context");
}

#[tokio::test]
async fn sending_after_vox_ended_the_stream_fails_with_closed() {
    let vox = start().await;
    let (input, mut events) = open_client(&vox)
        .stream_transcription(StreamConfig::default())
        .await
        .unwrap();
    input.send_encoded(vec![0], "hangup").await.unwrap();
    assert!(
        events.next().await.is_none(),
        "input: hangup frame; want the event stream to end"
    );
    let failure = input.send_pcm(vec![0; 4], None).await;
    assert!(
        matches!(failure, Err(Error::Closed(_))),
        "input: the first send after the event stream ended; got {failure:?}, want Closed"
    );
}

#[tokio::test]
async fn an_explicit_zero_sample_rate_is_an_invalid_argument() {
    let vox = start().await;
    let (input, _events) = open_client(&vox)
        .stream_transcription(StreamConfig::default())
        .await
        .unwrap();
    let failure = input.send_pcm(vec![0; 4], Some(0)).await;
    assert!(
        matches!(failure, Err(Error::InvalidArgument(_))),
        "input: explicit rate 0; got {failure:?}, want InvalidArgument"
    );
}

#[tokio::test]
async fn a_protocol_error_ends_the_transcription_events() {
    let vox = start().await;
    let config = StreamConfig {
        model: Some("duplicate-ready".to_owned()),
        ..Default::default()
    };
    let (_input, mut events) = open_client(&vox)
        .stream_transcription(config)
        .await
        .unwrap();
    let first = events.next().await;
    let second = events.next().await;
    assert!(
        matches!(first, Some(Err(Error::Protocol(_)))) && second.is_none(),
        "input: Vox sends ready twice then speech; got {first:?} then {second:?}, want Protocol then the end"
    );
}

#[tokio::test]
async fn a_protocol_error_ends_the_synthesis_stream() {
    let vox = start().await;
    let options = SynthesizeOptions {
        voice: Some("bad-rate".to_owned()),
        ..Default::default()
    };
    let mut audio = open_client(&vox).synthesize("x", options).await.unwrap();
    let first = audio.next().await;
    let second = audio.next().await;
    assert!(
        matches!(first, Some(Err(Error::Protocol(_)))) && second.is_none(),
        "input: a chunk with a negative rate then a good chunk; got {first:?} then {second:?}, want Protocol then the end"
    );
}

#[tokio::test]
async fn synthesize_streams_chunks_and_synthesize_all_joins_them() {
    let vox = start().await;
    let client = open_client(&vox);
    let params: JsonObject = serde_json::from_str(r#"{"a":1,"b":2}"#).unwrap();
    let options = SynthesizeOptions {
        model: Some("kokoro".to_owned()),
        voice: Some("af_heart".to_owned()),
        speed: Some(1.5),
        language: Some("en".to_owned()),
        params: Some(params),
    };
    let chunks: Vec<_> = client
        .synthesize("hello", options.clone())
        .await
        .unwrap()
        .collect()
        .await;
    assert_eq!(
        chunks.len(),
        2,
        "input: hello; got {} chunks, want 2",
        chunks.len()
    );
    let last = chunks[1].as_ref().unwrap();
    assert!(
        last.is_final && !chunks[0].as_ref().unwrap().is_final,
        "got finality {:?}",
        (chunks[0].as_ref().unwrap().is_final, last.is_final)
    );
    let audio = client.synthesize_all("hello", options).await.unwrap();
    assert!(
        vox.log
            .control()
            .contains(&"synthesize:hello|kokoro|af_heart|1.5|2|en".to_owned()),
        "input: hello with every option; got Vox log {:?}",
        vox.log.control()
    );
    let want: Vec<u8> = [16384i16, -16384, 32767, 0]
        .iter()
        .flat_map(|sample| sample.to_le_bytes())
        .collect();
    assert_eq!(
        (audio.pcm16, audio.sample_rate),
        (want, 24_000),
        "input: hello with every option; got different audio"
    );
}

#[tokio::test]
async fn synthesis_failure_surfaces_the_grpc_status() {
    let vox = start().await;
    let options = SynthesizeOptions {
        voice: Some("voice-fails".to_owned()),
        ..Default::default()
    };
    let error = open_client(&vox)
        .synthesize("x", options)
        .await
        .err()
        .expect("call should fail");
    let Error::Rpc { code, message } = error else {
        panic!("got {error:?}, want Rpc")
    };
    assert_eq!(
        (code, message.as_str()),
        (Code::Internal, "synthesis engine crashed")
    );
}

#[tokio::test]
async fn voices_models_and_health_map_their_rpcs() {
    let vox = start().await;
    let client = open_client(&vox);
    let kokoro = client.list_voices(Some("kokoro")).await.unwrap();
    assert_eq!(
        kokoro
            .iter()
            .map(|voice| voice.id.as_str())
            .collect::<Vec<_>>(),
        ["af_heart"],
        "input: model kokoro; got {kokoro:?}"
    );
    assert_eq!(
        client.list_voices(None).await.unwrap().len(),
        2,
        "input: no model filter; want both voices"
    );
    let options = CreateVoiceOptions {
        language: Some("en".to_owned()),
        gender: Some("f".to_owned()),
        reference_text: Some("ref".to_owned()),
        format_hint: Some("wav".to_owned()),
    };
    let created = client
        .create_voice("sdk-check", vec![0; 5], options)
        .await
        .unwrap();
    assert_eq!(created.voice.id, "clone-sdk-check");
    assert_eq!(
        created.voice.description, "5|ref|wav",
        "input: five bytes, ref text, wav hint; got {:?}",
        created.voice.description
    );
    assert!(created.voice.is_cloned);
    assert!(
        client.delete_voice("voice-known").await.unwrap(),
        "input: known id; want deleted"
    );
    assert!(
        !client.delete_voice("nope").await.unwrap(),
        "input: unknown id; want not deleted"
    );
    let models = client.list_models().await.unwrap();
    assert_eq!(
        models
            .iter()
            .map(|model| model.kind.as_str())
            .collect::<Vec<_>>(),
        ["stt", "tts"],
        "got {models:?}"
    );
    let details = client.show_model("parakeet").await.unwrap();
    assert_eq!(details.config["rate"], "16000");
    assert_eq!(details.layers[0].filename, "model.onnx");
    let missing = client.show_model(MISSING_MODEL).await.unwrap_err();
    assert!(
        matches!(
            missing,
            Error::Rpc {
                code: Code::NotFound,
                ..
            }
        ),
        "input: missing model; got {missing:?}, want NotFound"
    );
    let health = client.health().await.unwrap();
    assert_eq!(
        (health.status.as_str(), health.detail.as_deref()),
        ("ok", Some("all engines loaded"))
    );
}

#[tokio::test]
async fn invalid_opus_arguments_are_invalid_arguments() {
    let vox = start().await;
    let (input, _events) = open_client(&vox)
        .stream_transcription(StreamConfig::default())
        .await
        .unwrap();
    let cases = [
        (vec![], 48_000, 1),
        (vec![0; 1_276], 48_000, 1),
        (vec![0; 10], 44_100, 1),
        (vec![0; 10], 48_000, 3),
    ];
    for (data, rate, channels) in cases {
        let described = format!("{} bytes at {rate} Hz, {channels} channels", data.len());
        let failure = input.send_opus(data, rate, channels).await;
        assert!(
            matches!(failure, Err(Error::InvalidArgument(_))),
            "input: opus packet of {described}; got {failure:?}, want InvalidArgument"
        );
    }
    let config = StreamConfig {
        sample_rate: Some(4_000),
        ..Default::default()
    };
    let failure = open_client(&vox).stream_transcription(config).await.err();
    assert!(
        matches!(failure, Some(Error::InvalidArgument(_))),
        "input: stream sample rate 4000; got {failure:?}, want InvalidArgument"
    );
}

#[tokio::test]
async fn encoded_files_preserve_bytes() {
    use eleven_vox::EncodedFormat;
    let vox = start().await;
    let client = open_client(&vox);
    for format in [EncodedFormat::Mp3, EncodedFormat::Opus] {
        let bytes = client
            .synthesize_file("hello", format, SynthesizeOptions::default())
            .await
            .unwrap();
        assert_eq!(bytes, [255, 0, 2], "{format:?}");
    }
}

#[tokio::test]
async fn pcm_echo_fails_before_the_first_encoded_chunk() {
    let vox = start().await;
    let mut stream = open_client(&vox)
        .synthesize_encoded(
            PCM_ECHO,
            eleven_vox::EncodedFormat::Mp3,
            SynthesizeOptions::default(),
        )
        .await
        .unwrap();
    let got = stream.next().await;
    assert!(
        matches!(got, Some(Err(Error::Protocol(_)))),
        "input {PCM_ECHO}, got {got:?}, want Protocol"
    );
}

#[tokio::test]
async fn only_the_last_encoded_chunk_is_final() {
    use eleven_vox::EncodedFormat;
    let vox = start().await;
    let client = open_client(&vox);
    for format in [EncodedFormat::Mp3, EncodedFormat::Opus] {
        let mut stream = client
            .synthesize_encoded("hello", format, SynthesizeOptions::default())
            .await
            .unwrap();
        for want in [false, true] {
            let got = stream.next().await.unwrap().unwrap().is_final;
            assert_eq!(got, want, "input {format:?}, got {got}, want {want}");
        }
        let end = stream.next().await;
        assert!(end.is_none(), "input {format:?}, got {end:?}, want EOF");
    }
}

#[tokio::test]
async fn encoded_files_reject_missing_or_mismatched_format_and_invalid_ends() {
    let vox = start().await;
    for input in [PCM_ECHO, UNKNOWN_FINAL, MISSING_FINAL, EXTRA_CHUNK] {
        let got = open_client(&vox)
            .synthesize_file(
                input,
                eleven_vox::EncodedFormat::Mp3,
                SynthesizeOptions::default(),
            )
            .await;
        assert!(
            matches!(got, Err(Error::Protocol(_))),
            "{input}: got {got:?}, want Protocol"
        );
    }
}

#[tokio::test]
async fn encoded_files_reject_late_rpc_errors() {
    let vox = start().await;
    let got = open_client(&vox)
        .synthesize_file(
            LATE_STATUS,
            eleven_vox::EncodedFormat::Mp3,
            SynthesizeOptions::default(),
        )
        .await;
    assert!(
        matches!(
            got,
            Err(Error::Rpc {
                code: Code::Unavailable,
                ..
            })
        ),
        "late: got {got:?}, want Unavailable"
    );
}
