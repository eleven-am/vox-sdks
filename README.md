# Vox SDKs

The Python, Go, Elixir, TypeScript and Rust SDKs support transcription,
synthesis, conversations and Vox-hosted WebRTC calls.

## Transport

All five server SDKs use native gRPC. Browser applications open one
same-origin WebSocket to the application gateway. The application keeps
Vox credentials and its internal Vox endpoint on the server.

The gateway proxies signaling and control only. Microphone and assistant audio
continue to flow directly between the browser and Vox over the negotiated
WebRTC ICE path. The application server never relays PCM.

## Packages

- `typescript/vox-rtc-client`: browser media and same-origin gateway signaling
- `python/vox`: gRPC transcription, speech, conversations and an ASGI gateway
- `go/vox`: gRPC transcription, speech, conversations and an HTTP gateway
- `typescript/vox`: native gRPC SDK (`@eleven-am/vox`) for transcription, synthesis,
  conversations, WebRTC control and the browser relay
- `rust/vox`: crate `eleven-vox`, native gRPC Vox SDK with an Axum browser gateway
- `elixir/vox`: gRPC transcription, speech, conversations and a Plug/WebSock gateway

All five server SDKs can now terminate the browser-facing same-origin
WebSocket. See each package README for its framework-native mounting API.

## Speech context

The five server SDKs expose final-turn speech context as native language types,
not unstructured maps. Schema v2 contains timestamped speaker `emotions` and
`vocal` events plus scored environmental `sounds`. The canonical example is
`fixtures/speech-context-v2.json`; only the Rust and Elixir test suites decode
it (Rust through a checked copy, Elixir directly). The Go, Python and
TypeScript suites use their own inputs.

Malformed or non-v2 context is handled in one of two ways:

- Rust and TypeScript omit the context and still deliver the transcript.
- Go, Python and Elixir report a protocol error instead of delivering that
  transcript.

## Security boundary

Browser code receives public ICE configuration only. It never receives the
Vox access token, internal hostname or transport credentials. Each WebSocket connection to the gateway owns exactly
one server-created session; frames on a connection can only ever address that
connection's session. Gateway lifecycle hooks receive the original incoming
request and complete server-side session; applications may inspect that
request (for example to enforce an Origin allowlist) or ignore it.

## Versioning

Each package is versioned independently.

- Go module tags use the module prefix, for example `go/vox/v0.1.0`.
- TypeScript tags use `typescript/vox/vX.Y.Z` and `typescript/vox-rtc-client/vX.Y.Z`.
- Python and Rust versions live in their package manifests.
- Elixir releases use the `elixir/vox/vX.Y.Z` tag prefix and Hex
  package version.
