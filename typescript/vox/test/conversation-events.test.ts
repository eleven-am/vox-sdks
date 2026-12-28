import { afterEach, beforeEach, test } from "node:test";
import type { ConversationEvent } from "../src/index.js";
import { jsonToStruct, type JsonObject, type WireStruct, type WireValue } from "../src/json.js";
import { expectEqual } from "./expect.js";
import { ConversationRig } from "./conversation-rig.js";
import { collect, type WireMessage } from "./scripted-stream.js";

const rig = new ConversationRig();

beforeEach(async () => {
  await rig.start();
});

afterEach(async () => {
  await rig.stop();
});

test("every server message variant decodes to its typed event", async () => {
  rig.serve();
  const conversation = await rig.open();
  const cases: [WireMessage, ConversationEvent][] = [
    [{ speech_started: { timestamp_ms: 10 } }, { type: "speech_started", timestampMs: 10 }],
    [{ speech_stopped: { timestamp_ms: 20 } }, { type: "speech_stopped", timestampMs: 20 }],
    [
      { transcript_delta: { delta: "he", start_ms: 1, end_ms: 2 } },
      { type: "transcript_delta", delta: "he", startMs: 1, endMs: 2 },
    ],
    [
      {
        transcript_done: {
          transcript: "hello",
          language: "en",
          start_ms: 1,
          end_ms: 9,
          eou_probability: 0.75,
          words: [{ word: "hello", start_ms: 1, end_ms: 9 }],
          preview_id: "7",
          speech_context: jsonToStruct({
            schema_version: 2,
            status: "failed",
            unavailable: ["sounds", "speaker"],
          }),
          entities: [{ type: "x", text: "y" }],
          topics: ["t"],
        },
      },
      {
        type: "transcript_done",
        transcript: "hello",
        language: "en",
        startMs: 1,
        endMs: 9,
        eouProbability: 0.75,
        words: [{ word: "hello", startMs: 1, endMs: 9 }],
        previewId: 7,
        speechContext: { schemaVersion: 2, status: "failed", unavailable: ["sounds", "speaker"] },
      },
    ],
    [
      { transcript_done: { transcript: "bare", language: "", start_ms: 0, end_ms: 0 } },
      {
        type: "transcript_done",
        transcript: "bare",
        language: "",
        startMs: 0,
        endMs: 0,
        words: [],
      },
    ],
    [
      { turn_preview: { preview_id: "3", transcript: "hel", start_ms: 1, end_ms: 4 } },
      { type: "turn_preview", previewId: 3, transcript: "hel", startMs: 1, endMs: 4 },
    ],
    [{ turn_preview_revoked: { preview_id: "3" } }, { type: "turn_preview_revoked", previewId: 3 }],
    [
      {
        turn_eou_predicted: {
          probability: 0.5,
          threshold: 0.25,
          decision: "complete",
          action: "commit",
          delay_ms: 400,
          turn_detector: "livekit",
          start_ms: 1,
          end_ms: 2,
        },
      },
      {
        type: "turn_eou_predicted",
        probability: 0.5,
        threshold: 0.25,
        decision: "complete",
        action: "commit",
        delayMs: 400,
        turnDetector: "livekit",
        startMs: 1,
        endMs: 2,
      },
    ],
    [
      { state_changed: { state: "thinking", previous_state: "listening" } },
      { type: "state_changed", state: "thinking", previousState: "listening" },
    ],
    [
      {
        response_created: {
          response_id: "r1",
          generation_id: "g1",
          output: {
            model: "kokoro",
            language: "en",
            speed: 1,
            voice: "af",
            params: jsonToStruct({ k: 1 }),
          },
          supersedes_generation_id: "g0",
        },
      },
      {
        type: "response_created",
        responseId: "r1",
        generationId: "g1",
        output: { model: "kokoro", language: "en", speed: 1, voice: "af", params: { k: 1 } },
        supersedesGenerationId: "g0",
      },
    ],
    [
      { response_committed: { response_id: "r1", generation_id: "g1" } },
      { type: "response_committed", responseId: "r1", generationId: "g1" },
    ],
    [
      {
        audio_delta: {
          audio: Buffer.from([5, 6]),
          sample_rate: 24000,
          response_id: "r1",
          sequence: 2,
        },
      },
      {
        type: "audio_delta",
        audio: Buffer.from([5, 6]),
        sampleRate: 24000,
        responseId: "r1",
        sequence: 2,
      },
    ],
    [
      {
        audio_clear: {
          response_id: "r1",
          generation_id: "g1",
          reason: "superseded",
          superseded_by_generation_id: "g2",
        },
      },
      {
        type: "audio_clear",
        responseId: "r1",
        generationId: "g1",
        reason: "superseded",
        supersededByGenerationId: "g2",
      },
    ],
    [
      { audio_suspend: { response_id: "r1", candidate_id: "9", generation_id: "" } },
      { type: "audio_suspend", responseId: "r1", candidateId: 9 },
    ],
    [
      { audio_resume: { response_id: "r1", candidate_id: "9", generation_id: "g1" } },
      { type: "audio_resume", responseId: "r1", candidateId: 9, generationId: "g1" },
    ],
    [
      {
        interruption_detected: {
          response_id: "r1",
          vad_active_ms: 300,
          partial_transcript: "stop",
          generation_id: "g1",
        },
      },
      {
        type: "interruption_detected",
        responseId: "r1",
        vadActiveMs: 300,
        partialTranscript: "stop",
        generationId: "g1",
      },
    ],
    [
      {
        interruption_false_positive: {
          response_id: "r1",
          vad_active_ms: 100,
          partial_transcript: "",
          reason: "no_transcript",
          generation_id: "g1",
        },
      },
      {
        type: "interruption_false_positive",
        responseId: "r1",
        vadActiveMs: 100,
        partialTranscript: "",
        reason: "no_transcript",
        generationId: "g1",
      },
    ],
    [
      { response_cancelled: { response_id: "r1", generation_id: "g1", reason: "interrupted" } },
      { type: "response_cancelled", responseId: "r1", generationId: "g1", reason: "interrupted" },
    ],
    [
      {
        response_spoken_text: {
          response_id: "r1",
          generation_id: "g1",
          spoken_text: "hel",
          partial_status: "matched",
          played_audio_ms: 250,
        },
      },
      {
        type: "response_spoken_text",
        responseId: "r1",
        generationId: "g1",
        spokenText: "hel",
        partialStatus: "matched",
        playedAudioMs: 250,
      },
    ],
    [
      { response_done: { response_id: "r1", generation_id: "g1" } },
      { type: "response_done", responseId: "r1", generationId: "g1" },
    ],
    [
      {
        error: {
          code: "response_failed",
          message: "tts down",
          recoverable: true,
          generation_id: "g1",
        },
      },
      {
        type: "error",
        code: "response_failed",
        message: "tts down",
        recoverable: true,
        generationId: "g1",
      },
    ],
  ];
  for (const [message] of cases) rig.stream.send(message);
  const got = await collect(conversation.events(), cases.length + 1);
  expectEqual(
    "session_created then events",
    cases.map(([message]) => Object.keys(message)[0]),
    got.slice(1),
    cases.map(([, event]) => event),
  );
});

test("values Vox adds later surface as unknown instead of failing", async () => {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.send({ state_changed: { state: "dreaming", previous_state: "idle" } });
  rig.stream.send({
    error: { code: "brand_new_code", message: "m", recoverable: false, generation_id: "" },
  });
  rig.stream.send({
    error: { code: "", message: "old vox", recoverable: true, generation_id: "" },
  });
  const got = await collect(conversation.events(), 4);
  expectEqual("unknown values", "state dreaming, code brand_new_code, empty code", got.slice(1), [
    { type: "state_changed", state: { unknown: "dreaming" }, previousState: "idle" },
    { type: "error", code: { unknown: "brand_new_code" }, message: "m", recoverable: false },
    { type: "error", code: { unknown: "" }, message: "old vox", recoverable: true },
  ]);
});

test("a final transcript with malformed speech context is delivered without the context", async () => {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.send({
    transcript_done: {
      transcript: "hello",
      language: "en",
      start_ms: 1,
      end_ms: 9,
      speech_context: jsonToStruct({ schema_version: 3, status: "complete" }),
    },
  });
  const got = await collect(conversation.events(), 2);
  expectEqual("transcript_done", "schema_version 3 context", got[1], {
    type: "transcript_done",
    transcript: "hello",
    language: "en",
    startMs: 1,
    endMs: 9,
    words: [],
  });
});

const unsetValue = {};

function withUnsetValues(
  document: JsonObject,
  fields: Record<string, WireValue>,
): { fields: Record<string, WireValue> } {
  return { fields: { ...jsonToStruct(document).fields, ...fields } };
}

const completeContext = {
  schema_version: 2,
  status: "complete",
  emotions: [{ label: "calm", start_ms: 0, end_ms: 400 }],
  vocal: [],
  sounds: [],
};

async function finalTranscriptEvent(speechContext: WireStruct): Promise<ConversationEvent> {
  rig.serve();
  const conversation = await rig.open();
  rig.stream.send({
    transcript_done: {
      transcript: "hi",
      language: "en",
      start_ms: 1,
      end_ms: 9,
      speech_context: speechContext,
    },
  });
  const got = await collect(conversation.events(), 2);
  return got[1] as ConversationEvent;
}

function firstSpan(context: WireStruct, track: string): Record<string, WireValue> {
  const fields = context.fields?.[track]?.listValue?.values?.[0]?.structValue?.fields;
  if (!fields) throw new Error(`the context must hold a span in ${track}`);
  return fields;
}

const speakerContext = {
  ...completeContext,
  vocal: [{ label: "whisper", start_ms: 0, end_ms: 400 }],
};

const transcriptWithSpeakerContext = {
  type: "transcript_done",
  transcript: "hi",
  language: "en",
  startMs: 1,
  endMs: 9,
  words: [],
  speechContext: {
    schemaVersion: 2,
    status: "complete",
    emotions: [{ label: "calm", startMs: 0, endMs: 400 }],
    vocal: [{ label: "whisper", startMs: 0, endMs: 400 }],
    sounds: [],
  },
};

for (const track of ["emotions", "vocal"]) {
  for (const [name, score] of [
    ["an unset Value", unsetValue],
    ["NaN", { numberValue: Number.NaN }],
  ] as const) {
    test(`a score holding ${name} on a span in ${track} is an unknown key and keeps the context`, async () => {
      const context = jsonToStruct(speakerContext);
      firstSpan(context, track)["score"] = score;
      const event = await finalTranscriptEvent(context);
      expectEqual("transcript_done", `${track} score ${name}`, event, transcriptWithSpeakerContext);
    });
  }
}

test("an explicit null speaker track omits the context, not the transcript", async () => {
  const event = await finalTranscriptEvent(
    jsonToStruct({
      schema_version: 2,
      status: "partial",
      emotions: null,
      sounds: [],
      unavailable: ["speaker"],
    }),
  );
  expectEqual("transcript_done", "null emotions", event, {
    type: "transcript_done",
    transcript: "hi",
    language: "en",
    startMs: 1,
    endMs: 9,
    words: [],
  });
});

test("an unset Value in a known speech-context field omits the context, not the transcript", async () => {
  const event = await finalTranscriptEvent(
    withUnsetValues(completeContext, { sounds: unsetValue }),
  );
  expectEqual("transcript_done", "unset sounds", event, {
    type: "transcript_done",
    transcript: "hi",
    language: "en",
    startMs: 1,
    endMs: 9,
    words: [],
  });
});

test("an unset Value under an unknown speech-context key is ignored", async () => {
  const nested = jsonToStruct({
    ...completeContext,
    emotions: [{ label: "calm", start_ms: 0, end_ms: 400 }],
  });
  firstSpan(nested, "emotions")["future"] = unsetValue;
  const event = await finalTranscriptEvent({
    fields: { ...nested.fields, extra: unsetValue },
  });
  expectEqual("speechContext", "unknown keys with unset Values", event, {
    type: "transcript_done",
    transcript: "hi",
    language: "en",
    startMs: 1,
    endMs: 9,
    words: [],
    speechContext: {
      schemaVersion: 2,
      status: "complete",
      emotions: [{ label: "calm", startMs: 0, endMs: 400 }],
      vocal: [],
      sounds: [],
    },
  });
});

test("a final transcript whose sound score is NaN is delivered without the context", async () => {
  const context = jsonToStruct({ ...completeContext, sounds: [] });
  const sound = jsonToStruct({ label: "bang", start_ms: 0, end_ms: 5 });
  sound.fields = { ...sound.fields, score: { numberValue: Number.NaN } };
  context.fields = {
    ...context.fields,
    sounds: { listValue: { values: [{ structValue: sound }] } },
  };
  const event = await finalTranscriptEvent(context);
  expectEqual("transcript_done", "NaN sound score", event, {
    type: "transcript_done",
    transcript: "hi",
    language: "en",
    startMs: 1,
    endMs: 9,
    words: [],
  });
});
