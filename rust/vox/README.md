# `eleven-vox`

Rust SDK for [Vox](https://vox.horus.maix.ovh): transcription, speech synthesis,
voices, models, PCM conversations and Vox-hosted WebRTC conversations, all over
gRPC. The contract is `proto/vox.proto` at the repository root; the gRPC code is
generated from it at build time with a pure-Rust parser, so `protoc` is not needed.

The library is `eleven_vox`. It reads no environment variables and depends on no
ISIS library.

## Connecting

A `Client` is built from an endpoint and a token source. The source is an async
function returning a raw ISIS access token. The SDK calls it before every RPC and
stream open and sends `authorization: Bearer <token>`; caching and refresh are yours.
A token that is empty or not visible ASCII is rejected before the network call.

```rust
use eleven_vox::{Client, TokenSource};

let tokens = TokenSource::new(|| async {
    my_isis::access_token().await
});
let client = Client::new("https://vox.horus.maix.ovh", tokens)?;
```

`https` endpoints use TLS with the system root certificates. For an open Vox on this
machine, `Client::loopback("http://127.0.0.1:9090")?` sends no authorization.

Failures are one `Error` type: `TokenUnavailable(cause)`, `InvalidToken`,
`Rpc { code, message }`, `Closed`, `Timeout(what)` and `Protocol(detail)`. In-call
conversation `error` events are `Event::Error` values, not `Err`.

## Transcription and speech

```rust
use eleven_vox::{StreamConfig, SynthesizeOptions, TranscribeOptions};

let audio = client.synthesize_all("Hello from Vox.", SynthesizeOptions::default()).await?;

let transcript = client
    .transcribe(wav_bytes, TranscribeOptions {
        format_hint: Some("wav".into()),
        ..Default::default()
    })
    .await?;

let (input, mut events) = client
    .stream_transcription(StreamConfig {
        sample_rate: Some(audio.sample_rate),
        ..Default::default()
    })
    .await?;
input.send_pcm(audio.pcm16, None).await?;
input.finish().await?;
while let Some(event) = events.next().await {
    println!("{:?}", event?);
}
```

`synthesize` returns the chunks as they are produced. `list_voices`, `create_voice`,
`delete_voice`, `list_models`, `show_model` and `health` map one RPC each. Audio over
64 MiB is rejected locally; use Vox's HTTP route for it.

## PCM conversation

`converse` opens `ConversationService.Converse`, sends the session settings first and
returns once Vox confirms the session. You send microphone PCM and play the audio Vox
sends back.

```rust
use eleven_vox::{ConversationCommands, Event, ResponseStart, SessionConfig, StartOutcome};
use futures_util::StreamExt;

let mut call = client
    .converse(SessionConfig { sample_rate: Some(16_000), ..Default::default() })
    .await?;
let mut events = call.events().expect("taken once");

call.send_audio(pcm16_from_microphone, None).await?;
while let Some(event) = events.next().await {
    match event? {
        Event::TranscriptDone(turn) => {
            let reply = my_llm(&turn.transcript).await;
            match call.speak_text(&reply, ResponseStart::default()).await? {
                StartOutcome::Accepted(accepted) => println!("speaking {}", accepted.generation_id),
                StartOutcome::Rejected(rejected) => println!("refused: {:?}", rejected.code),
            }
        }
        Event::AudioDelta(delta) => speaker.play(&delta.audio, delta.sample_rate),
        Event::AudioClear { .. } => speaker.clear(),
        Event::AudioSuspend(_) => speaker.suspend(),
        Event::AudioResume(_) => speaker.resume(),
        _ => {}
    }
}
```

- The call ends with its stream. Afterwards `events` ends and every command fails with
  `Error::Closed`. There is no reconnect; open a new call.
- You are the audio player: obey `AudioSuspend`, `AudioResume` and `AudioClear`.
- The device must do acoustic echo cancellation before audio is sent to Vox.

## Responses

The commands below exist on both call kinds through the `ConversationCommands` trait:
`configure`, `start_response`, `append_text`, `commit`, `cancel`,
`start_response_and_wait`, `supersede_response_and_wait` and `speak_text`.

`start_response_and_wait(start, timeout)` resolves on `ResponseCreated` or on an `Error`
event with the same generation id. It returns `StartOutcome::Accepted` or
`StartOutcome::Rejected { code, message, recoverable }`, or fails with
`Timeout("response start")`. A generation id (UUID v4) is generated when none is given
and is returned in both outcomes.

## WebRTC conversation

Create a session, hand `session_id` and the ICE servers to the browser, then attach.
Only the creator of a session may attach. Vox does not let a backend reattach after its
control stream drops, so a dropped stream ends the call and the SDK does not fake a
reconnect. `ResponseDone` means Vox sent the last packet, not that the device played it.

```rust
use eleven_vox::{ConversationCommands, RtcEvent, RtcSessionOptions, SessionConfig};

let bootstrap = client.create_rtc_session(RtcSessionOptions::default()).await?;
let mut call = client.attach_rtc(&bootstrap.session_id).await?;
let mut events = call.events().expect("taken once");

call.configure(SessionConfig::default()).await?;
call.send_offer(&browser_offer_sdp, false, Some(1)).await?;
while let Some(event) = events.next().await {
    if let RtcEvent::Answer { sdp, .. } = event? {
        send_to_browser(sdp);
    }
}
call.close("done").await?;
```

`send_candidate`, `send_candidates_complete` and `send_client_event(name, &json)` cover
trickle ICE and application events for the browser's data channel.

## Browser gateway

`Gateway` is an axum router that speaks the unchanged protocol of
`@eleven-am/vox-rtc-client`: the browser opens one same-origin WebSocket, the gateway
creates the Vox session, attaches over gRPC and relays SDP, ICE and events. The browser
never sees an access token.

```rust
use eleven_vox::{Gateway, GatewayOptions, GatewaySession, SessionHook};
use std::sync::Arc;

let on_session: SessionHook = Arc::new(|mut session: GatewaySession| {
    Box::pin(async move {
        authenticate(&session.headers)?;
        tokio::spawn(async move {
            if session.call.configure(SessionConfig::default()).await.is_err() {
                return;
            }
            while let Some(event) = session.events.recv().await {
                drive_my_agent(&session.call, event).await;
            }
        });
        Ok(())
    })
});
let gateway = Gateway::new(
    client,
    GatewayOptions { on_session: Some(on_session), ..Default::default() },
);
let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
axum::serve(listener, gateway.router()).await?;
```

The hook runs once per browser before the browser is told the session is ready; an `Err`
refuses the browser. Call `gateway.close("shutdown").await` to say goodbye to open
browsers and wait for their sessions to end.

## Live check

`examples/live_check` runs every RPC against the real Vox. It reads
`VOX_LIVE_CLIENT_ID` and `VOX_LIVE_CLIENT_SECRET`, fetches a client-credentials token
itself, and prints one PASS or FAIL line per step:

```sh
cargo run --example live_check
```

Set `VOX_LIVE_ADMIN=1` to also create and delete a cloned voice.

## Development

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

The tests run against an in-process fake Vox generated from the same proto.
