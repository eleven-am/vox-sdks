import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { expectEqual } from "./expect.js";
import { connect, startRelay, type RelayHarness } from "./relay-harness.js";
import { memberOf, until } from "./scripted-stream.js";

let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

test("onSession runs before gateway.ready with the request and a call the app can drive", async () => {
  const order: string[] = [];
  let seenUrl: string | undefined;
  harness = await startRelay({
    onSession: async (request, call) => {
      seenUrl = request.url;
      order.push("hook");
      await call.configure({ voice: "af_heart" });
      order.push("configured");
    },
  });
  const browser = await connect(harness);
  const ready = await browser.next("gateway.ready");
  order.push(ready.type);
  expectEqual("order", "hook before ready", order, ["hook", "configured", "gateway.ready"]);
  assert.equal(
    seenUrl,
    "/api/vox/rtc",
    `input: browser connected to the relay path, got url=${String(seenUrl)} want /api/vox/rtc`,
  );
  await until(
    "configure at Vox",
    () => harness?.vox.received.some((message) => memberOf(message) === "session_update") === true,
  );
});

test("without an onSession hook the relay sends Vox's default session_update before ready", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const updates = harness.vox.received.filter((message) => memberOf(message) === "session_update");
  expectEqual("default session_update", "no hook", updates.length, 1);
});

test("the app watches the call with observe while the relay consumes events", async () => {
  const transcripts: string[] = [];
  harness = await startRelay({
    onSession: (_request, call) => {
      call.observe({
        event: (event) => {
          if (event.type === "transcript_done") transcripts.push(event.transcript);
        },
        end: () => undefined,
      });
    },
  });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  harness.vox.send({
    conversation: {
      transcript_done: { transcript: "hello", language: "en", start_ms: 1, end_ms: 2 },
    },
  });
  const frame = await browser.next("transcript");
  await until("app saw transcript", () => transcripts.length === 1);
  expectEqual(
    "both consumers",
    "transcript_done",
    [frame.type, transcripts],
    ["conversation.item.input_audio_transcription.completed", ["hello"]],
  );
});

test("a throwing onSession sends gateway.error, closes the socket with 1011 and runs the closed hook", async () => {
  const closed: string[] = [];
  harness = await startRelay({
    onSession: () => {
      throw new Error("user not allowed");
    },
    onSessionClosed: (context) => void closed.push(context.reason),
  });
  const browser = await connect(harness);
  const error = await browser.next("gateway.error");
  expectEqual("gateway.error", "hook threw", error, {
    type: "gateway.error",
    payload: { message: "user not allowed" },
  });
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  const outcome = await browser.closed;
  expectEqual(
    "socket close",
    "hook threw",
    [outcome.code, closed],
    [1011, ["session_hook_failed"]],
  );
});

test("relay.close during a slow hook waits for the hook, closes with 1001 and settles after the close", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const closed: string[] = [];
  let hookRunning = false;
  harness = await startRelay({
    onSession: () => {
      hookRunning = true;
      return gate;
    },
    onSessionClosed: (context) => void closed.push(context.reason),
  });
  const browser = await connect(harness);
  await until("hook is running", () => hookRunning);
  let settled = false;
  const closing = harness.relay.close("deploy").then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("close settled while hook pending", "relay.close", settled, false);
  release();
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await closing;
  expectEqual("socket close", "deploy", await browser.closed, { code: 1001, reason: "deploy" });
  expectEqual("closed hook", "deploy", closed, ["deploy"]);
});
