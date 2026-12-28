import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Client, type RtcCall } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { fail, FakeVox } from "./fake-vox.js";
import { collect, memberOf, ScriptedStream, until, type WireMessage } from "./scripted-stream.js";

let fake: FakeVox;
let client: Client;
let stream: ScriptedStream;

function serveAttach(onMessage?: (message: WireMessage, scripted: ScriptedStream) => void): void {
  stream = new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach") {
      scripted.send({ attached: { session_id: "rtc_1", provider: "vox" } });
    }
    onMessage?.(message, scripted);
  });
}

async function attached(): Promise<RtcCall> {
  return client.attachRtc("rtc_1");
}

beforeEach(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.resolve("tok") });
});

afterEach(async () => {
  client.close();
  await fake.stop();
});

test("createRtcSession maps the bootstrap and sends browser_events only when asked", async () => {
  const requests: unknown[] = [];
  fake.unary("RtcService.CreateSession", (request: { browser_events?: boolean }) => {
    requests.push(request.browser_events);
    return {
      session_id: "rtc_1",
      expires_at: "2026-12-28T12:00:00Z",
      attach_ttl_seconds: 120,
      ice_servers: [
        { urls: ["stun:turn.example.test:3478"] },
        { urls: ["turn:turn.example.test:3478"], username: "1:sub", credential: "pw" },
      ],
    };
  });
  const bootstrap = await client.createRtcSession({ browserEvents: true });
  await client.createRtcSession();
  expectEqual("bootstrap", { browserEvents: true }, bootstrap, {
    sessionId: "rtc_1",
    expiresAt: "2026-12-28T12:00:00Z",
    attachTtlSeconds: 120,
    iceServers: [
      { urls: ["stun:turn.example.test:3478"] },
      { urls: ["turn:turn.example.test:3478"], username: "1:sub", credential: "pw" },
    ],
  });
  expectEqual("browser_events", "true, then omitted", requests, [true, undefined]);
  expectEqual(
    "authorization",
    "createRtcSession",
    fake.calls.map((call) => call.authorization),
    ["Bearer tok", "Bearer tok"],
  );
});

test("attachRtc sends attach first, waits for attached and sends the bearer token", async () => {
  serveAttach();
  const call = await attached();
  expectEqual(
    "first message",
    "attachRtc(rtc_1)",
    [stream.received[0], call.sessionId],
    [{ attach: { session_id: "rtc_1" }, msg: "attach" }, "rtc_1"],
  );
  expectEqual(
    "authorization",
    "Control",
    fake.calls.map((entry) => entry.authorization),
    ["Bearer tok"],
  );
});

test("attachRtc fails with rpc when Vox refuses a caller that did not create the session", async () => {
  stream = new ScriptedStream(fake, "RtcService.Control", (_message, scripted) => {
    scripted.fail(7, "only the creator may attach");
  });
  await expectVoxError("not the creator", "rtc_1", () => attached(), {
    kind: "rpc",
    code: 7,
    message: "only the creator may attach",
  });
});

test("attachRtc times out with Timeout(rtc attach)", async () => {
  stream = new ScriptedStream(fake, "RtcService.Control");
  await expectVoxError(
    "silent Vox",
    "timeout 50ms",
    () => client.attachRtc("rtc_1", { timeoutMs: 50 }),
    {
      kind: "timeout",
      what: "rtc attach",
    },
  );
});

test("attachRtc fails with protocol for another session or a non-attached reply", async () => {
  stream = new ScriptedStream(fake, "RtcService.Control", (_message, scripted) => {
    scripted.send({ attached: { session_id: "rtc_other", provider: "vox" } });
  });
  await expectVoxError("other session", "rtc_1", () => attached(), { kind: "protocol" });
});

test("every RTC server message decodes to its typed event", async () => {
  serveAttach();
  const call = await attached();
  const cases: [WireMessage, unknown][] = [
    [
      { answer: { session_id: "rtc_1", answer: { type: "answer", sdp: "v=0" }, generation: "2" } },
      { type: "answer", description: { type: "answer", sdp: "v=0" }, generation: 2 },
    ],
    [
      { answer: { session_id: "rtc_1", answer: { type: "answer", sdp: "v=0" } } },
      { type: "answer", description: { type: "answer", sdp: "v=0" } },
    ],
    [
      {
        candidate: {
          candidate: "candidate:1",
          sdp_mid: "0",
          sdp_m_line_index: 0,
          username_fragment: "uf",
          generation: "2",
        },
      },
      {
        type: "candidate",
        candidate: {
          candidate: "candidate:1",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: "uf",
        },
        generation: 2,
      },
    ],
    [
      { candidate: { candidate: "candidate:2" } },
      { type: "candidate", candidate: { candidate: "candidate:2" } },
    ],
    [{ candidates_complete: { generation: "2" } }, { type: "candidates_complete", generation: 2 }],
    [
      { conversation: { speech_started: { timestamp_ms: 5 } } },
      { type: "speech_started", timestampMs: 5 },
    ],
    [
      {
        error: {
          message: "bad sdp",
          code: "command_invalid",
          recoverable: true,
          generation_id: "g1",
          generation: "2",
        },
      },
      {
        type: "signaling_error",
        code: "command_invalid",
        message: "bad sdp",
        recoverable: true,
        generationId: "g1",
        generation: 2,
      },
    ],
    [
      { error: { message: "x", code: "", recoverable: false, generation_id: "" } },
      { type: "signaling_error", code: "", message: "x", recoverable: false },
    ],
    [
      { browser_event: { event: "ui.click", payload_json: '{"id":3}' } },
      { type: "browser_event", name: "ui.click", json: '{"id":3}' },
    ],
    [
      { event: { type: "rtc.connection_state", payload_json: '{"state":"connected"}' } },
      { type: "wire", eventType: "rtc.connection_state", payloadJson: '{"state":"connected"}' },
    ],
    [
      { closed: { session_id: "rtc_1", reason: "peer_failed" } },
      { type: "closed", reason: "peer_failed" },
    ],
  ];
  for (const [message] of cases) stream.send(message);
  const got = await collect(call.events(), cases.length);
  expectEqual(
    "events",
    cases.map(([message]) => Object.keys(message)[0]),
    got,
    cases.map(([, event]) => event),
  );
});

test("RTC commands map to their wire messages, including the shared conversation commands", async () => {
  serveAttach((message, scripted) => {
    if (memberOf(message) === "session_update") {
      scripted.send({ conversation: { session_created: {} } });
    }
  });
  const call = await attached();
  await call.sendOffer("offer-sdp", { restart: true, generation: 3 });
  await call.sendOffer("plain-offer");
  await call.sendCandidate(
    { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "uf" },
    3,
  );
  await call.sendCandidate({ candidate: "candidate:2" });
  await call.sendCandidatesComplete(3);
  await call.sendClientEvent("card", '{"x":1}');
  await call.configure({ voice: "af_heart" });
  await call.appendText("Hi", "g1");
  await until("eight client messages", () => stream.received.length >= 9);
  const sent = stream.received
    .slice(1)
    .map((message) => [memberOf(message), message[memberOf(message)]] as const);
  const strip = (body: unknown): unknown =>
    JSON.parse(JSON.stringify(body), (key: string, value: unknown) =>
      key.startsWith("_") ? undefined : value,
    ) as unknown;
  expectEqual("offer", { restart: true, generation: 3 }, strip(sent[0]), [
    "offer",
    { offer: { type: "offer", sdp: "offer-sdp" }, restart: true, generation: "3" },
  ]);
  expectEqual("plain offer", "no options", strip(sent[1]), [
    "offer",
    { offer: { type: "offer", sdp: "plain-offer" }, restart: false },
  ]);
  expectEqual("candidate", "generation 3", strip(sent[2]), [
    "candidate",
    {
      candidate: "candidate:1",
      sdp_mid: "0",
      sdp_m_line_index: 0,
      username_fragment: "uf",
      generation: "3",
    },
  ]);
  expectEqual("bare candidate", "no generation", strip(sent[3]), [
    "candidate",
    { candidate: "candidate:2" },
  ]);
  expectEqual("complete", "generation 3", strip(sent[4]), [
    "candidates_complete",
    { generation: "3" },
  ]);
  expectEqual("client event", "card", strip(sent[5]), [
    "client_event",
    { event: "card", payload_json: '{"x":1}' },
  ]);
  expectEqual(
    "configure",
    "voice",
    [sent[6]?.[0], (sent[6]?.[1] as { voice: string }).voice],
    ["session_update", "af_heart"],
  );
  expectEqual(
    "delta",
    "Hi",
    [sent[7]?.[0], strip(sent[7]?.[1])],
    ["response_delta", { delta: "Hi", generation_id: "g1" }],
  );
});

test("the shared response helpers work on the RTC call", async () => {
  serveAttach((message, scripted) => {
    if (memberOf(message) !== "response_start") return;
    const start = message["response_start"] as { generation_id: string };
    scripted.send({
      conversation: {
        response_created: { response_id: "r1", generation_id: start.generation_id, output: {} },
      },
    });
  });
  const call = await attached();
  const outcome = await call.startResponseAndWait({ generationId: "g1" }, { timeoutMs: 1000 });
  expectEqual("accepted over RTC", "g1", outcome, {
    kind: "accepted",
    generationId: "g1",
    responseId: "r1",
    output: { params: {} },
  });
  const events = await collect(call.events(), 1);
  expectEqual(
    "events still deliver response_created",
    "g1",
    events.map((event) => event.type),
    ["response_created"],
  );
});

test("close sends the reason, half-closes and drains; later commands fail with closed", async () => {
  serveAttach();
  const call = await attached();
  const closing = call.close("done");
  await until("close seen by Vox", () => stream.halfClosed);
  expectEqual("close message", "close(done)", stream.received.at(-1), {
    close: { reason: "done" },
    msg: "close",
  });
  stream.end();
  await closing;
  await expectVoxError("after close", "commit", () => call.commit(), { kind: "closed" });
  await call.close("again");
});

test("when the control stream drops, events reject with the status and commands fail with closed", async () => {
  serveAttach();
  const call = await attached();
  stream.fail(14, "vox restarting");
  await expectVoxError(
    "dropped stream",
    "UNAVAILABLE",
    async () => {
      for await (const event of call.events()) fail(0, event.type);
    },
    { kind: "rpc", code: 14 },
  );
  await expectVoxError("after drop", "sendOffer", () => call.sendOffer("sdp"), { kind: "closed" });
});

test("closing twice at once sends one close frame", async () => {
  serveAttach();
  const call = await attached();
  const first = call.close("first");
  const second = call.close("second");
  await until("Vox saw the half-close", () => stream.halfClosed);
  await Promise.all([first, second]);
  expectEqual(
    "close frames",
    "two concurrent close() calls",
    stream.received.filter((message) => memberOf(message) === "close").map((m) => m["close"]),
    [{ reason: "first" }],
  );
});

test("a browser event with invalid JSON ends the call with protocol", async () => {
  serveAttach();
  const call = await attached();
  stream.send({ browser_event: { event: "ui.click", payload_json: "{not json" } });
  await expectVoxError(
    "invalid browser_event",
    "payload_json {not json",
    () => collect(call.events(), 1),
    {
      kind: "protocol",
    },
  );
});

test("a Vox event with invalid JSON ends the call with protocol", async () => {
  serveAttach();
  const call = await attached();
  stream.send({ event: { type: "rtc.odd", payload_json: "" } });
  await expectVoxError("invalid event", "empty payload_json", () => collect(call.events(), 1), {
    kind: "protocol",
  });
});

test("sendClientEvent rejects invalid JSON locally with a TypeError", async () => {
  serveAttach();
  const call = await attached();
  await assert.rejects(
    () => call.sendClientEvent("ui.click", "{not json"),
    TypeError,
    "input: json {not json, want TypeError",
  );
  expectEqual(
    "frames sent",
    "invalid client event",
    stream.received.filter((message) => memberOf(message) === "client_event"),
    [],
  );
});

test("configure resolves on session_created and records the options only then", async () => {
  serveAttach((message, scripted) => {
    if (memberOf(message) !== "session_update") return;
    const { voice } = message["session_update"] as { voice: string };
    if (voice === "nope") {
      scripted.send({
        conversation: {
          error: { code: "command_invalid", message: "unknown voice", recoverable: true },
        },
      });
    } else scripted.send({ conversation: { session_created: {} } });
  });
  const call = await attached();
  await expectVoxError(
    "invalid update",
    "voice nope answered by an error",
    () => call.configure({ voice: "nope", includeWordTimestamps: true }),
    { kind: "rejected", code: "command_invalid", recoverable: true },
  );
  expectEqual("after the rejection", "voice nope", call.recognition, {
    includeWordTimestamps: false,
    speechContext: false,
  });
  await call.configure({ speechContext: true });
  expectEqual("after the valid update", "speechContext true", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("a second configure waits for the first one's answer, and a response error does not answer it", async () => {
  const updates: unknown[] = [];
  serveAttach((message) => {
    if (memberOf(message) === "session_update") updates.push(message["session_update"]);
  });
  const call = await attached();
  const first = call.configure({ includeWordTimestamps: true });
  const second = call.configure({ speechContext: true });
  await until("first update at Vox", () => updates.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("updates in flight", "two configures back to back", updates.length, 1);
  stream.send({
    conversation: { error: { code: "response_failed", message: "tts", generation_id: "g1" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("after a response error", "error with generation_id", updates.length, 1);
  stream.send({ conversation: { session_created: {} } });
  await first;
  await until("second update at Vox", () => updates.length === 2);
  stream.send({ conversation: { session_created: {} } });
  await second;
  expectEqual("recognition", "second configure applied last", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("a configure that timed out keeps its slot until Vox answers it, so a late answer never completes the next one", async () => {
  for (const lateAnswer of [
    { conversation: { session_created: {} } },
    {
      conversation: {
        error: { code: "command_invalid", message: "unknown voice", recoverable: true },
      },
    },
  ]) {
    const updates: unknown[] = [];
    serveAttach((message) => {
      if (memberOf(message) === "session_update") updates.push(message["session_update"]);
    });
    const call = await attached();
    await expectVoxError(
      "first update",
      "no answer within 50 ms",
      () => call.configure({ includeWordTimestamps: true }, { timeoutMs: 50 }),
      { kind: "timeout", what: "session update" },
    );
    let secondSettled = false;
    const second = call.configure({ speechContext: true }).then(
      () => void (secondSettled = true),
      () => void (secondSettled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectEqual("second update sent early", "first still unanswered", updates.length, 1);
    stream.send(lateAnswer);
    await until("second update sent after the late answer", () => updates.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectEqual(
      "second settled by the late answer",
      "late answer for the first",
      secondSettled,
      false,
    );
    stream.send({ conversation: { session_created: {} } });
    await second;
    expectEqual("recognition", "second update applied last", call.recognition, {
      includeWordTimestamps: false,
      speechContext: true,
    });
    client.close();
    client = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.resolve("tok") });
  }
});
