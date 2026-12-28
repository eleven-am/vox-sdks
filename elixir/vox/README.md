# ElevenVox

Elixir gRPC client for Vox. Add `{:eleven_vox, "~> 0.1.0"}` once available on Hex. Use a confidential backend for remote calls. Each RPC requests a fresh raw token. The provider may return a Task, a token, `{:ok, token}` or `{:error, cause}`. Only loopback allows an omitted provider.

```elixir
alias ElevenVox, as: V
{:ok, client} = V.connect("https://vox.horus.maix.ovh", fn -> MyApp.VoxTokens.fetch() end)
{:ok, pcm, rate} = V.synthesize_all(client, "Hello", voice: "af_heart")
{:ok, transcript} = V.transcribe(client, File.read!("speech.wav"), format_hint: "wav")
:ok = V.close(client)
```

Use vox:transcribe for recognition, vox:speak for playback and voice discovery, vox:converse for calls and vox:admin for voice storage. Any grant allows model reads. Unary failures return `{:error, %ElevenVox.Error{}}`. Invalid arguments raise ArgumentError. Stream events are ordered and single-reader. Conversation and transcription interruptions raise ElevenVox.Error during enumeration. Each synthesis enumeration obtains a fresh token and uses a separate connection so that halting playback cancels the request without interrupting other calls. A synthesis stream emits one final error tuple on failure. A stalled reader ends the call at 4,096 buffered events.

Open a PCM call with `V.converse(client)`. The caller performs echo cancellation, plays signed little-endian mono PCM16, and handles suspend, resume and clear. Send at most 200 ms per packet. `V.configure(call, options)` queues one update at a time and waits for acceptance or rejection until the call ends. `V.speak_text(call, text)` commits text only after acceptance. A response timeout retains its generation ID for cancellation. `V.close(call)` waits up to five seconds. The call ends with its stream and does not reconnect.

For browser media mount ElevenVox.Gateway behind application authentication with a client and optional `on_session: fn request, call -> V.configure(call, language: "en") end`. The hook receives the original Plug.Conn and the attached call before ready. Return `{:error, "public reason"}` to refuse. With no hook the relay sends default settings. Only a session creator can attach and Vox cannot reattach a dropped backend. ResponseDone means the last packet was sent. The browser may still be playing it.

## Verification

Run `mix deps.get --check-locked` and `./verify`. On the shared builder run each through heavy with HEAVY_PROJECT=vox. Compilation checks type consistency and unused private code with warnings treated as errors. Dialyzer checks the SDK against its declared types. Verification builds the Hex archive and runs the fake example using loopback only. Regenerate checked-in bindings with `./generate.sh` using the pinned protobuf plugin and Python grpc_tools.protoc.

The separate operator command `mix run examples/live_check` uses VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET. VOX_LIVE_ADMIN=1 enables creating and deleting a temporary voice. Keep these values in the operator environment only.
