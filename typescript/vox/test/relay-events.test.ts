import { afterEach, test } from "node:test";
import { expectEqual } from "./expect.js";
import { connect, startRelay, type RelayHarness } from "./relay-harness.js";
import { until } from "./scripted-stream.js";

const SESSION = "rtc_1";
let harness: RelayHarness | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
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
  const browser = await connect(harness);
  await browser.next("gateway.ready");
  const total = 4200;
  for (let count = 0; count < total; count += 1) {
    harness.vox.send({ conversation: { speech_started: { timestamp_ms: count } } });
  }
  await until("every event forwarded", () => browser.frames.length >= total + 1);
  expectEqual("frames", `${total} events`, browser.frames.length, total + 1);
});

test("session.created keeps its nested session object and scoped payloads carry session_id", async () => {
  harness = await startRelay();
  const browser = await connect(harness);
  await browser.next("gateway.ready");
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
      },
    },
  });
  expectEqual("response.done frame", "scoped payload", done, {
    type: "response.done",
    payload: { session_id: SESSION, response_id: "r1", generation_id: "g1" },
  });
});
