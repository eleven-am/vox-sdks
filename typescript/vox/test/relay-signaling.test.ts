import { afterEach, test } from "node:test";
import { VoxRtcBrowserClient } from "../../vox-rtc-client/src/client.js";
import { MockPeerConnection, NodeWebSocketAdapter } from "./browser-doubles.js";
import { expectEqual } from "./expect.js";
import { answerOffers, connect, startRelay, type RelayHarness } from "./relay-harness.js";
import { memberOf, until, type WireMessage } from "./scripted-stream.js";

let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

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
    payload: {
      answer: { type: "answer", sdp: "answer-sdp" },
      generation: 4,
      session_id: "rtc_1",
    },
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
  const candidatesAtVox = (): WireMessage[] =>
    harness?.vox.received.filter((message) =>
      ["candidate", "candidates_complete"].includes(memberOf(message)),
    ) ?? [];
  await until("both candidates reach Vox", () => candidatesAtVox().length === 2);
  const sent = candidatesAtVox();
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
