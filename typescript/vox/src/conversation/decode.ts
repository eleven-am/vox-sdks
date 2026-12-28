import { protocolError } from "../errors.js";
import {
  decodeOptionalSpeechContext,
  decodeParams,
  decodeWord,
  knownOrUnknown,
  longToNumber,
  presentString,
} from "../wire/fields.js";
import type {
  WireConverseServerMessage,
  WireResponseOutput,
  WireServerKey,
  WireServerPayloads,
} from "../wire/conversation-messages.js";
import type {
  ConversationEvent,
  ErrorCode,
  KnownErrorCode,
  KnownTurnState,
  PartialStatus,
  ResponseOutput,
  TurnState,
} from "./events.js";

const TURN_STATES: readonly KnownTurnState[] = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "paused",
  "interrupted",
];

const ERROR_CODES: readonly KnownErrorCode[] = [
  "response_rejected_turn_state",
  "response_rejected_user_speech",
  "response_stale_generation",
  "response_already_active",
  "response_failed",
  "command_invalid",
  "command_failed",
  "session_failed",
];

const PARTIAL_STATUSES = [
  "not_needed",
  "matched",
  "partial_omitted",
  "resolver_failed",
  "playout_unavailable",
] as const;

function turnState(state: string): TurnState {
  return knownOrUnknown(TURN_STATES, state);
}

function errorCode(code: string): ErrorCode {
  return knownOrUnknown(ERROR_CODES, code);
}

function partialStatus(status: string): PartialStatus {
  return knownOrUnknown(PARTIAL_STATUSES, status);
}

function responseOutput(output: WireResponseOutput | null): ResponseOutput | undefined {
  if (output === null) return undefined;
  const decoded = {
    model: output.model ?? "",
    language: output.language ?? "",
    speed: output.speed ?? 0,
    params: decodeParams(output.params),
  };
  return output.voice === undefined ? decoded : { ...decoded, voice: output.voice };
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
    ...(p.eou_probability === undefined ? {} : { eouProbability: p.eou_probability }),
    words: p.words.map(decodeWord),
    ...optionalField("speechContext", decodeOptionalSpeechContext(p.speech_context)),
    ...(p.preview_id === undefined ? {} : { previewId: longToNumber(p.preview_id, "preview_id") }),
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
    decision: knownOrUnknown(["complete", "incomplete"], p.decision),
    action: knownOrUnknown(["commit", "wait"], p.action),
    delayMs: p.delay_ms,
    turnDetector: p.turn_detector,
    startMs: p.start_ms,
    endMs: p.end_ms,
  }),
  state_changed: (p) => ({
    type: "state_changed",
    state: turnState(p.state),
    previousState: turnState(p.previous_state),
  }),
  response_created: (p) => ({
    type: "response_created",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
    ...optionalField("output", responseOutput(p.output)),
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
    partialStatus: partialStatus(p.partial_status),
    playedAudioMs: p.played_audio_ms,
  }),
  response_done: (p) => ({
    type: "response_done",
    responseId: p.response_id,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
  error: (p) => ({
    type: "error",
    code: errorCode(p.code),
    message: p.message,
    recoverable: p.recoverable,
    ...optionalField("generationId", presentString(p.generation_id)),
  }),
};

function optionalField<Name extends string, Value>(
  name: Name,
  value: Value | undefined,
): { [Key in Name]?: Value } {
  return value === undefined ? {} : ({ [name]: value } as { [Key in Name]?: Value });
}

/**
 * Decodes one `ConverseServerMessage` into its typed event.
 *
 * @param message - The decoded wire message.
 * @returns The event.
 * @throws {VoxError} `protocol` when no known member is set.
 */
export function decodeConversationMessage(message: WireConverseServerMessage): ConversationEvent {
  const key = message.msg;
  if (key === undefined || !(key in DECODERS)) {
    throw protocolError("Vox sent a conversation message with no recognised member");
  }
  const decode = DECODERS[key] as (payload: unknown) => ConversationEvent;
  return decode(message[key]);
}
