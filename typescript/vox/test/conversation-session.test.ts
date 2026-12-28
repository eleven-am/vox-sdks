import { afterEach, beforeEach, test } from "node:test";
import { expectEqual, expectVoxError } from "./expect.js";
import { ConversationRig } from "./conversation-rig.js";
import { collect, ScriptedStream, until } from "./scripted-stream.js";

const rig = new ConversationRig();

beforeEach(async () => {
  await rig.start();
});

afterEach(async () => {
  await rig.stop();
});

test("converse sends session_update first, waits for session_created and delivers it first", async () => {
  rig.serve();
  const conversation = await rig.client.converse({
    sttModel: "parakeet",
    ttsModel: "kokoro",
    voice: "af_heart",
    language: "en",
    sampleRate: 16000,
    turnProfile: "headset",
    includeWordTimestamps: true,
    speechContext: true,
    turnPreviews: true,
  });
  expectEqual("first message", "converse(config)", rig.stream.received[0], {
    session_update: {
      stt_model: "parakeet",
      tts_model: "kokoro",
      voice: "af_heart",
      language: "en",
      sample_rate: 16000,
      policy: null,
      vad_backend: "",
      turn_detector: "",
      turn_profile: "headset",
      include_word_timestamps: true,
      speech_context: true,
      turn_previews: true,
    },
    msg: "session_update",
  });
  const [first] = await collect(conversation.events(), 1);
  expectEqual("first event", "session_created", first, {
    type: "session_created",
    turnProfile: "headset",
    turnPreviews: false,
    sttModel: "",
    ttsModel: "",
    voice: "",
    language: "",
    sampleRate: 16000,
    vadBackend: "",
    turnDetector: "",
  });
});

test("converse times out with Timeout(session created) when Vox never answers", async () => {
  rig.stream = new ScriptedStream(rig.fake, "ConversationService.Converse");
  await expectVoxError(
    "silent Vox",
    "timeout 50ms",
    () => rig.client.converse({}, { timeoutMs: 50 }),
    {
      kind: "timeout",
      what: "session created",
    },
  );
});

test("converse fails with rejected, carrying Vox's code, message and recoverable flag", async () => {
  rig.stream = new ScriptedStream(
    rig.fake,
    "ConversationService.Converse",
    (_message, scripted) => {
      scripted.send({
        error: { code: "session_failed", message: "no models", recoverable: false },
      });
    },
  );
  await expectVoxError("error before created", "session_update", () => rig.client.converse({}), {
    kind: "rejected",
    code: "session_failed",
    message: "no models",
    recoverable: false,
  });
});

test("converse fails with closed when the stream ends before session_created", async () => {
  rig.stream = new ScriptedStream(
    rig.fake,
    "ConversationService.Converse",
    (_message, scripted) => {
      scripted.end();
    },
  );
  await expectVoxError("end before created", "session_update", () => rig.client.converse({}), {
    kind: "closed",
  });
});

test("when the stream ends, events end and later commands fail with closed", async () => {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.send({ speech_started: { timestamp_ms: 1 } });
  rig.stream.end();
  const got: string[] = [];
  for await (const event of conversation.events()) got.push(event.type);
  expectEqual("events before end", "rig.stream.end()", got, ["session_created", "speech_started"]);
  await expectVoxError("append after end", "appendText", () => conversation.appendText("late"), {
    kind: "closed",
  });
  await expectVoxError(
    "audio after end",
    "sendAudio",
    () => conversation.sendAudio(new Uint8Array(2)),
    { kind: "closed" },
  );
});

test("a failed stream delivers buffered events and then rejects with the rpc status", async () => {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.send({ speech_stopped: { timestamp_ms: 5 } });
  await until("event buffered", () => true);
  rig.stream.fail(14, "vox restarting");
  const got: string[] = [];
  await expectVoxError(
    "stream failure",
    "UNAVAILABLE",
    async () => {
      for await (const event of conversation.events()) got.push(event.type);
    },
    { kind: "rpc", code: 14, message: "vox restarting" },
  );
  expectEqual("events before failure", "UNAVAILABLE", got, ["session_created", "speech_stopped"]);
  await expectVoxError("command after failure", "commit", () => conversation.commit(), {
    kind: "closed",
  });
});

test("close half-closes, drains until Vox ends the stream, then commands fail with closed", async () => {
  rig.serve();
  const conversation = await rig.open();
  const closing = conversation.close();
  await until("half close seen by Vox", () => rig.stream.halfClosed);
  rig.stream.end();
  await closing;
  await expectVoxError("command after close", "cancel", () => conversation.cancel(), {
    kind: "closed",
  });
});

test("observe receives events alongside events()", async () => {
  rig.serve();
  const conversation = await rig.open();
  const observed: string[] = [];
  conversation.observe({ event: (event) => observed.push(event.type), end: () => undefined });
  rig.stream.send({ speech_started: { timestamp_ms: 1 } });
  const got = await collect(conversation.events(), 2);
  expectEqual(
    "observed",
    "speech_started",
    [observed, got.map((event) => event.type)],
    [["speech_started"], ["session_created", "speech_started"]],
  );
});
