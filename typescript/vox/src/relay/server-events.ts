import type { RecognitionOptions } from "../conversation/api.js";
import type { ConversationEvent } from "../conversation/events.js";
import { parseVoxJson, type JsonObject, type JsonValue } from "../json.js";
import type { IceCandidate, RtcEvent } from "../rtc/events.js";
import { encodeSpeechContext } from "../speech-context.js";
import type { Word } from "../transcription/types.js";
import { valueText } from "../known-value.js";

/** One frame for the browser client: an event type and its JSON payload. */
export interface BrowserFrame {
  readonly type: string;
  readonly payload: JsonObject;
}

/** The wire name of the audio chunk event, which the browser receives over media instead. */
const WIRE_AUDIO_DELTA = "response.audio.delta";

function compact(fields: Record<string, JsonValue | undefined>): JsonObject {
  const object: JsonObject = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) object[key] = value;
  }
  return object;
}

function frame(type: string, fields: Record<string, JsonValue | undefined>): BrowserFrame {
  return { type, payload: compact(fields) };
}

function wireWord(word: Word): JsonObject {
  return compact({
    word: word.word,
    start_ms: word.startMs,
    end_ms: word.endMs,
    confidence: word.confidence,
  });
}

function candidateObject(candidate: IceCandidate): JsonObject {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null,
  };
}

function asObject(value: JsonValue): JsonObject {
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  return isObject ? value : { payload: value };
}

function ids(event: { responseId: string; generationId?: string | undefined }) {
  return { response_id: event.responseId, generation_id: event.generationId };
}

type Encoders = {
  [Type in ConversationEvent["type"]]: (
    event: Extract<ConversationEvent, { type: Type }>,
    recognition: RecognitionOptions,
  ) => BrowserFrame | undefined;
};

const CONVERSATION_ENCODERS: Encoders = {
  session_created: (e, recognition) =>
    frame("session.created", {
      session: compact({
        stt_model: e.sttModel,
        tts_model: e.ttsModel,
        voice: e.voice,
        language: e.language,
        sample_rate: e.sampleRate,
        output_sample_rate: e.sampleRate,
        output_audio_format: "pcm16",
        vad_backend: e.vadBackend,
        turn_profile: e.turnProfile,
        turn_detector: e.turnDetector,
        turn_previews: e.turnPreviews,
        turn_policy:
          e.turnPolicy &&
          compact({
            allow_interrupt_while_speaking: e.turnPolicy.allowInterruptWhileSpeaking,
            partial_interrupts: e.turnPolicy.partialInterrupts,
          }),
        include_word_timestamps: recognition.includeWordTimestamps,
        speech_context: recognition.speechContext,
      }),
    }),
  speech_started: (e) =>
    frame("input_audio_buffer.speech_started", { timestamp_ms: e.timestampMs }),
  speech_stopped: (e) =>
    frame("input_audio_buffer.speech_stopped", { timestamp_ms: e.timestampMs }),
  transcript_delta: (e) =>
    frame("conversation.item.input_audio_transcription.delta", {
      delta: e.delta,
      start_ms: e.startMs,
      end_ms: e.endMs,
    }),
  transcript_done: (e) =>
    frame("conversation.item.input_audio_transcription.completed", {
      transcript: e.transcript,
      language: e.language,
      start_ms: e.startMs,
      end_ms: e.endMs,
      eou_probability: e.eouProbability,
      words: e.words.length === 0 ? undefined : e.words.map(wireWord),
      speech_context: e.speechContext && encodeSpeechContext(e.speechContext),
      preview_id: e.previewId,
    }),
  turn_preview: (e) =>
    frame("turn.preview", {
      preview_id: e.previewId,
      transcript: e.transcript,
      start_ms: e.startMs,
      end_ms: e.endMs,
    }),
  turn_preview_revoked: (e) => frame("turn.preview.revoked", { preview_id: e.previewId }),
  turn_eou_predicted: (e) =>
    frame("turn.eou.predicted", {
      probability: e.probability,
      threshold: e.threshold,
      decision: valueText(e.decision),
      action: valueText(e.action),
      delay_ms: e.delayMs,
      turn_detector: e.turnDetector,
      start_ms: e.startMs,
      end_ms: e.endMs,
    }),
  state_changed: (e) =>
    frame("turn.state_changed", {
      state: valueText(e.state),
      previous_state: valueText(e.previousState),
    }),
  response_created: (e) =>
    frame("response.created", {
      ...ids(e),
      output: compact({ ...e.output }),
      supersedes_generation_id: e.supersedesGenerationId,
    }),
  response_committed: (e) => frame("response.committed", ids(e)),
  audio_delta: () => undefined,
  audio_clear: (e) =>
    frame("response.audio.clear", {
      ...ids(e),
      reason: e.reason,
      superseded_by_generation_id: e.supersededByGenerationId,
    }),
  audio_suspend: (e) => frame("response.audio.suspend", { ...ids(e), candidate_id: e.candidateId }),
  audio_resume: (e) => frame("response.audio.resume", { ...ids(e), candidate_id: e.candidateId }),
  interruption_detected: (e) =>
    frame("interruption.detected", {
      ...ids(e),
      vad_active_ms: e.vadActiveMs,
      partial_transcript: e.partialTranscript,
    }),
  interruption_false_positive: (e) =>
    frame("interruption.false_positive", {
      ...ids(e),
      vad_active_ms: e.vadActiveMs,
      partial_transcript: e.partialTranscript,
      reason: e.reason,
    }),
  response_cancelled: (e) =>
    frame("response.cancelled", {
      ...ids(e),
      reason: e.reason,
      superseded_by_generation_id: e.supersededByGenerationId,
    }),
  response_spoken_text: (e) =>
    frame("response.spoken_text.resolved", {
      ...ids(e),
      spoken_text: e.spokenText,
      partial_status: valueText(e.partialStatus),
      played_audio_ms: e.playedAudioMs,
    }),
  response_done: (e) => frame("response.done", ids(e)),
  error: (e) =>
    frame("error", {
      code: valueText(e.code),
      message: e.message,
      recoverable: e.recoverable,
      generation_id: e.generationId,
    }),
};

function encodeConversation(
  event: ConversationEvent,
  recognition: RecognitionOptions,
): BrowserFrame | undefined {
  const encode = CONVERSATION_ENCODERS[event.type] as (
    event: ConversationEvent,
    recognition: RecognitionOptions,
  ) => BrowserFrame | undefined;
  return encode(event, recognition);
}

/**
 * Translates a call event into the frame the browser client expects. Every
 * payload carries the `session_id`, as the frames Vox sends do.
 *
 * @param event - An event of the WebRTC call.
 * @param sessionId - The RTC session ID, added to every payload.
 * @param recognition - The recognition options the call configured, reported in `session.created`.
 * @returns The frame, or undefined for events with no browser meaning (PCM audio travels over WebRTC media).
 * @throws {VoxError} `protocol` when a wire event carries an invalid JSON document.
 */
export function toBrowserFrame(
  event: RtcEvent,
  sessionId: string,
  recognition: RecognitionOptions,
): BrowserFrame | undefined {
  const unscoped = unscopedFrame(event, recognition);
  if (unscoped === undefined) return undefined;
  return { type: unscoped.type, payload: { ...unscoped.payload, session_id: sessionId } };
}

function unscopedFrame(event: RtcEvent, recognition: RecognitionOptions): BrowserFrame | undefined {
  switch (event.type) {
    case "answer":
      return frame("rtc.answer", {
        answer: { type: event.description.type, sdp: event.description.sdp },
        generation: event.generation,
      });
    case "candidate":
      return frame("rtc.ice_candidate", {
        candidate: candidateObject(event.candidate),
        generation: event.generation,
      });
    case "candidates_complete":
      return frame("rtc.ice_candidate", { candidate: null, generation: event.generation });
    case "browser_event":
      return frame("browser.event", {
        event: event.name,
        payload: parseVoxJson(event.json, "a browser event payload"),
      });
    case "signaling_error":
      return frame("rtc.signaling_error", {
        message: event.message,
        code: event.code,
        recoverable: event.recoverable,
        generation_id: event.generationId,
        generation: event.generation,
      });
    case "closed":
      return frame("rtc.session.closed", { reason: event.reason });
    case "wire":
      if (event.eventType === WIRE_AUDIO_DELTA) return undefined;
      return {
        type: event.eventType,
        payload: asObject(parseVoxJson(event.payloadJson, `the payload of ${event.eventType}`)),
      };
    default:
      return encodeConversation(event, recognition);
  }
}
