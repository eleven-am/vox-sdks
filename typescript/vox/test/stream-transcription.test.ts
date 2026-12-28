import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "../src/index.js";
import { jsonToStruct } from "../src/json.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";
import { collect, memberOf, ScriptedStream, until } from "./scripted-stream.js";

let fake: FakeVox;
let client: Client;
let stream: ScriptedStream;

beforeEach(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
});

afterEach(async () => {
  client.close();
  await fake.stop();
});

test("streamTranscription sends config first, waits for ready and maps every output", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription({
    language: "en",
    sampleRate: 16000,
    model: "parakeet",
    partials: true,
    partialWindowMs: 3000,
    partialStrideMs: 700,
    includeWordTimestamps: true,
    speechContext: true,
  });
  expectEqual("config", "streamTranscription(config)", stream.received[0], {
    config: {
      language: "en",
      sample_rate: 16000,
      model: "parakeet",
      partials: true,
      partial_window_ms: 3000,
      partial_stride_ms: 700,
      include_word_timestamps: true,
      temperature: 0,
      speech_context: true,
    },
    msg: "config",
  });
  stream.send({ speech_started: { timestamp_ms: 100 } });
  stream.send({ transcript: { text: "this is", is_partial: true, start_ms: 100, end_ms: 600 } });
  stream.send({ speech_stopped: { timestamp_ms: 1400 } });
  stream.send({
    transcript: {
      text: "this is a check",
      is_partial: false,
      start_ms: 100,
      end_ms: 1400,
      audio_duration_ms: 1300,
      processing_duration_ms: 90,
      model: "parakeet",
      eou_probability: 0.5,
      words: [{ word: "check", start_ms: 900, end_ms: 1400, confidence: 0.25 }],
      segments: [{ text: "this is a check", start_ms: 100, end_ms: 1400, words: [] }],
      speech_context: jsonToStruct({
        schema_version: 2,
        status: "failed",
        unavailable: ["speaker", "sounds"],
      }),
      entities: [{ type: "x", text: "y" }],
      topics: ["gone"],
    },
  });
  stream.send({ error: { message: "decoder stalled" } });
  const got = await collect(session.events(), 5);
  expectEqual("events", "five outputs", got, [
    { type: "speech_started", ms: 100 },
    { type: "partial", text: "this is", startMs: 100, endMs: 600 },
    { type: "speech_stopped", ms: 1400 },
    {
      type: "final",
      text: "this is a check",
      startMs: 100,
      endMs: 1400,
      audioDurationMs: 1300,
      processingDurationMs: 90,
      model: "parakeet",
      eouProbability: 0.5,
      words: [{ word: "check", startMs: 900, endMs: 1400, confidence: 0.25 }],
      segments: [{ text: "this is a check", startMs: 100, endMs: 1400, words: [] }],
      speechContext: { schemaVersion: 2, status: "failed", unavailable: ["speaker", "sounds"] },
    },
    { type: "error", message: "decoder stalled" },
  ]);
});

test("a final transcript with a malformed speech context is delivered without it", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription({ speechContext: true });
  stream.send({
    transcript: {
      text: "still here",
      is_partial: false,
      start_ms: 0,
      end_ms: 10,
      speech_context: jsonToStruct({ schema_version: 2, status: "complete", emotions: [] }),
    },
  });
  const got = await collect(session.events(), 1);
  expectEqual("events", "final with a complete context missing vocal and sounds", got, [
    {
      type: "final",
      text: "still here",
      startMs: 0,
      endMs: 10,
      audioDurationMs: 0,
      processingDurationMs: 0,
      model: "",
      words: [],
      segments: [],
    },
  ]);
});

test("input methods send PCM, Opus and encoded frames and finish sends EndOfStream", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription();
  const { input } = session;
  await input.sendPcm(new Uint8Array([1, 0]), 8000);
  await input.sendPcm(new Uint8Array([2, 0]));
  await input.sendOpus(new Uint8Array([3]), 48000, 2);
  await input.sendEncoded(new Uint8Array([4]), "wav");
  await input.finish();
  await until("all frames", () => stream.received.length >= 6 && stream.halfClosed);
  const frames = stream.received.slice(1).map((message) => {
    const member = memberOf(message);
    const body = message[member] as Record<string, unknown>;
    const bytes = (body["pcm16"] ?? body["data"]) as Buffer | undefined;
    return [
      member,
      bytes ? Array.from(bytes) : [],
      body["sample_rate"],
      body["channels"],
      body["format"],
    ];
  });
  expectEqual("frames", "pcm, pcm, opus, encoded, finish", frames, [
    ["audio", [1, 0], 8000, undefined, undefined],
    ["audio", [2, 0], 0, undefined, undefined],
    ["opus_frame", [3], 48000, 2, undefined],
    ["encoded_audio", [4], undefined, undefined, "wav"],
    ["end_of_stream", [], undefined, undefined, undefined],
  ]);
  stream.end();
  expectEqual("events after end", "stream.end()", await collect(session.events(), 1), []);
  await expectVoxError("send after finish", "sendPcm", () => input.sendPcm(new Uint8Array(2)), {
    kind: "closed",
  });
});

test("streamTranscription times out with Timeout(stream ready) when Vox is silent", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe");
  const started = client.streamTranscription({}, { timeoutMs: 50 });
  await expectVoxError("silent Vox", "timeout 50ms", () => started, {
    kind: "timeout",
    what: "stream ready",
  });
});

test("streamTranscription fails with rejected, carrying Vox's message, when it cannot open", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (_message, scripted) => {
    scripted.send({ error: { message: "unknown model nope" } });
  });
  await expectVoxError("not ready", "error first", () => client.streamTranscription(), {
    kind: "rejected",
    message: "unknown model nope",
    recoverable: false,
  });
});

test("sendPcm rejects a rate outside 8000 to 48000 Hz or a fraction with a RangeError", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription();
  for (const rate of [7999, 48001, 16000.5, Number.NaN, 0]) {
    await assert.rejects(
      () => session.input.sendPcm(new Uint8Array(2), rate),
      RangeError,
      `input: sampleRate ${String(rate)}, want RangeError`,
    );
  }
  await session.input.sendPcm(new Uint8Array(2), 8000);
  await session.input.sendPcm(new Uint8Array(2));
  await until("frames reach Vox", () => stream.received.length === 3);
  expectEqual(
    "frames sent",
    "two valid rates after five invalid",
    stream.received
      .slice(1)
      .map((message) => (message["audio"] as { sample_rate: number }).sample_rate),
    [8000, 0],
  );
});

test("sendOpus rejects what Vox rejects: an empty or oversize packet, a rate, a channel count", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription();
  const cases: [string, Uint8Array, number, number][] = [
    ["empty packet", new Uint8Array(0), 48000, 1],
    ["1276-byte packet", new Uint8Array(1276), 48000, 1],
    ["44100 Hz", new Uint8Array(10), 44100, 1],
    ["3 channels", new Uint8Array(10), 48000, 3],
  ];
  for (const [name, packet, rate, channels] of cases) {
    await assert.rejects(
      () => session.input.sendOpus(packet, rate, channels),
      RangeError,
      `input: ${name}, want RangeError`,
    );
  }
  await session.input.sendOpus(new Uint8Array(1275), 8000, 2);
  await session.input.sendOpus(new Uint8Array(10), 0, 1);
  await session.input.sendOpus(new Uint8Array(10), 48000, 0);
  await session.input.sendOpus(new Uint8Array(10), 0, 0);
  await until("frames reach Vox", () => stream.received.length === 5);
  expectEqual(
    "opus frames at Vox",
    "valid frame, then zero rate, zero channels, both zero",
    stream.received.slice(1).map((message) => {
      const { sample_rate: rate, channels } = message["opus_frame"] as {
        sample_rate: number;
        channels: number;
      };
      return [rate, channels];
    }),
    [
      [8000, 2],
      [48000, 1],
      [48000, 1],
      [48000, 1],
    ],
  );
});

test("a configured sample rate of 0 means Vox's default and opens the stream", async () => {
  stream = new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  await client.streamTranscription({ sampleRate: 0 });
  expectEqual(
    "config at Vox",
    "sampleRate 0",
    (stream.received[0]?.["config"] as { sample_rate: number }).sample_rate,
    0,
  );
});

test("a stream config with an out-of-range sample rate is a RangeError and opens nothing", async () => {
  await assert.rejects(
    () => client.streamTranscription({ sampleRate: 4000 }),
    RangeError,
    "input: sampleRate 4000, want RangeError",
  );
});
