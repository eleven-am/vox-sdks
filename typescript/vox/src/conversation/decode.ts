import { protocolError } from "../errors.js";
import { knownOrUnknown } from "../known-value.js";
import { decodeOptionalSpeechContext } from "../speech-context.js";
import { decodeWord } from "../transcription/decode.js";
import { decodeParams, longToNumber, optionalField, presentString } from "../wire/fields.js";
import type {
  WireConverseServerMessage,
  WireResponseOutput,
  WireServerKey,
  WireServerPayloads,
} from "../wire/conversation-messages.js";
import {
  KNOWN_EOU_ACTIONS,
  KNOWN_EOU_DECISIONS,
  KNOWN_ERROR_CODES,
  KNOWN_PARTIAL_STATUSES,
  KNOWN_TURN_STATES,
  type ConversationEvent,
  type ErrorCode,
  type ResponseOutput,
  type TurnPolicy,
} from "./events.js";

/**
 * Classifies an error code string from Vox.
 *
 * @param code - The wire code.
 * @returns The known code, or `{ unknown: code }` when this SDK version does not know it.
 */
export function errorCodeOf(code: string): ErrorCode {
  return knownOrUnknown(KNOWN_ERROR_CODES, code);
}

function responseOutput(output: WireResponseOutput | null): ResponseOutput {
  if (output === null) throw protocolError("response_created carries no effective output");
  return {
    ...optionalField("model", output.model),
    ...optionalField("voice", output.voice),
    ...optionalField("language", output.language),
    ...optionalField("speed", output.speed),
    params: decodeParams(output.params),
  };
}

function turnPolicy(
  policy: WireServerPayloads["session_created"]["policy"],
): TurnPolicy | undefined {
  if (policy === undefined || policy === null) return undefined;
  return {
    ...optionalField(
      "allowInterruptWhileSpeaking",
      policy.allow_interrupt_while_speaking ?? undefined,
    ),
    ...optionalField("partialInterrupts", policy.partial_interrupts ?? undefined),
  };
}

type Decoders = {
  [Key in WireServerKey]: (payload: WireServerPayloads[Key]) => ConversationEvent;
};

const DECODERS: Decoders = {
  session_created: (p) => ({
    type: "session_created",
    turnProfile: p.turn_profile,
    turnPreviews: p.turn_previews,
    sttModel: p.stt_model,
    ttsModel: p.tts_model,
    voice: p.voice,
    language: p.language,
    sampleRate: p.sample_rate,
    vadBackend: p.vad_backend,
    turnDetector: p.turn_detector,
    ...optionalField("turnPolicy", turnPolicy(p.policy)),
  }),
  speech_started: (p) => ({ type: "speech_started", timestampMs: p.timestamp_ms }),
  speech_stopped: (p) => ({ type: "speech_stopped", timestampMs: p.timestamp_ms }),
  transcript_delta: (p) => ({
    type: "transcript_delta",
    delta: p.delta,
    startMs: p.start_ms,
    endMs: p.end_ms,
  }),
  transcript_done: (p) => ({
    type: "transcript_done",
    transcript: p.transcript,
    language: p.language,
    startMs: p.start_ms,
    endMs: p.end_ms,
    ...optionalField("eouProbability", p.eou_probability),
    words: p.words.map(decodeWord),
    ...optionalField("speechContext", decodeOptionalSpeechContext(p.speech_context)),
    ...optionalField(
      "previewId",
      p.preview_id === undefined ? undefined : longToNumber(p.preview_id, "preview_id"),
    ),
  }),
  turn_preview: (p) => ({
    type: "turn_preview",
    previewId: longToNumber(p.preview_id, "preview_id"),
    transcript: p.transcript,
    startMs: p.start_ms,
    endMs: p.end_ms,
  }),
  turn_preview_revoked: (p) => ({
    type: "turn_preview_revoked",
    previewId: longToNumber(p.preview_id, "preview_id"),
  }),
  turn_eou_predicted: (p) => ({
    type: "turn_eou_predicted",
    probability: p.probability,
    threshold: p.threshold,
    decision: knownOrUnknown(KNOWN_EOU_DECISIONS, p.decision),
    action: knownOrUnknown(KNOWN_EOU_ACTIONS, p.action),
    delayMs: p.delay_ms,
    turnDetector: p.turn_detector,
    startMs: p.start_ms,
    endMs: p.end_ms,
  }),
  state_changed: (p) => ({
    type: "state_changed",
    state: knownOrUnknown(KNOWN_TURN_STATES, p.state),
    previousState: knownOrUnknown(KNOWN_TURN_STATES, p.previous_state),
  }),
  response_created: (p) => ({
    type: "response_created",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
    output: responseOutput(p.output),
    ...optionalField("supersedesGenerationId", presentString(p.supersedes_generation_id)),
  }),
  response_committed: (p) => ({
    type: "response_committed",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  audio_delta: (p) => ({
    type: "audio_delta",
    audio: p.audio,
    sampleRate: p.sample_rate,
    responseId: p.response_id,
    sequence: p.sequence,
  }),
  audio_clear: (p) => ({
    type: "audio_clear",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
    reason: p.reason,
    ...optionalField("supersededByGenerationId", presentString(p.superseded_by_generation_id)),
  }),
  audio_suspend: (p) => ({
    type: "audio_suspend",
    responseId: p.response_id,
    candidateId: longToNumber(p.candidate_id, "candidate_id"),
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  audio_resume: (p) => ({
    type: "audio_resume",
    responseId: p.response_id,
    candidateId: longToNumber(p.candidate_id, "candidate_id"),
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  interruption_detected: (p) => ({
    type: "interruption_detected",
    responseId: p.response_id,
    vadActiveMs: p.vad_active_ms,
    partialTranscript: p.partial_transcript,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  interruption_false_positive: (p) => ({
    type: "interruption_false_positive",
    responseId: p.response_id,
    vadActiveMs: p.vad_active_ms,
    partialTranscript: p.partial_transcript,
    reason: p.reason,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  response_cancelled: (p) => ({
    type: "response_cancelled",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
    reason: p.reason,
    ...optionalField("supersededByGenerationId", presentString(p.superseded_by_generation_id)),
  }),
  response_spoken_text: (p) => ({
    type: "response_spoken_text",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
    spokenText: p.spoken_text,
    partialStatus: knownOrUnknown(KNOWN_PARTIAL_STATUSES, p.partial_status),
    playedAudioMs: p.played_audio_ms,
  }),
  response_done: (p) => ({
    type: "response_done",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  error: (p) => ({
    type: "error",
    code: errorCodeOf(p.code),
    message: p.message,
    recoverable: p.recoverable,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
};

/**
 * Decodes one `ConverseServerMessage` into its typed event.
 *
 * @param message - The decoded wire message.
 * @returns The event, or undefined when the message has no member this SDK version knows,
 *   which a newer Vox may send; it is skipped.
 * @throws {VoxError} `protocol` when a known member is malformed.
 */
export function decodeConversationMessage(
  message: WireConverseServerMessage,
): ConversationEvent | undefined {
  const key = message.msg;
  if (key === undefined || !(key in DECODERS)) return undefined;
  const decode = DECODERS[key] as (payload: unknown) => ConversationEvent;
  return decode(message[key]);
}
