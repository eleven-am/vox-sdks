import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { WebSocket } from "ws";
import { VoxRtcBrowserClient } from "../../vox-rtc-client/src/client.js";
import type { RelayClosedContext, RelaySessionContext } from "../src/index.js";
import { expectEqual } from "./expect.js";
import { fail } from "./fake-vox.js";
import { MockPeerConnection, NodeWebSocketAdapter } from "./browser-doubles.js";
import { connect, startRelay, type RelayHarness } from "./relay-harness.js";
import { memberOf, until, type WireMessage } from "./scripted-stream.js";

let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

function answerOffers(message: WireMessage, scripted: { send(message: object): void }): void {
  if (memberOf(message) !== "offer") return;
  const { generation } = message["offer"] as { generation?: string };
  scripted.send({
    answer: {
      session_id: "rtc_1",
      answer: { type: "answer", sdp: "answer-sdp" },
      ...(generation ? { generation } : {}),
    },
  });
}

test("gateway.ready carries the bootstrap in the browser client's shape", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  const ready = await browser.next("gateway.ready");
  expectEqual("gateway.ready", "connect", ready, {
    type: "gateway.ready",
    payload: {
      session: {
        sessionId: "rtc_1",
        expiresAt: "2026-12-28T12:00:00Z",
        attachTtlSeconds: 120,
        iceServers: [
          { urls: ["stun:turn.example.test:3478"] },
          { urls: ["turn:turn.example.test:3478"], username: "1:sub", credential: "pw" },
        ],
      },
    },
  });
  expectEqual("attach sent", "connect", harness.vox.received[0], {
    attach: { session_id: "rtc_1" },
    msg: "attach",
  });
});

test("rtc.offer reaches Vox with its generation and the answer comes back correlated by id", async () => {
  harness = await startRelay({ onVoxMessage: answerOffers });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.send(
    "rtc.offer",
    { offer: { type: "offer", sdp: "offer-sdp" }, restart: true, generation: 4 },
    "offer-1",
  );
  const answer = await browser.next("rtc.answer");
  expectEqual("answer frame", "offer-1", answer, {
    id: "offer-1",
    type: "rtc.answer",
    payload: { answer: { type: "answer", sdp: "answer-sdp" }, generation: 4 },
  });
  const offer = harness.vox.received.find((message) => memberOf(message) === "offer")?.[
    "offer"
  ] as Record<string, unknown>;
  expectEqual(
    "offer at Vox",
    "offer-1",
    [offer["offer"], offer["restart"], offer["generation"]],
    [{ type: "offer", sdp: "offer-sdp" }, true, "4"],
  );
});

test("a second offer while one is pending is refused with gateway.error carrying its id", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "a" } }, "offer-1");
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "b" } }, "offer-2");
  const error = await browser.next("gateway.error");
  expectEqual("duplicate offer", "offer-2", error, {
    id: "offer-2",
    type: "gateway.error",
    payload: { message: "An RTC offer is already pending" },
  });
});

test("candidates are relayed with their generation; null becomes end-of-candidates; a generated negotiation requires the generation", async () => {
  harness = await startRelay({ onVoxMessage: answerOffers });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "o" }, generation: 1 }, "offer-1");
  await browser.next("rtc.answer");
  browser.send(
    "rtc.ice_candidate",
    {
      candidate: {
        candidate: "candidate:1",
        sdpMid: "0",
        sdpMLineIndex: 0,
        usernameFragment: null,
      },
      generation: 1,
    },
    "c-1",
  );
  browser.send("rtc.ice_candidate", { candidate: null, generation: 1 }, "c-2");
  browser.send("rtc.ice_candidate", { candidate: { candidate: "candidate:2" } }, "c-3");
  const refusal = await browser.next("generation required");
  expectEqual("missing generation", "c-3", refusal, {
    id: "c-3",
    type: "gateway.error",
    payload: {
      message: "rtc.ice_candidate requires generation for a generated RTC negotiation",
      code: "command_invalid",
    },
  });
  const sent = harness.vox.received.filter((message) =>
    ["candidate", "candidates_complete"].includes(memberOf(message)),
  );
  const strip = (body: unknown): unknown =>
    JSON.parse(JSON.stringify(body), (key: string, value: unknown) =>
      key.startsWith("_") ? undefined : value,
    ) as unknown;
  expectEqual(
    "at Vox",
    "two candidates",
    sent.map((message) => [memberOf(message), strip(message[memberOf(message)])]),
    [
      [
        "candidate",
        { candidate: "candidate:1", sdp_mid: "0", sdp_m_line_index: 0, generation: "1" },
      ],
      ["candidates_complete", { generation: "1" }],
    ],
  );
});

test("malformed browser messages get gateway.error, with the id once the envelope parsed", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.sendRaw("not json");
  browser.send("rtc.unknown", {}, "x-1");
  browser.send("rtc.offer", { offer: { type: "offer", sdp: "  " } }, "x-2");
  browser.send("rtc.ice_candidate", { candidate: null, generation: 0 }, "x-3");
  const frames = [
    await browser.next("json"),
    await browser.next("type"),
    await browser.next("sdp"),
    await browser.next("generation"),
  ];
  expectEqual("errors", "four malformed messages", frames, [
    { type: "gateway.error", payload: { message: "RTC gateway message must be valid JSON" } },
    {
      id: "x-1",
      type: "gateway.error",
      payload: { message: "Unsupported RTC gateway message type: rtc.unknown" },
    },
    {
      id: "x-2",
      type: "gateway.error",
      payload: { message: "rtc.offer requires a non-empty SDP offer" },
    },
    {
      id: "x-3",
      type: "gateway.error",
      payload: {
        message: "rtc.ice_candidate generation must be a positive safe integer",
        code: "command_invalid",
      },
    },
  ]);
});

test("Vox events reach the browser under the names and shapes the client reads", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const { vox } = harness;
  vox.send({ conversation: { speech_started: { timestamp_ms: 5 } } });
  vox.send({
    conversation: { audio_suspend: { response_id: "r1", candidate_id: "9", generation_id: "g1" } },
  });
  vox.send({ conversation: { state_changed: { state: "speaking", previous_state: "thinking" } } });
  vox.send({
    conversation: {
      audio_delta: {
        audio: Buffer.from([1, 0]),
        sample_rate: 24000,
        response_id: "r1",
        sequence: 1,
      },
    },
  });
  vox.send({
    conversation: {
      error: {
        code: "response_failed",
        message: "tts down",
        recoverable: true,
        generation_id: "g1",
      },
    },
  });
  vox.send({
    candidate: { candidate: "candidate:s", sdp_mid: "0", sdp_m_line_index: 0, generation: "1" },
  });
  vox.send({ candidates_complete: { generation: "1" } });
  vox.send({ event: { type: "rtc.connection_state", payload_json: '{"state":"connected"}' } });
  vox.send({ event: { type: "rtc.odd", payload_json: "[1]" } });
  vox.send({
    error: {
      message: "renegotiate",
      code: "",
      recoverable: false,
      generation_id: "",
      generation: "1",
    },
  });
  vox.send({ browser_event: { event: "ui.click", payload_json: '{"id":3}' } });
  const got = [];
  for (let count = 0; count < 10; count += 1) got.push(await browser.next(`frame ${count}`));
  expectEqual("frames", "audio_delta is not forwarded", got, [
    { type: "input_audio_buffer.speech_started", payload: { timestamp_ms: 5 } },
    {
      type: "response.audio.suspend",
      payload: { response_id: "r1", generation_id: "g1", candidate_id: 9 },
    },
    { type: "turn.state_changed", payload: { state: "speaking", previous_state: "thinking" } },
    {
      type: "error",
      payload: {
        code: "response_failed",
        message: "tts down",
        recoverable: true,
        generation_id: "g1",
      },
    },
    {
      type: "rtc.ice_candidate",
      payload: {
        candidate: {
          candidate: "candidate:s",
          sdpMid: "0",
          sdpMLineIndex: 0,
          usernameFragment: null,
        },
        generation: 1,
      },
    },
    { type: "rtc.ice_candidate", payload: { candidate: null, generation: 1 } },
    { type: "rtc.connection_state", payload: { state: "connected" } },
    { type: "rtc.odd", payload: { payload: [1] } },
    {
      type: "rtc.signaling_error",
      payload: { message: "renegotiate", code: "", recoverable: false, generation: 1 },
    },
    { type: "browser.event", payload: { event: "ui.click", payload: { id: 3 } } },
  ]);
});

test("rtc.close from the browser closes the Vox call and the socket", async () => {
  const closed: RelayClosedContext[] = [];
  harness = await startRelay({ onSessionClosed: (context) => void closed.push(context) });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.send("rtc.close", { reason: "user_hangup" }, "close-1");
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  const outcome = await browser.closed;
  expectEqual("close message", "user_hangup", harness.vox.received.at(-1), {
    close: { reason: "user_hangup" },
    msg: "close",
  });
  expectEqual("socket close", "user_hangup", outcome, { code: 1000, reason: "user_hangup" });
  expectEqual(
    "closed hook",
    "user_hangup",
    closed.map((context) => (context as unknown as { reason: string }).reason),
    ["user_hangup"],
  );
});

test("a Vox closed event is forwarded as rtc.session.closed and ends the socket", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  harness.vox.send({ closed: { session_id: "rtc_1", reason: "peer_failed" } });
  const frame = await browser.next("rtc.session.closed");
  expectEqual("closed frame", "peer_failed", frame, {
    type: "rtc.session.closed",
    payload: { session_id: "rtc_1", reason: "peer_failed" },
  });
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  expectEqual("socket close", "peer_failed", await browser.closed, {
    code: 1000,
    reason: "peer_failed",
  });
});

test("a browser disconnect closes the Vox call and runs the closed hook", async () => {
  const closed: string[] = [];
  harness = await startRelay({ onSessionClosed: (context) => void closed.push(context.reason) });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  browser.close();
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await until("closed hook", () => closed.length === 1);
  expectEqual("hook reason", "browser closed", closed, ["browser_disconnected"]);
  expectEqual("close at Vox", "browser closed", harness.vox.received.at(-1), {
    close: { reason: "browser_disconnected" },
    msg: "close",
  });
});

test("onSessionCreated runs before gateway.ready with the request and a call the app can drive", async () => {
  const order: string[] = [];
  let seen: RelaySessionContext | undefined;
  harness = await startRelay({
    onSessionCreated: async (context) => {
      seen = context;
      order.push("hook");
      await context.call.configure({ voice: "af_heart" });
      order.push("configured");
    },
  });
  const browser = await connect(harness);
  const ready = await browser.next("gateway.ready");
  order.push(ready.type);
  expectEqual("order", "hook before ready", order, ["hook", "configured", "gateway.ready"]);
  assert.equal(
    seen?.request.url,
    "/api/vox/rtc",
    `input: browser connected to the relay path, got url=${String(seen?.request.url)} want /api/vox/rtc`,
  );
  await until(
    "configure at Vox",
    () => harness?.vox.received.some((message) => memberOf(message) === "session_update") === true,
  );
});

test("the app and the relay both see Vox events", async () => {
  const transcripts: string[] = [];
  harness = await startRelay({
    onSessionCreated: (context) => {
      void (async () => {
        for await (const event of context.call.events()) {
          if (event.type === "transcript_done") transcripts.push(event.transcript);
        }
      })();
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

test("a throwing onSessionCreated sends gateway.error, closes the socket with 1011 and runs the closed hook", async () => {
  const closed: string[] = [];
  harness = await startRelay({
    onSessionCreated: () => {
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
    [1011, ["session_created_hook_failed"]],
  );
});

test("a failure to create the session closes the socket with 1011 and reports the error", async () => {
  harness = await startRelay({
    createSession: () => {
      throw fail(14, "vox down");
    },
  });
  const browser = await connect(harness);
  const outcome = await browser.closed;
  expectEqual(
    "socket close",
    "CreateSession failed",
    [outcome.code, outcome.reason, harness.errors.length],
    [1011, "RTC relay setup failed", 1],
  );
});

test("relay.close closes active sessions and refuses new browsers", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const closing = harness.relay.close("deploy");
  await until("close reaches Vox", () => harness?.vox.halfClosed === true);
  harness.vox.end();
  await closing;
  expectEqual("socket close", "deploy", await browser.closed, { code: 1001, reason: "deploy" });
  const refused = await new Promise<number>((resolve) => {
    const rejected = new WebSocket(harness?.url() ?? "");
    rejected.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    rejected.on("error", () => undefined);
  });
  expectEqual("new browser", "after close", refused, 503);
});

test("the unchanged browser client negotiates through the relay with generation-aware signalling", async () => {
  harness = await startRelay({ onVoxMessage: answerOffers });
  const url = harness.url("");
  const port = new URL(url).port;
  const client = new VoxRtcBrowserClient({
    signalingEndpoint: "/api/vox/rtc",
    audioConstraints: false,
    peerConnectionFactory: () => new MockPeerConnection() as unknown as RTCPeerConnection,
    webSocketFactory: (path) => new NodeWebSocketAdapter(`ws://127.0.0.1:${port}${path}`),
  });
  try {
    await client.connect({ audioConstraints: false });
    expectEqual("client state", "connect()", client.state.status, "connected");
    const sent = harness.vox.received.filter((message) =>
      ["offer", "candidate", "candidates_complete"].includes(memberOf(message)),
    );
    const generations = sent.map(
      (message) => (message[memberOf(message)] as { generation?: string }).generation,
    );
    expectEqual("generations at Vox", "offer, candidate, complete", generations, ["1", "1", "1"]);
  } finally {
    await client.disconnect();
  }
});
