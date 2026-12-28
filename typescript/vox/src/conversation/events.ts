import type { JsonObject } from "../json.js";
import type { UnknownValue } from "../known-value.js";
import type { SpeechContext } from "../speech-context.js";
import type { Word } from "../transcription/types.js";

/** The turn states Vox reports. */
export const KNOWN_TURN_STATES = [
  "idle",
  "listening",
  "thinking",
  "speaking",
  "paused",
  "interrupted",
] as const;

/** One turn state this SDK version knows. */
export type KnownTurnState = (typeof KNOWN_TURN_STATES)[number];

/** A turn state; {@link UnknownValue} when Vox adds a state. */
export type TurnState = KnownTurnState | UnknownValue;

/** The stable error codes of conversation-events.md. */
export const KNOWN_ERROR_CODES = [
  "response_rejected_turn_state",
  "response_rejected_user_speech",
  "response_stale_generation",
  "response_already_active",
  "response_failed",
  "command_invalid",
  "command_failed",
  "session_failed",
] as const;

/** One error code this SDK version knows. */
export type KnownErrorCode = (typeof KNOWN_ERROR_CODES)[number];

/** An error code; {@link UnknownValue} when Vox adds a code or sends none. */
export type ErrorCode = KnownErrorCode | UnknownValue;

/** The semantic end-of-utterance verdicts. */
export const KNOWN_EOU_DECISIONS = ["complete", "incomplete"] as const;

/** The semantic end-of-utterance verdict; {@link UnknownValue} when Vox adds one. */
export type EouDecision = (typeof KNOWN_EOU_DECISIONS)[number] | UnknownValue;

/** What Vox does with the verdict. */
export const KNOWN_EOU_ACTIONS = ["commit", "wait"] as const;

/** What Vox does with the verdict; {@link UnknownValue} when Vox adds an action. */
export type EouAction = (typeof KNOWN_EOU_ACTIONS)[number] | UnknownValue;

/** How much of a cancelled response was proven spoken. */
export const KNOWN_PARTIAL_STATUSES = [
  "not_needed",
  "matched",
  "partial_omitted",
  "resolver_failed",
  "playout_unavailable",
] as const;

/** How much of a cancelled response was proven spoken; {@link UnknownValue} when Vox adds one. */
export type PartialStatus = (typeof KNOWN_PARTIAL_STATUSES)[number] | UnknownValue;

/** The effective output Vox resolved for a response. */
export interface ResponseOutput {
  readonly model?: string;
  readonly voice?: string;
  readonly language?: string;
  readonly speed?: number;
  readonly params: JsonObject;
}

/** The session is configured; start sending audio. */
export interface SessionCreatedEvent {
  readonly type: "session_created";
  readonly turnProfile: string;
  readonly turnPreviews: boolean;
  readonly sttModel: string;
  readonly ttsModel: string;
  readonly voice: string;
  readonly language: string;
  readonly sampleRate: number;
  readonly vadBackend: string;
  readonly turnDetector: string;
  /** The interruption switches in effect; a switch Vox did not report is absent. */
  readonly turnPolicy?: TurnPolicy;
}

/** The interruption switches of a session. */
export interface TurnPolicy {
  readonly allowInterruptWhileSpeaking?: boolean;
  readonly partialInterrupts?: boolean;
}

/** Vox detected user speech; a candidate interruption only. */
export interface SpeechStartedEvent {
  readonly type: "speech_started";
  readonly timestampMs: number;
}

/** Vox detected that user speech stopped. */
export interface SpeechStoppedEvent {
  readonly type: "speech_stopped";
  readonly timestampMs: number;
}

/** Newly confirmed words of the user's in-progress speech. */
export interface TranscriptDeltaEvent {
  readonly type: "transcript_delta";
  readonly delta: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** The authoritative final transcript of one user speech segment. */
export interface TranscriptDoneEvent {
  readonly type: "transcript_done";
  readonly transcript: string;
  readonly language: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly eouProbability?: number;
  readonly words: readonly Word[];
  readonly speechContext?: SpeechContext;
  readonly previewId?: number;
}

/** An early transcript offered before the turn is final. */
export interface TurnPreviewEvent {
  readonly type: "turn_preview";
  readonly previewId: number;
  readonly transcript: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** A previously offered preview no longer holds. */
export interface TurnPreviewRevokedEvent {
  readonly type: "turn_preview_revoked";
  readonly previewId: number;
}

/** The semantic turn detector's verdict, for observability. */
export interface TurnEouPredictedEvent {
  readonly type: "turn_eou_predicted";
  readonly probability: number;
  readonly threshold: number;
  readonly decision: EouDecision;
  readonly action: EouAction;
  readonly delayMs: number;
  readonly turnDetector: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** The turn state changed. */
export interface StateChangedEvent {
  readonly type: "state_changed";
  readonly state: TurnState;
  readonly previousState: TurnState;
}

/** Vox accepted a response; the positive acknowledgement of a start. */
export interface ResponseCreatedEvent {
  readonly type: "response_created";
  readonly responseId: string;
  readonly generationId?: string;
  /** The output Vox will use, defaults filled in. */
  readonly output: ResponseOutput;
  readonly supersedesGenerationId?: string;
}

/** Vox received the response commit marker. */
export interface ResponseCommittedEvent {
  readonly type: "response_committed";
  readonly responseId: string;
  readonly generationId?: string;
}

/** A chunk of assistant PCM16 audio on the PCM call. */
export interface AudioDeltaEvent {
  readonly type: "audio_delta";
  readonly audio: Uint8Array;
  readonly sampleRate: number;
  readonly responseId: string;
  readonly sequence: number;
}

/** Stop playback and drop every queued assistant chunk. */
export interface AudioClearEvent {
  readonly type: "audio_clear";
  readonly responseId: string;
  readonly generationId?: string;
  readonly reason: string;
  readonly supersededByGenerationId?: string;
}

/** Go silent without discarding queued audio; a candidate interruption. */
export interface AudioSuspendEvent {
  readonly type: "audio_suspend";
  readonly responseId: string;
  readonly candidateId: number;
  readonly generationId?: string;
}

/** Release the suspension owned by `candidateId`. */
export interface AudioResumeEvent {
  readonly type: "audio_resume";
  readonly responseId: string;
  readonly candidateId: number;
  readonly generationId?: string;
}

/** Vox confirmed a real barge-in. */
export interface InterruptionDetectedEvent {
  readonly type: "interruption_detected";
  readonly responseId: string;
  readonly vadActiveMs: number;
  readonly partialTranscript: string;
  readonly generationId?: string;
}

/** Vox rejected a possible barge-in. */
export interface InterruptionFalsePositiveEvent {
  readonly type: "interruption_false_positive";
  readonly responseId: string;
  readonly vadActiveMs: number;
  readonly partialTranscript: string;
  readonly reason: string;
  readonly generationId?: string;
}

/** The response was cancelled, by barge-in, supersession or request. */
export interface ResponseCancelledEvent {
  readonly type: "response_cancelled";
  readonly responseId: string;
  readonly generationId?: string;
  readonly reason: string;
  readonly supersededByGenerationId?: string;
}

/** The conservative prefix of a cancelled response proven to have reached playout. */
export interface ResponseSpokenTextEvent {
  readonly type: "response_spoken_text";
  readonly responseId: string;
  readonly generationId?: string;
  readonly spokenText: string;
  readonly partialStatus: PartialStatus;
  readonly playedAudioMs: number;
}

/** Vox finished emitting the response. */
export interface ResponseDoneEvent {
  readonly type: "response_done";
  readonly responseId: string;
  readonly generationId?: string;
}

/** A conversation error. It is an event, not an exception. */
export interface ErrorEvent {
  readonly type: "error";
  readonly code: ErrorCode;
  readonly message: string;
  readonly recoverable: boolean;
  readonly generationId?: string;
}

/** Every event Vox sends on a conversation, discriminated by `type`. */
export type ConversationEvent =
  | SessionCreatedEvent
  | SpeechStartedEvent
  | SpeechStoppedEvent
  | TranscriptDeltaEvent
  | TranscriptDoneEvent
  | TurnPreviewEvent
  | TurnPreviewRevokedEvent
  | TurnEouPredictedEvent
  | StateChangedEvent
  | ResponseCreatedEvent
  | ResponseCommittedEvent
  | AudioDeltaEvent
  | AudioClearEvent
  | AudioSuspendEvent
  | AudioResumeEvent
  | InterruptionDetectedEvent
  | InterruptionFalsePositiveEvent
  | ResponseCancelledEvent
  | ResponseSpokenTextEvent
  | ResponseDoneEvent
  | ErrorEvent;
