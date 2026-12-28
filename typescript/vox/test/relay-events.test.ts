import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { expectEqual } from "./expect.js";
import { connect, connectReady, startRelay, type RelayHarness } from "./relay-harness.js";
import { until } from "./scripted-stream.js";

const SESSION = "rtc_1";
let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

test("Vox events reach the browser under the names and shapes the client reads", async () => {
  harness = await startRelay();
  const browser = await connectReady(harness);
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
    {
      type: "input_audio_buffer.speech_started",
      payload: { timestamp_ms: 5, session_id: SESSION },
    },
    {
      type: "response.audio.suspend",
      payload: { response_id: "r1", generation_id: "g1", candidate_id: 9, session_id: SESSION },
    },
    {
      type: "turn.state_changed",
      payload: { state: "speaking", previous_state: "thinking", session_id: SESSION },
    },
    {
      type: "error",
      payload: {
        code: "response_failed",
        message: "tts down",
        recoverable: true,
        generation_id: "g1",
        session_id: SESSION,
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
        session_id: SESSION,
      },
    },
    { type: "rtc.ice_candidate", payload: { candidate: null, generation: 1, session_id: SESSION } },
    { type: "rtc.connection_state", payload: { state: "connected", session_id: SESSION } },
    { type: "rtc.odd", payload: { payload: [1], session_id: SESSION } },
    {
      type: "rtc.signaling_error",
      payload: {
        message: "renegotiate",
        code: "",
        recoverable: false,
        generation: 1,
        session_id: SESSION,
      },
    },
    {
      type: "browser.event",
      payload: { event: "ui.click", payload: { id: 3 }, session_id: SESSION },
    },
  ]);
});

test("the relay keeps forwarding past 4,096 events without anyone else reading the call", async () => {
  harness = await startRelay();
  const browser = await connectReady(harness);
  const total = 4200;
  for (let count = 0; count < total; count += 1) {
    harness.vox.send({ conversation: { speech_started: { timestamp_ms: count } } });
  }
  await until("every event forwarded", () => browser.frames.length >= total + 2);
  expectEqual("frames", `${total} events`, browser.frames.length, total + 2);
});

test("session.created keeps its nested session object and scoped payloads carry session_id", async () => {
  harness = await startRelay();
  const browser = await connectReady(harness);
  harness.vox.send({
    conversation: {
      session_created: {
        stt_model: "parakeet",
        tts_model: "kokoro",
        voice: "af_heart",
        language: "en",
        sample_rate: 16000,
        vad_backend: "silero",
        turn_profile: "headset",
        turn_detector: "smart",
        turn_previews: true,
        policy: { allow_interrupt_while_speaking: true, partial_interrupts: false },
      },
    },
  });
  harness.vox.send({ conversation: { response_done: { response_id: "r1", generation_id: "g1" } } });
  const created = await browser.next("session.created");
  const done = await browser.next("response.done");
  expectEqual("session.created frame", "nested session", created, {
    type: "session.created",
    payload: {
      session_id: SESSION,
      session: {
        stt_model: "parakeet",
        tts_model: "kokoro",
        voice: "af_heart",
        language: "en",
        sample_rate: 16000,
        output_sample_rate: 16000,
        output_audio_format: "pcm16",
        vad_backend: "silero",
        turn_profile: "headset",
        turn_detector: "smart",
        turn_previews: true,
        turn_policy: { allow_interrupt_while_speaking: true, partial_interrupts: false },
        include_word_timestamps: false,
        speech_context: false,
      },
    },
  });
  expectEqual("response.done frame", "scoped payload", done, {
    type: "response.done",
    payload: { session_id: SESSION, response_id: "r1", generation_id: "g1" },
  });
});

test("wire response.audio.delta never reaches the browser, other wire events do", async () => {
  harness = await startRelay();
  const browser = await connectReady(harness);
  harness.vox.send({ event: { type: "response.audio.delta", payload_json: "{}" } });
  harness.vox.send({ event: { type: "rtc.odd", payload_json: "{}" } });
  const frame = await browser.next("rtc.odd");
  expectEqual("first frame", "audio delta then odd", frame.type, "rtc.odd");
});

test("session.created reports the turn policy and the recognition options the hook configured", async () => {
  harness = await startRelay({
    answerSessionUpdate: (_message, scripted) =>
      scripted.send({
        conversation: {
          session_created: {
            stt_model: "parakeet",
            tts_model: "kokoro",
            voice: "af_heart",
            language: "en",
            sample_rate: 16000,
            vad_backend: "silero",
            turn_profile: "headset",
            turn_detector: "smart",
            turn_previews: false,
            policy: { allow_interrupt_while_speaking: true, partial_interrupts: false },
          },
        },
      }),
    onSession: (_request, call) =>
      call.configure({ includeWordTimestamps: true, speechContext: true }),
  });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const created = await browser.next("session.created");
  expectEqual("session.created", "policy and flags", created.payload["session"], {
    stt_model: "parakeet",
    tts_model: "kokoro",
    voice: "af_heart",
    language: "en",
    sample_rate: 16000,
    output_sample_rate: 16000,
    output_audio_format: "pcm16",
    vad_backend: "silero",
    turn_profile: "headset",
    turn_detector: "smart",
    turn_previews: false,
    turn_policy: { allow_interrupt_while_speaking: true, partial_interrupts: false },
    include_word_timestamps: true,
    speech_context: true,
  });
});

test("a transcript without words has no words field, with words it has them", async () => {
  harness = await startRelay();
  const browser = await connectReady(harness);
  const done = (words: object[]) => ({
    conversation: {
      transcript_done: { transcript: "hi", language: "en", start_ms: 1, end_ms: 2, words },
    },
  });
  harness.vox.send(done([]));
  harness.vox.send(done([{ word: "hi", start_ms: 1, end_ms: 2 }]));
  const without = await browser.next("without words");
  const withWords = await browser.next("with words");
  expectEqual(
    "words field",
    "empty then one word",
    ["words" in without.payload, withWords.payload["words"]],
    [false, [{ word: "hi", start_ms: 1, end_ms: 2 }]],
  );
});

test("each session.created carries the flags of the configuration Vox applied; a refused update changes nothing", async () => {
  harness = await startRelay({
    answerSessionUpdate: (message, scripted) => {
      const { voice } = message["session_update"] as { voice: string };
      if (voice === "nope") {
        scripted.send({
          conversation: {
            error: { code: "command_invalid", message: "unknown voice", recoverable: true },
          },
        });
      } else scripted.send({ conversation: { session_created: { voice } } });
    },
    onSession: async (_request, call) => {
      await call.configure({ voice: "a", includeWordTimestamps: true });
      await assert.rejects(() => call.configure({ voice: "nope", speechContext: true }));
      await call.configure({ voice: "b", speechContext: true });
    },
  });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const first = await browser.next("first session.created");
  const refusal = await browser.next("refused update");
  const second = await browser.next("second session.created");
  const flags = (frame: { payload: Record<string, unknown> }): unknown => {
    const {
      voice,
      include_word_timestamps: words,
      speech_context: context,
    } = frame.payload["session"] as Record<string, unknown>;
    return [voice, words, context];
  };
  expectEqual(
    "frames",
    "applied, refused, applied",
    [flags(first), refusal.type, flags(second)],
    [["a", true, false], "error", ["b", false, true]],
  );
});

test("two applied configurations during one hook stamp each session.created with its own", async () => {
  harness = await startRelay({
    onSession: async (_request, call) => {
      await call.configure({ includeWordTimestamps: true });
      await call.configure({ speechContext: true });
    },
  });
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const frames = [await browser.next("first"), await browser.next("second")];
  expectEqual(
    "flags per session.created",
    "words-only then context-only",
    frames.map((frame) => {
      const session = frame.payload["session"] as Record<string, unknown>;
      return [frame.type, session["include_word_timestamps"], session["speech_context"]];
    }),
    [
      ["session.created", true, false],
      ["session.created", false, true],
    ],
  );
});
