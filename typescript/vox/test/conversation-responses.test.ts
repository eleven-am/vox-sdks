import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { jsonToStruct } from "../src/json.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { ConversationRig } from "./conversation-rig.js";
import { recordUnhandledRejections } from "./process-events.js";
import { memberOf, ScriptedStream, until } from "./scripted-stream.js";

const rig = new ConversationRig();

beforeEach(async () => {
  await rig.start();
});

afterEach(async () => {
  await rig.stop();
});

test("commands map to their wire messages", async () => {
  rig.serve();
  const conversation = await rig.open();
  await conversation.configure({ voice: "af_heart", turnPreviews: true });
  await conversation.startResponse({
    generationId: "g1",
    allowInterruptions: false,
    output: { model: "kokoro", speed: 0.5, params: { max_new_tokens: 8 } },
  });
  await conversation.appendText("Hello.", "g1");
  await conversation.commit("g1");
  await conversation.cancel("g1");
  await conversation.cancel();
  await conversation.sendAudio(new Uint8Array([1, 0, 2, 0]), 16000);
  await until("seven client messages", () => rig.stream.received.length >= 8);
  const [, ...commands] = rig.stream.received.map((message) => {
    const member = memberOf(message);
    return [member, message[member]] as const;
  });
  const update = commands[0]?.[1] as Record<string, unknown>;
  expectEqual(
    "configure",
    { voice: "af_heart" },
    [commands[0]?.[0], update["voice"], update["turn_previews"], update["stt_model"]],
    ["session_update", "af_heart", true, ""],
  );
  const start = commands[1]?.[1] as Record<string, unknown>;
  expectEqual(
    "start",
    "g1",
    [
      commands[1]?.[0],
      start["generation_id"],
      start["allow_interruptions"],
      start["supersedes_generation_id"],
      (start["output"] as Record<string, unknown>)["model"],
      (start["output"] as Record<string, unknown>)["speed"],
    ],
    ["response_start", "g1", false, "", "kokoro", 0.5],
  );
  expectEqual(
    "delta",
    "Hello.",
    commands.slice(2, 6),
    [
      ["response_delta", { delta: "Hello.", generation_id: "g1", allow_interruptions: undefined }],
      ["response_commit", { generation_id: "g1" }],
      ["response_cancel", { generation_id: "g1" }],
      ["response_cancel", { generation_id: "" }],
    ].map(([member, body]) => [
      member,
      Object.fromEntries(Object.entries(body as object).filter(([, value]) => value !== undefined)),
    ]),
  );
  const audio = commands[6]?.[1] as { pcm16: Buffer; sample_rate: number };
  expectEqual(
    "audio",
    "sendAudio",
    [commands[6]?.[0], Array.from(audio.pcm16), audio.sample_rate],
    ["audio_append", [1, 0, 2, 0], 16000],
  );
});

test("startResponseAndWait resolves Accepted on response_created with the same generation", async () => {
  rig.serve((message, scripted) => {
    if (memberOf(message) !== "response_start") return;
    const start = message["response_start"] as { generation_id: string };
    scripted.send({
      response_created: { response_id: "r-other", generation_id: "someone-else", output: {} },
    });
    scripted.send({
      response_created: {
        response_id: "r1",
        generation_id: start.generation_id,
        output: { model: "kokoro", language: "en", speed: 1, params: jsonToStruct({}) },
      },
    });
  });
  const conversation = await rig.open();
  const outcome = await conversation.startResponseAndWait(
    { generationId: "g1" },
    { timeoutMs: 1000 },
  );
  expectEqual("accepted", "g1", outcome, {
    kind: "accepted",
    generationId: "g1",
    responseId: "r1",
    output: { model: "kokoro", language: "en", speed: 1, params: {} },
  });
});

test("startResponseAndWait makes a UUID v4 generation ID when none is given and returns it", async () => {
  let sent = "";
  rig.serve((message, scripted) => {
    if (memberOf(message) !== "response_start") return;
    sent = (message["response_start"] as { generation_id: string }).generation_id;
    scripted.send({ response_created: { response_id: "r1", generation_id: sent, output: {} } });
  });
  const conversation = await rig.open();
  const outcome = await conversation.startResponseAndWait({});
  assert.match(
    sent,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    `input: no generation ID, got sent=${sent} want uuid v4`,
  );
  expectEqual("returned generation", "no generation ID", outcome.generationId, sent);
});

test("startResponseAndWait resolves Rejected on a correlated error event", async () => {
  rig.serve((message, scripted) => {
    if (memberOf(message) === "response_start") {
      scripted.send({
        error: {
          code: "response_already_active",
          message: "busy",
          recoverable: true,
          generation_id: "g1",
        },
      });
    }
  });
  const conversation = await rig.open();
  const outcome = await conversation.startResponseAndWait(
    { generationId: "g1" },
    { timeoutMs: 1000 },
  );
  expectEqual("rejected", "g1", outcome, {
    kind: "rejected",
    generationId: "g1",
    code: "response_already_active",
    message: "busy",
    recoverable: true,
  });
});

test("startResponseAndWait times out with Timeout(response start)", async () => {
  rig.serve();
  const conversation = await rig.open();
  await expectVoxError(
    "no answer",
    "timeout 50ms",
    () => conversation.startResponseAndWait({ generationId: "g1" }, { timeoutMs: 50 }),
    { kind: "timeout", what: "response start" },
  );
});

test("supersedeResponseAndWait sets supersedes_generation_id", async () => {
  let supersedes = "";
  rig.serve((message, scripted) => {
    if (memberOf(message) !== "response_start") return;
    const start = message["response_start"] as {
      generation_id: string;
      supersedes_generation_id: string;
    };
    supersedes = start.supersedes_generation_id;
    scripted.send({
      response_created: {
        response_id: "r2",
        generation_id: start.generation_id,
        supersedes_generation_id: supersedes,
        output: {},
      },
    });
  });
  const conversation = await rig.open();
  const outcome = await conversation.supersedeResponseAndWait(
    "g-old",
    { generationId: "g-new" },
    { timeoutMs: 1000 },
  );
  expectEqual("supersede", "g-old -> g-new", [supersedes, outcome.kind], ["g-old", "accepted"]);
});

test("speakText starts, waits, sends one delta, commits and returns Accepted", async () => {
  rig.serve((message, scripted) => {
    if (memberOf(message) === "response_start") {
      const start = message["response_start"] as { generation_id: string };
      scripted.send({
        response_created: { response_id: "r1", generation_id: start.generation_id, output: {} },
      });
    }
  });
  const conversation = await rig.open();
  const outcome = await conversation.speakText("Hello there.", { generationId: "g1" });
  await until("delta and commit", () => rig.stream.received.length >= 4);
  expectEqual(
    "sequence",
    "speakText",
    [outcome, ...rig.stream.received.slice(1).map(memberOf)],
    [
      { kind: "accepted", generationId: "g1", responseId: "r1", output: { params: {} } },
      "response_start",
      "response_delta",
      "response_commit",
    ],
  );
});

test("speakText returns Rejected without sending text when Vox rejects the start", async () => {
  rig.serve((message, scripted) => {
    if (memberOf(message) === "response_start") {
      scripted.send({
        error: {
          code: "response_rejected_user_speech",
          message: "user is talking",
          recoverable: true,
          generation_id: "g1",
        },
      });
    }
  });
  const conversation = await rig.open();
  const outcome = await conversation.speakText("Hi", { generationId: "g1" });
  expectEqual("rejected speak", "g1", outcome, {
    kind: "rejected",
    generationId: "g1",
    code: "response_rejected_user_speech",
    message: "user is talking",
    recoverable: true,
  });
  expectEqual("no text sent", "rejected start", rig.stream.received.map(memberOf), [
    "session_update",
    "response_start",
  ]);
});

test("response helpers after the stream ended reject with closed and leave no unhandled rejection", async () => {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.end();
  for await (const event of conversation.events()) assert.ok(event);
  const unhandled = recordUnhandledRejections();
  try {
    await expectVoxError(
      "startResponseAndWait after end",
      "stream ended",
      () => conversation.startResponseAndWait({}, { timeoutMs: 1000 }),
      { kind: "closed" },
    );
    await expectVoxError(
      "speakText after end",
      "stream ended",
      () => conversation.speakText("hi"),
      {
        kind: "closed",
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    unhandled.stop();
  }
  expectEqual("unhandled rejections", "helpers after end", unhandled.seen.length, 0);
});

test("a response_created without effective output is a protocol error, not an Accepted", async () => {
  rig.serve((message, scripted) => {
    if (memberOf(message) !== "response_start") return;
    const start = message["response_start"] as { generation_id: string };
    scripted.send({ response_created: { response_id: "r1", generation_id: start.generation_id } });
  });
  const conversation = await rig.open();
  await expectVoxError(
    "missing output",
    "response_created without output",
    () => conversation.startResponseAndWait({ generationId: "g1" }, { timeoutMs: 1000 }),
    { kind: "protocol" },
  );
});

test("sendAudio rejects an out-of-range rate with a RangeError and sends nothing", async () => {
  const received: string[] = [];
  rig.serve((message) => void received.push(memberOf(message)));
  const conversation = await rig.open();
  await assert.rejects(
    () => conversation.sendAudio(new Uint8Array(2), 96000),
    RangeError,
    "input: sampleRate 96000, want RangeError",
  );
  await conversation.sendAudio(new Uint8Array(2), 16000);
  await until("valid frame reaches Vox", () => received.includes("audio_append"));
  expectEqual(
    "frames at Vox",
    "one invalid then one valid",
    received.filter((m) => m === "audio_append").length,
    1,
  );
});

test("configure rejects an out-of-range session sample rate with a RangeError", async () => {
  rig.serve(() => undefined);
  const conversation = await rig.open();
  await assert.rejects(
    () => conversation.configure({ sampleRate: 96000 }),
    RangeError,
    "input: configure sampleRate 96000, want RangeError",
  );
  await conversation.configure({ sampleRate: 48000 });
  await conversation.configure({ sampleRate: 0 });
});

test("sendAudio validates PCM like Vox does: complete samples, 1 to 200 ms, the session rate", async () => {
  const received: string[] = [];
  rig.serve((message) => void received.push(memberOf(message)));
  const conversation = await rig.open();
  const cases: [string, Uint8Array, number | undefined][] = [
    ["empty", new Uint8Array(0), undefined],
    ["odd byte count", new Uint8Array(3), undefined],
    ["over 200 ms at 16 kHz", new Uint8Array(6402), undefined],
    ["another rate than the session", new Uint8Array(2), 8000],
  ];
  for (const [name, pcm, rate] of cases) {
    await assert.rejects(
      () => conversation.sendAudio(pcm, rate),
      RangeError,
      `input: ${name}, want RangeError`,
    );
  }
  await conversation.sendAudio(new Uint8Array(6400), 16000);
  await conversation.sendAudio(new Uint8Array(2));
  await until(
    "valid chunks reach Vox",
    () => received.filter((m) => m === "audio_append").length === 2,
  );
});

test("converse uses the settings as they were when it was called, even if the caller changes them", async () => {
  const stream = new ScriptedStream(rig.fake, "ConversationService.Converse");
  const settings = { speechContext: true };
  const opening = rig.client.converse(settings);
  await until("session_update at Vox", () => stream.received.length === 1);
  settings.speechContext = false;
  stream.send({ session_created: { sample_rate: 16000 } });
  const conversation = await opening;
  expectEqual(
    "recognition",
    "settings changed between the write and the reply",
    [
      conversation.recognition,
      (stream.received[0]?.["session_update"] as Record<string, unknown>)["speech_context"],
    ],
    [{ includeWordTimestamps: false, speechContext: true }, true],
  );
});

test("PCM checks use the sample rate Vox acknowledged when it opened the session", async () => {
  const stream = new ScriptedStream(
    rig.fake,
    "ConversationService.Converse",
    (message, scripted) => {
      if (memberOf(message) === "session_update")
        scripted.send({ session_created: { sample_rate: 24000 } });
    },
  );
  const conversation = await rig.client.converse({ sampleRate: 16000 });
  await conversation.sendAudio(new Uint8Array(2), 24000);
  await assert.rejects(
    () => conversation.sendAudio(new Uint8Array(2), 16000),
    RangeError,
    "input: the requested 16000 while Vox acknowledged 24000, want RangeError",
  );
  await until("valid chunk at Vox", () =>
    stream.received.some((m) => memberOf(m) === "audio_append"),
  );
});
