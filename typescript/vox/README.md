# @eleven-am/vox

TypeScript SDK for Vox over its native gRPC API. Node 20 or newer, ESM only.

It covers transcription (unary and streaming), synthesis, voices, models,
health, the PCM conversation call (`Converse`), WebRTC session control, and a
relay that lets browsers use the unchanged `@eleven-am/vox-rtc-client`
signaling protocol against your server.

```sh
npm install @eleven-am/vox
```

## Client

```ts
import { Client } from "@eleven-am/vox";

const client = new Client({
  endpoint: "https://vox.example.com",
  tokenSource: async () => fetchBearerToken(),
});
```

`tokenSource` is called before every RPC and stream open, so token refresh is
yours to implement. It may be omitted only for a loopback endpoint. `https://`
uses TLS with Node's trusted roots. A malformed endpoint, or a remote endpoint
without a token source, throws a `TypeError` from the constructor. Unary calls
have a 120 second deadline; change it with `requestTimeoutMs`.

`client.close()` cancels every open call. Their events end, and every later
call fails with a `closed` error.

## Transcription

```ts
const transcript = await client.transcribe(wavBytes, { formatHint: "wav", wordTimestamps: true });
console.log(transcript.text, transcript.segments.length);
```

Streaming:

```ts
const stream = await client.streamTranscription({ sampleRate: 16000 }, { timeoutMs: 5000 });
await stream.input.sendPcm(pcm16Frame);
await stream.input.finish();
for await (const event of stream.events()) {
  if (event.type === "partial") console.log("partial", event.text);
  if (event.type === "final") console.log("final", event.text);
  if (event.type === "error") console.error(event.message);
}
stream.cancel();
```

## Synthesis, voices, models, health

```ts
const audio = await client.synthesizeAll("Hello from Vox.", { voice: "af_heart" });
for await (const chunk of client.synthesize("Streaming speech.")) {
  play(chunk);
}

const voices = await client.listVoices();
const created = await client.createVoice("my-voice", wavBytes, { formatHint: "wav" });
await client.deleteVoice(created.voice.id);

const models = await client.listModels();
const health = await client.health();
```

## PCM conversation

```ts
const conversation = await client.converse({ sttModel: "parakeet", sampleRate: 16000 });
await conversation.sendAudio(pcm16Frame);

for await (const event of conversation.events()) {
  if (event.type === "transcript_done") {
    const outcome = await conversation.speakText(`You said: ${event.transcript}`);
    if (outcome.kind === "rejected") console.warn(outcome.code, outcome.message);
  }
  if (event.type === "audio_delta") play(event.audio, event.sampleRate);
}
await conversation.close();
```

Commands are shared by `Conversation` and `RtcCall`: `configure`,
`startResponse`, `appendText`, `commit`, `cancel`, `startResponseAndWait`,
`supersedeResponseAndWait` and `speakText`. The last three return
`{kind: "accepted", generationId, responseId, output}` or
`{kind: "rejected", generationId, code, message, recoverable}`; a rejection is a
value, not an exception. If Vox answers neither way in time they throw a `timeout`
error carrying the `generationId`, so you can still `cancel` it.

`configure` waits for Vox's answer: it resolves when the session was applied and
throws a `rejected` error when Vox refuses the settings. One configuration is in
flight at a time, and a configuration that timed out keeps its place until Vox
answers it. Its `timeout` error ("session update") has no `generationId`, because a
session update has no generation. The settings object is copied when `configure`
(or `converse`) is called, so changing it afterwards has no effect.
Options such as `timeoutMs` are passed as the last argument.

In-call failures arrive as `error` events. Failures of the call itself reject
with `VoxError`, whose `detail.kind` is one of `token_unavailable`,
`invalid_token`, `rpc`, `closed`, `timeout`, `protocol` or `rejected`
(`rejected` means Vox refused the session settings or the attach with an error
message; it carries Vox's `code`, `message` and `recoverable`). Mistakes in how
you call the SDK throw `TypeError` or `RangeError`.

A message from a newer Vox that this version does not know is skipped. Use
`observe(observer)` to watch events without consuming them; an observer must not
throw. `events()` buffers up to 4,096 unread events, then the call ends and the
iteration fails with `closed` ("event consumer stalled"), so always drain it.
`close()` waits up to 5 seconds for Vox to end the stream, then cancels it.

Playback obligations: honour `audio_suspend`, `audio_resume` and `audio_clear`
in your player, and apply echo cancellation on the capture side. The SDK does
not reconnect; a closed call must be opened again.

## WebRTC

```ts
const bootstrap = await client.createRtcSession();
const call = await client.attachRtc(bootstrap.sessionId);
await call.sendOffer(offerSdp, { generation: 1 });
for await (const event of call.events()) {
  if (event.type === "answer") applyAnswer(event.description);
}
await call.close("done");
```

Besides `sendOffer`, an `RtcCall` has `sendCandidate`, `sendCandidatesComplete`
and `sendClientEvent(name, json)`. Only the creator of a session may attach, and
Vox does not let a backend reattach after its control stream drops, so the SDK
does not reconnect.

## Browser relay

```ts
import { createServer } from "node:http";
import { Client, createRelay } from "@eleven-am/vox";

const client = new Client({ endpoint: "https://vox.example.com", tokenSource });
const relay = createRelay({
  client,
  path: "/api/vox/rtc",
  onSession: async (request, call) => {
    authorize(request);
    await call.configure({ voice: "af_heart" });
  },
});

const server = createServer();
relay.attach(server);
server.listen(3000);
```

The relay owns one Vox call per browser WebSocket, forwards signaling and
conversation events in the browser client's wire format, and closes the call
when the browser disconnects. It never relays audio and never closes the
`Client`. `relay.close(reason)` ends active sessions and refuses new ones.

`onSession(request, call)` runs after the control stream attaches and before the
browser is told the session is ready. Authenticate from `request`; throw to
refuse. Without a hook the relay sends a default `session_update`. The relay
consumes `call.events()`, so watch the call with `call.observe`. `onSessionClosed`
runs once when a session ends, and `onError` receives failures with no other
caller.

## Development

```sh
npm run typecheck && npm run lint && npm run format:check && npm test
npm run verify
```

`src/generated/vox-descriptor.ts` is generated from `proto/vox.proto` by
`npm run generate`; a test fails when it drifts. `npm run verify` builds, runs the tests and an example against the in-process fake server, and lists what it could not test. `examples/live-check.ts`
exercises a live deployment and is never run by the test suite.

## Encoded speech

Use `await client.synthesizeFile("Hello", EncodedFormat.MP3)` to collect MP3 bytes.
Choose `EncodedFormat.OPUS` for Ogg Opus. The streaming method `synthesizeEncoded`
takes the same arguments and yields chunks with data, sample rate and a final flag.
Append bytes in order because chunks may split frames. Only a successful RPC
yields the final chunk. Discard partial output on failure. A server that sends
PCM instead of the requested format raises a protocol error. The live check
includes an MP3 header check.
