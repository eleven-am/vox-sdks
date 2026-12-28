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
yours to implement. It may be omitted only for a loopback `http://` endpoint.
`https://` uses TLS with the system roots. Call `client.close()` when finished.

## Transcription

```ts
const transcript = await client.transcribe(wavBytes, { formatHint: "wav", wordTimestamps: true });
console.log(transcript.text, transcript.segments.length);
```

Streaming:

```ts
const { input, events } = await client.streamTranscription({ sampleRate: 16000 });
await input.sendPcm(pcm16Frame);
await input.finish();
for await (const event of events) {
  if (event.type === "partial") console.log("partial", event.text);
  if (event.type === "final") console.log("final", event.text);
  if (event.type === "error") console.error(event.message);
}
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
    await conversation.speakText(`You said: ${event.transcript}`);
  }
  if (event.type === "audio_delta") play(event.audio, event.sampleRate);
}
await conversation.close();
```

Commands are shared by `Conversation` and `RtcCall`: `configure`,
`startResponse`, `appendText`, `commit`, `cancel`, `startResponseAndWait`,
`supersedeResponseAndWait` and `speakText`. `speakText` throws a `protocol`
error when Vox rejects the start.

In-call failures arrive as `error` events. Failures of the call itself reject
with `VoxError`, whose `detail.kind` is one of `token_unavailable`,
`invalid_token`, `rpc`, `closed`, `timeout` or `protocol`.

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

## Browser relay

```ts
import { createServer } from "node:http";
import { Client, createRelay } from "@eleven-am/vox";

const client = new Client({ endpoint: "https://vox.example.com", tokenSource });
const relay = createRelay({
  client,
  path: "/api/vox/rtc",
  onSessionCreated: async ({ request, call }) => {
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

## Development

```sh
npm run typecheck && npm run lint && npm run format:check && npm test
npm run verify
```

`src/generated/vox-descriptor.ts` is generated from `proto/vox.proto` by
`npm run generate`; a test fails when it drifts. `npm run verify` builds, runs the tests and an example against the in-process fake server, and lists what it could not test. `examples/live-check.ts`
exercises a live deployment and is never run by the test suite.
