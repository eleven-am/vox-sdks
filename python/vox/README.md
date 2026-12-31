# eleven-vox

Install with `pip install .` on Python 3.11 or later. Keep the token provider
on your backend. It returns a raw ISIS token before each RPC or stream open.
The caller manages renewal. Only open loopback accepts an omitted provider.

```python
from eleven_vox import Client, Gateway, SessionConfig

async def token_source():
    return await identity.access_token_for_vox()

async def transcribe(audio):
    async with Client("https://vox.horus.maix.ovh", token_source) as client:
        return await client.transcribe(audio, format_hint="wav")

async def on_session(scope, call):
    await authorize_browser(scope["headers"])
    await call.configure(SessionConfig(language="en"))

def relay(client):
    return Gateway(client, on_session=on_session)
```

Supply your application's identity and authorization functions. Every RPC
can raise TokenUnavailable, InvalidToken or Rpc. TLS uses loaded system roots.
Startup rejection raises CommandRejected with Vox's code and message.

## Streaming

Pass StreamConfig to stream_transcription, then send audio and finish the
input while consuming the ordered events. A Conversation uses the device for
echo cancellation and playback. Obey AudioSuspend, AudioResume and AudioClear.
Vox rejects a second configuration on a PCM call. Consume events once and
continuously. A stalled consumer ends the stream after 4096 queued events.
speak_text returns an Accepted value on success or a Rejected value on refusal.
Both outcomes stay visible on events(). Closing waits at most five seconds.

## Browser relay

Mount Gateway behind ASGI authentication. After creator attachment and before
gateway.ready the session hook receives the ASGI scope and call. Configure
the call there or raise SessionRefusal with a public reason to refuse. Without a hook the gateway sends default
settings. An optional async on_event(call, event) receives ordered events
while the gateway owns the iterator. Failures close the socket and propagate
as VoxError with their cause. The browser receives a generic message.

The stream ending ends the call. Only the creator may attach an RTC session.
There is no backend reattachment. ResponseDone marks transmission only.

## Verification

Run `uv run --locked ./verify` to build the wheel and run the local checks.
Regenerate the bindings with `uv run --locked sh generate.sh`.

For an authorized live check set VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET
in the environment and run `uv run --locked --no-dev python examples/live_check`.
Leave VOX_LIVE_ADMIN unset for the standard check.

## Encoded speech

Use `await client.synthesize_file("Hello", EncodedFormat.MP3)` to collect MP3 bytes.
Choose `EncodedFormat.OPUS` for Ogg Opus. The streaming method `synthesize_encoded`
takes the same arguments and yields chunks with data, sample rate and a final flag.
Append bytes in order because chunks may split frames. Only a successful RPC
yields the final chunk. Discard partial output on failure. A server that sends
PCM instead of the requested format raises a protocol error. The live check
includes an MP3 header check.
