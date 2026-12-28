import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { expectEqual } from "./expect.js";
import { connect, startRelay, type HarnessOptions, type RelayHarness } from "./relay-harness.js";
import { memberOf, until, type ScriptedStream, type WireMessage } from "./scripted-stream.js";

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
  expectEqual("socket close", "hook threw", [outcome.code, closed], [1011, ["user not allowed"]]);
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

test("a delayed refusing hook sees no browser command and no session event before it accepts", async () => {
  let refuse: () => void = () => undefined;
  const gate = new Promise<void>((_resolve, reject) => {
    refuse = () => reject(new Error("not allowed"));
  });
  let hookRunning = false;
  harness = await startRelay({
    onSession: () => {
      hookRunning = true;
      return gate;
    },
  });
  const browser = await connect(harness);
  await until("hook is running", () => hookRunning);
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "early" }, generation: 1 }, "early-1");
  browser.send("rtc.close", { reason: "early" }, "early-2");
  harness.vox.send({ conversation: { speech_started: { timestamp_ms: 1 } } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expectEqual("browser frames while pending", "hook pending", browser.frames, []);
  expectEqual(
    "commands at Vox while pending",
    "offer and close sent early",
    harness.vox.received.map(memberOf),
    ["attach"],
  );
  refuse();
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await browser.closed;
  expectEqual(
    "frames after refusal",
    "refusing hook",
    browser.frames.map((frame) => frame.type),
    ["gateway.error"],
  );
  expectEqual(
    "commands at Vox after refusal",
    "refusing hook",
    harness.vox.received.map(memberOf).filter((member) => member === "offer"),
    [],
  );
});

test("browser messages sent before the hook accepts run in order once it does", async () => {
  let accept: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    accept = resolve;
  });
  let hookRunning = false;
  harness = await startRelay({
    onSession: () => {
      hookRunning = true;
      return gate;
    },
  });
  const browser = await connect(harness);
  await until("hook is running", () => hookRunning);
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "early" } }, "early-1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("not yet sent", "offer before accept", harness.vox.received.map(memberOf), [
    "attach",
  ]);
  accept();
  await until(
    "offer sent",
    () => harness?.vox.received.some((m) => memberOf(m) === "offer") === true,
  );
  expectEqual("ready first", "accepted hook", (await browser.next("ready")).type, "gateway.ready");
});

test("a refused session forwards nothing in either direction while its teardown is delayed", async () => {
  let release: () => void = () => undefined;
  const teardown = new Promise<void>((resolve) => {
    release = resolve;
  });
  harness = await startRelay({
    onSession: () => {
      throw new Error("refused");
    },
    onSessionClosed: () => teardown,
    onVoxMessage: (message, scripted) => {
      if (memberOf(message) === "close") scripted.hold();
    },
  });
  const browser = await connect(harness);
  const error = await browser.next("gateway.error");
  await until("close frame reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.send({ conversation: { speech_started: { timestamp_ms: 1 } } });
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "late" } }, "late-1");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expectEqual(
    "after the refusal",
    "event from Vox and offer from the browser during teardown",
    [
      error.type,
      browser.frames.map((frame) => frame.type),
      harness.vox.received.map(memberOf).filter((member) => member === "offer"),
    ],
    ["gateway.error", ["gateway.error"], []],
  );
  release();
  harness.vox.end();
  await browser.closed;
});

test("the call ending while the hook is held ends the session at once, and the hook's late refusal is ignored", async () => {
  const deadline = <Value>(label: string, wait: Promise<Value>): Promise<Value> =>
    Promise.race([
      wait,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`${label} still pending after 1 s`)), 1000),
      ),
    ]);
  for (const [name, end, reason] of [
    ["upstream EOF", (vox: ScriptedStream) => vox.end(), "control_stream_ended"],
    [
      "upstream failure",
      (vox: ScriptedStream) => vox.fail(14, "vox restarting"),
      "control_stream_failed",
    ],
  ] as const) {
    let refuse: () => void = () => undefined;
    const latch = new Promise<void>((_resolve, reject) => {
      refuse = () => reject(new Error("late refusal"));
    });
    let hookRunning = false;
    let upstreamEnded = false;
    const closed: string[] = [];
    harness = await startRelay({
      onSession: (_request, call) => {
        hookRunning = true;
        call.observe({ event: () => undefined, end: () => void (upstreamEnded = true) });
        return latch;
      },
      onSessionClosed: (context) => void closed.push(context.reason),
    });
    const browser = await connect(harness);
    await until("hook is running", () => hookRunning);
    end(harness.vox);
    await until("the SDK saw the end", () => upstreamEnded);
    const outcome = await deadline(`${name}: browser close`, browser.closed);
    await deadline(`${name}: relay.close`, harness.relay.close("test_complete"));
    refuse();
    expectEqual(
      name,
      "call ended while the hook is held by a latch that is never released in time",
      [browser.frames.map((frame) => frame.type), outcome, closed],
      [[], { code: 1000, reason }, [reason]],
    );
    await harness.stop();
    harness = undefined;
  }
});

test("a buffer overflow while the hook never settles still closes the session and lets relay.close finish", async () => {
  let releaseClosedHook: () => void = () => undefined;
  const closedHookGate = new Promise<void>((resolve) => {
    releaseClosedHook = resolve;
  });
  let hookRunning = false;
  const closed: string[] = [];
  harness = await startRelay({
    onSession: () => {
      hookRunning = true;
      return new Promise<void>(() => undefined);
    },
    onSessionClosed: async (context) => {
      closed.push(context.reason);
      await closedHookGate;
    },
  });
  const browser = await connect(harness);
  await until("hook is running", () => hookRunning);
  for (let count = 0; count < 300; count += 1) {
    harness.vox.send({ conversation: { speech_started: { timestamp_ms: count } } });
  }
  await until("teardown reached the closed hook", () => closed.length === 1);
  let relayClosed = false;
  const closing = harness.relay.close("test_complete").then(() => void (relayClosed = true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expectEqual("before the closed hook returns", "overflow, hook pending", relayClosed, false);
  releaseClosedHook();
  await closing;
  const outcome = await browser.closed;
  expectEqual(
    "overflow close",
    "300 events held by a hook that never settles",
    [outcome, closed],
    [{ code: 1011, reason: "session_setup_buffer_overflow" }, ["session_setup_buffer_overflow"]],
  );
});

test("a hook that watches the call to its end, and an early upstream failure, never see gateway.ready", async () => {
  for (const [name, end, reason] of [
    ["upstream EOF", (vox: { end(): void }) => vox.end(), "control_stream_ended"],
    [
      "upstream failure",
      (vox: { fail(code: number, details: string): void }) => vox.fail(14, "vox restarting"),
      "control_stream_failed",
    ],
  ] as const) {
    let hookRunning = false;
    const closed: string[] = [];
    harness = await startRelay({
      onSession: (_request, call) => {
        hookRunning = true;
        return new Promise<void>((resolve) => {
          call.observe({ event: () => undefined, end: () => resolve() });
        });
      },
      onSessionClosed: (context) => void closed.push(context.reason),
    });
    const browser = await connect(harness);
    await until("hook is running", () => hookRunning);
    end(harness.vox as never);
    const outcome = await browser.closed;
    expectEqual(
      name,
      "hook returns when the call ends",
      [browser.frames.map((frame) => frame.type), outcome.code, closed],
      [[], 1000, [reason]],
    );
    await harness.stop();
    harness = undefined;
  }
});

test("a closed event from Vox while the session starts ends it with that reason and never sends ready", async () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const paths: { name: string; options: HarnessOptions }[] = [
    {
      name: "hook path",
      options: {
        onSession: async (_request, call) => {
          await call.sendClientEvent("probe", "{}");
          await sleep(150);
        },
        onVoxMessage: (message: WireMessage, vox: ScriptedStream) => {
          if (memberOf(message) !== "client_event") return;
          vox.send({ closed: { reason: "expired" } });
          setTimeout(() => vox.end(), 300);
        },
      },
    },
    {
      name: "default path",
      options: {
        answerSessionUpdate: (_message: WireMessage, vox: ScriptedStream) => {
          vox.send({ closed: { reason: "expired" } });
          setTimeout(() => vox.end(), 300);
        },
      },
    },
  ];
  for (const { name, options } of paths) {
    const closed: string[] = [];
    harness = await startRelay({
      ...options,
      onSessionClosed: (context) => void closed.push(context.reason),
    });
    const browser = await connect(harness);
    const outcome = await browser.closed;
    expectEqual(
      name,
      "Vox sent closed (expired) while the session started, EOF 300 ms later",
      [browser.frames.map((frame) => frame.type), outcome, closed],
      [[], { code: 1000, reason: "expired" }, ["expired"]],
    );
    await harness.stop();
    harness = undefined;
  }
});
