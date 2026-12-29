# `eleven-vox`

Rust SDK for [Vox](https://vox.horus.maix.ovh): transcription, speech synthesis,
voices, models, PCM conversations and Vox-hosted WebRTC conversations, all over
gRPC. The contract is `proto/vox.proto`, a copy of the repository's shared contract that
a test keeps identical; the gRPC code is generated from it at build time with a pure-Rust
parser, so `protoc` is not needed.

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

Failures are one `Error` type: `TokenUnavailable(failure)` (the source's own error is `failure.cause()`, kept out of the message), `InvalidToken`,
`Rpc { code, message }`, `Closed(reason)`, `CommandRejected { code, message, recoverable }`,
`Timeout { what, generation_id }`, `InvalidArgument(detail)` and `Protocol(detail)`.
`CommandRejected` is Vox's normal refusal of a call's opening `session_update` or `attach`, such
as an unknown voice. `InvalidArgument` is a caller mistake: a malformed endpoint, a
remote endpoint without a token source, audio over the limit, a nonzero sample rate outside 8-48 kHz, an invalid Opus packet, a blank SDP. `Rpc` preserves the gRPC status
when a connection drops, normally `Unavailable`. `Closed` covers an ended stream,
a forced cancellation after the close deadline (`Interrupted`) or a stalled event
consumer. In-call conversation `error` events are
`Event::Error` values, not `Err`. Messages of a variant this SDK does not know are
skipped, so a newer Vox never ends a call. A protocol violation ends the stream it was read from
after reporting `Protocol`; no later item follows it.

## Transcription and speech

```rust
use eleven_vox::{StreamConfig, SynthesizeOptions, TranscribeOptions};
use futures_util::StreamExt;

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
  `Error::Closed(_)`. There is no reconnect; open a new call. `close().await` waits up to
  five seconds for Vox to end the stream, then cancels it, and is safe to repeat.
- `events()` buffers up to 4,096 undelivered events. A consumer that falls further behind
  ends the call and its stream finishes with `Error::Closed(CloseReason::ConsumerStalled)`. The response helpers never
  depend on the stream being read.
- You are the audio player: obey `AudioSuspend`, `AudioResume` and `AudioClear`.
- The device must do acoustic echo cancellation before audio is sent to Vox.

## Responses

The commands below exist on both call kinds through the `ConversationCommands` trait:
`configure`, `start_response`, `append_text`, `commit`, `cancel`,
`start_response_and_wait`, `supersede_response_and_wait` and `speak_text`.

`start_response_and_wait(start, timeout)` resolves on `ResponseCreated` or on an `Error`
event with the same generation id. It returns `StartOutcome::Accepted(accepted)` or
`StartOutcome::Rejected(rejected)`, where `rejected` carries `generation_id`, `code`,
`message` and `recoverable`, or fails with `Timeout { what: "response start",
generation_id }` so the response can still be cancelled. A generation id (UUID v4) is
generated when none is given and is returned in both outcomes. `speak_text` returns the
same outcome and sends the text only after Vox accepted the start.

## WebRTC conversation

Create a session, hand `session_id` and the ICE servers to the browser, then attach.
Only the creator of a session may attach. Vox does not let a backend reattach after its
control stream drops, so a dropped stream ends the call and the SDK does not fake a
reconnect. `ResponseDone` means Vox sent the last packet, not that the device played it.

```rust
use eleven_vox::{ConversationCommands, RtcEvent, RtcSessionOptions, SessionConfig};
use futures_util::StreamExt;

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
call.close("done").await;
```

`send_candidate`, `send_candidates_complete` and `send_client_event(name, &json)` cover
trickle ICE and application events for the browser's data channel.

## Browser gateway

`Gateway` is an axum router that speaks the unchanged protocol of
`@eleven-am/vox-rtc-client`: the browser opens one same-origin WebSocket, the gateway
creates the Vox session, attaches over gRPC and relays SDP, ICE and events. The browser
never sees an access token.

```rust
use eleven_vox::{
    ConversationCommands, ErrorHook, Gateway, GatewayOptions, GatewaySession, SessionConfig,
    SessionHook,
};
use futures_util::StreamExt;
use std::sync::Arc;

let on_session: SessionHook = Arc::new(|mut session: GatewaySession| {
    Box::pin(async move {
        let room = room_from(session.uri.query())?;
        session.call.configure(SessionConfig::default()).await?;
        tokio::spawn(async move {
            while let Some(Ok(event)) = session.events.next().await {
                drive_my_agent(&session.call, room, event).await;
            }
        });
        Ok(())
    })
});
let on_error: ErrorHook = Arc::new(|error| eprintln!("gateway: {error}"));
let gateway = Gateway::new(
    client,
    GatewayOptions {
        on_session: Some(on_session),
        on_error: Some(on_error),
        ..Default::default()
    },
);
let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
axum::serve(listener, gateway.router()).await?;
```

The hook runs once per browser, after Vox attached and before the browser is told the
session is ready. It receives the upgrade request's `uri` and `headers` to identify the
call, the shared `RtcCall`, and the call's events and failures as an `RtcEvents` stream.
The stream is fed while the hook runs, so the hook can wait for `SessionCreated`; the gateway
forwards those events to the browser after `gateway.ready`. It must configure the call; without a hook the gateway sends `session_update` with Vox's
defaults. An `Err` refuses the browser: it receives `gateway.error` and the call and socket
are closed. A Vox session already exists when the hook runs, so authenticate browsers with
middleware around `gateway.router()` when unauthenticated sockets must not cost a session.
`on_error` receives the failures the gateway cannot report to a caller, and `path` changes
the WebSocket path from `/api/vox/rtc`. The gateway forwards the conversation events the
browser client reads, never audio. Call `gateway.close("shutdown").await` to say goodbye to
open browsers and wait for their sessions to end.

## Live check

`examples/live_check` runs nine steps against the real Vox. It reads
`VOX_LIVE_CLIENT_ID` and `VOX_LIVE_CLIENT_SECRET`, fetches a client-credentials token
itself, and prints one PASS or FAIL line per step:

```sh
cargo run --example live_check
```

Set `VOX_LIVE_ADMIN=1` to also create and delete a cloned voice.

## Development

```sh
./verify
```

`verify` checks file lengths, `cargo fmt`, `cargo clippy -D warnings` and `cargo doc`,
builds every target and runs the tests. The tests run against an in-process fake Vox
generated from the same proto. `proto/vox.proto` and `fixtures/speech-context-v2.json`
are copies of the repository's shared files; `tests/shared_files.rs` fails when they
differ, and the files are copied over with `cp ../../proto/vox.proto proto/` and
`cp ../../fixtures/speech-context-v2.json fixtures/`.

### Dependency dates

Every third-party crate version in `Cargo.lock` was published at least 14 days before
the lock was written. `cargo update` can raise versions past that rule; check the lock
afterwards with `tools/audit-lock-dates.py`, which lists any crate published too recently.
`tools/replay-lock-pins.py` shows the lock contains no hand edit: it resolves a fresh lock,
lowers the same crates with `cargo update --precise` and compares the result byte for byte
with the committed `Cargo.lock`.

## Encoded speech

To collect MP3 bytes, call
`client.synthesize_file("Hello", EncodedFormat::Mp3, SynthesizeOptions::default()).await?`.
Choose `EncodedFormat::Opus` for Ogg Opus. The streaming method `synthesize_encoded`
takes the same arguments and yields chunks with data, sample rate and a final flag.
Append bytes in order because chunks may split frames. Only a successful RPC
yields the final chunk. Discard partial output on failure. A server that sends
PCM instead of the requested format raises a protocol error. The live check
includes an MP3 header check.
