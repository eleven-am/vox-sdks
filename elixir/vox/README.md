# ElevenVox

Elixir gRPC client for Vox. Requires Elixir 1.19.5 or later in the 1.x series. CI tests the minimum Elixir and the pinned current release. Add `{:eleven_vox, "~> 0.2.0"}` once available on Hex. Use a confidential backend for remote calls. Each RPC requests a fresh raw token. The provider may return a Task, a token, `{:ok, token}` or `{:error, cause}`. Only loopback allows an omitted provider.

```elixir
alias ElevenVox, as: V
{:ok, client} = V.connect("https://vox.horus.maix.ovh", fn -> MyApp.VoxTokens.fetch() end)
{:ok, pcm, rate} = V.synthesize_all(client, "Hello", voice: "af_heart")
{:ok, transcript} = V.transcribe(client, File.read!("speech.wav"), format_hint: "wav")
:ok = V.close(client)
```

Use vox:transcribe for recognition, vox:speak for playback and voice discovery, vox:converse for calls and vox:admin for voice storage. Any grant allows model reads. Unary failures return `{:error, %ElevenVox.Error{}}`. Unknown or duplicate options and malformed origins raise `ArgumentError`.

## Failures and reconnects

A failure that carries a gRPC status is `kind: :rpc` with that status, whoever raised it. grpc reports a lost transport as UNAVAILABLE (14), so a dropped connection is `:rpc` 14, like a status sent by Vox. `:closed` is for ends the SDK observes itself.

| Case | Result |
| --- | --- |
| Transport drop during a unary call or a stream | `:rpc` 14 `"the connection is closed"`. Later commands on an ended call return `:closed` |
| Shared channel redialing | `:rpc` 14 `"no healthy connection available"`. The client stays open and unary calls work again after the redial |
| Server GOAWAY while draining, request never sent | `:rpc` 14 with the transport text. Retry the call |
| GOAWAY on a stream's connection | `:rpc` 14 on `events/1` after the next write |
| Server UNAVAILABLE or any other status | `:rpc` with the server's code and message |
| Busy transport | `:timeout` named `request` or `opening` |
| `close/1` on the client | open calls and streams end `:closed` `"channel closed"`, and so do later calls |
| `close/1` on a call, cancel, owner exit | `:closed` |

Unary calls reuse the client's shared channel, which grpc redials after a drop. Each session and synthesis stream has its own connection and never reconnects: a drop ends it. A drop of the shared channel does not touch open streams.

The SDK requires grpc's default connection settings. `V.connect/2` raises `ArgumentError` when `config :grpc, pool_enabled: true`, because the pool replaces the per-stream connection the SDK watches.

Use `V.synthesize_file(client, "Hello", :mp3)` for a complete file or `V.synthesize_encoded(client, "Hello", :opus)` for Ogg Opus chunks. Both accept either format and the same options as PCM. Each chunk has data, sample_rate and is_final. A missing or wrong format echo raises a protocol error during enumeration. A final chunk requires successful trailers. The collector returns `{:error, %ElevenVox.Error{}}` with `:protocol` for invalid streams or `:rpc` for server failures. Formats other than `:mp3` and `:opus`, or bad options, raise `ArgumentError`.

Stream events are ordered and single-reader. All stream enumerables raise `ElevenVox.Error` on failure. Synthesis yields PCM16 chunks with the sample rate. The collecting helper `synthesize_all/3` returns an error tuple on failure. Each streaming call or synthesis enumeration obtains a fresh token and uses a separate connection. This isolates cancellation from other calls. Closing the parent client ends all its streams. A stalled reader ends the call at 4,096 buffered events.

Keep the process that opened a stream alive for the entire call. Its exit cancels the RPC. A normal command waiting more than five seconds for a write returns a command timeout and cancels the call. Opening has a separate timeout. Configure acknowledgements and response-start outcomes have separate waits.

For streaming transcription, `finish/1` sends EndOfStream and ends input. Continue reading until Vox ends the stream, even if the final transcript takes more than five seconds. Only `close/1` limits shutdown to five seconds and returns normally after cancellation. A rejection before ready carries the server message. The protobuf StreamErrorMessage contains only a message, so code and recoverable are nil.

Open a PCM call with `V.converse(client)`. The caller performs echo cancellation, plays signed little-endian mono PCM16, and handles suspend, resume and clear. Send at most 200 ms per packet. `V.configure(call, options)` queues one update at a time and waits for acceptance or rejection until the call ends. `V.speak_text(call, text)` commits text only after acceptance. A response timeout retains its generation ID for cancellation. `V.close(call)` waits up to five seconds. The call ends with its stream and does not reconnect.

For browser media mount ElevenVox.Gateway behind application authentication at `/api/vox/rtc` by default. Supply `:client`, an optional absolute `:path` and an optional `on_session: fn request, call -> V.configure(call, language: "en") end`. Invalid options or a hook of the wrong arity raise `ArgumentError` at initialization. The hook receives the original Plug.Conn and the attached call before ready. Return `{:error, "public reason"}` to refuse. With no hook the relay sends default settings. Only a session creator can attach and Vox cannot reattach a dropped backend. ResponseDone means the last packet was sent. The browser may still be playing it.

## Verification

Run `mix deps.get --check-locked` and `./verify`. On the shared builder run each through heavy with HEAVY_PROJECT=vox. Compilation checks type consistency and unused private code with warnings treated as errors. Dialyzer checks the SDK against its declared types. Verification builds the Hex archive, runs the fake example and exercises all nine operator steps with loopback fixtures and synthetic credentials. The operator starts its own HTTP client under Mix. Regenerate checked-in bindings with `./generate.sh` using the locked protobuf plugin and Python `grpcio-tools==1.80.0`. The profile checks module and function documentation, complexity, nesting, file and function size and unused internal exports. It cannot determine usage of public APIs by external callers.

The separate operator command `mix run examples/live_check` uses VOX_LIVE_CLIENT_ID and VOX_LIVE_CLIENT_SECRET. VOX_LIVE_ADMIN=1 enables creating and deleting a temporary voice. Keep these values in the operator environment only.
