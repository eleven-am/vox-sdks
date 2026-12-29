import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "../src/index.js";
import { jsonToStruct, structToJson, type WireStruct } from "../src/json.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { fail, FakeVox } from "./fake-vox.js";

let fake: FakeVox;
let client: Client;

before(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
});

after(async () => {
  client.close();
  await fake.stop();
});

function float32Bytes(samples: number[]): Buffer {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4));
  return bytes;
}

test("health maps status and optional detail", async () => {
  fake.unary("HealthService.Health", () => ({ status: "ok", detail: "warm" }));
  expectEqual("health with detail", "Health", await client.health(), {
    status: "ok",
    detail: "warm",
  });
  fake.unary("HealthService.Health", () => ({ status: "ok" }));
  expectEqual("health without detail", "Health", await client.health(), { status: "ok" });
});

test("listModels and showModel map their responses", async () => {
  fake.unary("ModelService.List", () => ({
    models: [
      {
        name: "kokoro:v1",
        type: "tts",
        format: "onnx",
        architecture: "kokoro",
        size_bytes: "1234",
        description: "voice",
      },
    ],
  }));
  fake.unary("ModelService.Show", (request: { name: string }) => ({
    name: request.name,
    config: { rate: "24000" },
    layers: [{ media_type: "model", digest: "sha256:abc", size: "99", filename: "m.onnx" }],
  }));
  expectEqual("listModels", "List", await client.listModels(), [
    {
      name: "kokoro:v1",
      type: "tts",
      format: "onnx",
      architecture: "kokoro",
      sizeBytes: 1234,
      description: "voice",
    },
  ]);
  expectEqual("showModel", "kokoro:v1", await client.showModel("kokoro:v1"), {
    name: "kokoro:v1",
    config: { rate: "24000" },
    layers: [{ mediaType: "model", digest: "sha256:abc", size: 99, filename: "m.onnx" }],
  });
});

test("a Vox failure surfaces as an rpc error with the gRPC status", async () => {
  fake.unary("ModelService.Show", () => {
    throw fail(5, "model not found");
  });
  await expectVoxError("showModel missing", "ghost", () => client.showModel("ghost"), {
    kind: "rpc",
    code: 5,
    message: "model not found",
  });
});

test("transcribe maps options and the transcript, leaving out entities and topics", async () => {
  let seen: Record<string, unknown> = {};
  fake.unary("TranscriptionService.Transcribe", (request: Record<string, unknown>) => {
    seen = request;
    return {
      model: "parakeet",
      text: "this is a check",
      language: "en",
      duration_ms: 1500,
      processing_ms: 120,
      segments: [
        {
          text: "this is a check",
          start_ms: 0,
          end_ms: 1500,
          words: [
            { word: "check", start_ms: 900, end_ms: 1500, confidence: 0.5 },
            { word: "this", start_ms: 0, end_ms: 200 },
          ],
        },
      ],
      entities: [{ type: "x", text: "y", start_char: 0, end_char: 1 }],
      topics: ["retired"],
      speech_context: jsonToStruct({
        schema_version: 2,
        status: "partial",
        unavailable: ["speaker"],
        sounds: [{ label: "laugh", start_ms: 10, end_ms: 20, score: 0.5 }],
      }),
    };
  });
  const audio = new Uint8Array([1, 2, 3]);
  const options = {
    model: "m",
    language: "en",
    wordTimestamps: true,
    formatHint: "wav",
    speechContext: true,
  };
  const transcript = await client.transcribe(audio, options);
  expectEqual(
    "request",
    options,
    { ...seen, audio: Array.from(seen["audio"] as Uint8Array) },
    {
      audio: [1, 2, 3],
      model: "m",
      language: "en",
      word_timestamps: true,
      temperature: 0,
      format_hint: "wav",
      speech_context: true,
    },
  );
  expectEqual("transcript", "Transcribe", transcript, {
    model: "parakeet",
    text: "this is a check",
    language: "en",
    durationMs: 1500,
    processingMs: 120,
    segments: [
      {
        text: "this is a check",
        startMs: 0,
        endMs: 1500,
        words: [
          { word: "check", startMs: 900, endMs: 1500, confidence: 0.5 },
          { word: "this", startMs: 0, endMs: 200 },
        ],
      },
    ],
    speechContext: {
      schemaVersion: 2,
      status: "partial",
      sounds: [{ label: "laugh", startMs: 10, endMs: 20, score: 0.5 }],
      unavailable: ["speaker"],
    },
  });
});

test("transcribe delivers the transcript without a speech context of an unsupported version", async () => {
  fake.unary("TranscriptionService.Transcribe", () => ({
    model: "parakeet",
    text: "still here",
    language: "en",
    duration_ms: 10,
    processing_ms: 1,
    segments: [],
    speech_context: jsonToStruct({ schema_version: 3, status: "complete" }),
  }));
  const transcript = await client.transcribe(new Uint8Array([1]), { speechContext: true });
  expectEqual("transcript", "Transcribe with schema_version 3", transcript, {
    model: "parakeet",
    text: "still here",
    language: "en",
    durationMs: 10,
    processingMs: 1,
    segments: [],
  });
});

test("transcribe rejects audio over 64 MiB locally and accepts exactly 64 MiB", async () => {
  fake.calls.length = 0;
  fake.unary("TranscriptionService.Transcribe", () => ({ model: "m", text: "ok", language: "en" }));
  const tooBig = new Uint8Array(64 * 1024 * 1024 + 1);
  await assert.rejects(
    () => client.transcribe(tooBig),
    RangeError,
    `input: ${tooBig.byteLength} bytes, want RangeError`,
  );
  expectEqual("network calls", tooBig.byteLength, fake.calls.length, 0);
  const exact = await client.transcribe(new Uint8Array(64 * 1024 * 1024));
  expectEqual("64 MiB text", 64 * 1024 * 1024, exact.text, "ok");
});

test("synthesize streams chunks and synthesizeAll concatenates them with the sample rate", async () => {
  let seen: Record<string, unknown> = {};
  fake.serverStream("SynthesisService.Synthesize", (request: Record<string, unknown>, call) => {
    seen = request;
    call.write({ audio: float32Bytes([0, 1]), sample_rate: 24000, is_final: false });
    call.write({ audio: float32Bytes([-1]), sample_rate: 24000, is_final: true });
    call.end();
  });
  const options = {
    model: "kokoro",
    voice: "af_heart",
    language: "en",
    speed: 1.5,
    params: { max_new_tokens: 512, flags: [true, null] },
  };
  const chunks = [];
  for await (const chunk of client.synthesize("hello", options)) chunks.push(chunk);
  expectEqual(
    "chunks",
    "hello",
    chunks.map((chunk) => [Array.from(chunk.pcm16), chunk.sampleRate, chunk.isFinal]),
    [
      [[0, 0, 255, 127], 24000, false],
      [[1, 128], 24000, true],
    ],
  );
  expectEqual(
    "request",
    options,
    {
      model: seen["model"],
      input: seen["input"],
      voice: seen["voice"],
      speed: seen["speed"],
      language: seen["language"],
    },
    {
      model: "kokoro",
      input: "hello",
      voice: "af_heart",
      speed: 1.5,
      language: "en",
    },
  );
  const all = await client.synthesizeAll("hello", options);
  expectEqual(
    "synthesizeAll",
    "hello",
    [Array.from(all.pcm16), all.sampleRate],
    [[0, 0, 255, 127, 1, 128], 24000],
  );
});

test("synthesize fails with protocol when a chunk is not whole float32 samples", async () => {
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    call.write({ audio: Buffer.from([1, 2, 3, 4, 5]), sample_rate: 24000, is_final: true });
    call.end();
  });
  await expectVoxError("5-byte chunk", [1, 2, 3, 4, 5], () => client.synthesizeAll("hello"), {
    kind: "protocol",
  });
});

test("synthesize passes params as a protobuf struct", async () => {
  let params: unknown;
  fake.serverStream("SynthesisService.Synthesize", (request: { params: unknown }, call) => {
    params = request.params;
    call.end();
  });
  for await (const chunk of client.synthesize("hi", {
    params: { a: 1, b: "x", c: [true, null], d: { e: false } },
  }))
    assert.fail(`unexpected chunk ${JSON.stringify(chunk)}`);
  expectEqual(
    "params as JSON",
    { a: 1, b: "x", c: [true, null], d: { e: false } },
    structToJson(params as WireStruct),
    { a: 1, b: "x", c: [true, null], d: { e: false } },
  );
});

test("synthesizeAll fails with protocol when Vox sends no audio", async () => {
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    call.end();
  });
  await expectVoxError("empty stream", "hello", () => client.synthesizeAll("hello"), {
    kind: "protocol",
  });
});

test("a synthesize failure raises an rpc error while iterating", async () => {
  fake.serverStream("SynthesisService.Synthesize", (_request, call) => {
    call.emit("error", fail(8, "quota"));
  });
  await expectVoxError("failing stream", "hello", () => client.synthesizeAll("hello"), {
    kind: "rpc",
    code: 8,
    message: "quota",
  });
});

test("voices: list, create and delete map their requests and responses", async () => {
  const voice = {
    id: "v1",
    name: "Ada",
    language: "en",
    gender: "f",
    description: "d",
    is_cloned: true,
    model: "chatterbox",
  };
  let listed = "";
  let created: Record<string, unknown> = {};
  fake.unary("SynthesisService.ListVoices", (request: { model: string }) => {
    listed = request.model;
    return { voices: [voice] };
  });
  fake.unary("SynthesisService.CreateVoice", (request: Record<string, unknown>) => {
    created = request;
    return { voice, created_at: "1767225600" };
  });
  fake.unary("SynthesisService.DeleteVoice", (request: { id: string }) => ({
    id: request.id,
    deleted: true,
  }));
  const expected = {
    id: "v1",
    name: "Ada",
    language: "en",
    gender: "f",
    description: "d",
    isCloned: true,
    model: "chatterbox",
  };
  expectEqual("listVoices", "chatterbox", await client.listVoices("chatterbox"), [expected]);
  expectEqual("model filter", "chatterbox", listed, "chatterbox");
  const options = { language: "en", gender: "f", referenceText: "hello", formatHint: "wav" };
  expectEqual(
    "createVoice",
    options,
    await client.createVoice("Ada", new Uint8Array([9]), options),
    { voice: expected, createdAt: 1767225600 },
  );
  expectEqual(
    "create request",
    options,
    {
      name: created["name"],
      language: created["language"],
      gender: created["gender"],
      reference_text: created["reference_text"],
      format_hint: created["format_hint"],
      audio: Array.from(created["audio"] as Uint8Array),
    },
    {
      name: "Ada",
      language: "en",
      gender: "f",
      reference_text: "hello",
      format_hint: "wav",
      audio: [9],
    },
  );
  expectEqual("deleteVoice", "v1", await client.deleteVoice("v1"), { id: "v1", deleted: true });
});
