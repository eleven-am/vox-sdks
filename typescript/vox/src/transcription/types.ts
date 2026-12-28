import type { SpeechContext } from "../speech-context.js";

/** One recognised word with its timing. */
export interface Word {
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly confidence?: number;
}

/** A span of recognised text with its words. */
export interface Segment {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly words: readonly Word[];
}

/** Options for a recorded-audio transcription. */
export interface TranscribeOptions {
  readonly model?: string;
  readonly language?: string;
  readonly wordTimestamps?: boolean;
  readonly formatHint?: string;
  readonly speechContext?: boolean;
}

/** The transcript of one recording. */
export interface Transcript {
  readonly model: string;
  readonly text: string;
  readonly language: string;
  readonly durationMs: number;
  readonly processingMs: number;
  readonly segments: readonly Segment[];
  readonly speechContext?: SpeechContext;
}

/** Settings for a live transcription stream. */
export interface StreamConfig {
  readonly language?: string;
  readonly sampleRate?: number;
  readonly model?: string;
  readonly partials?: boolean;
  readonly partialWindowMs?: number;
  readonly partialStrideMs?: number;
  readonly includeWordTimestamps?: boolean;
  readonly speechContext?: boolean;
}

/** Vox detected speech in the stream. */
export interface StreamSpeechStartedEvent {
  readonly type: "speech_started";
  readonly ms: number;
}

/** Vox detected the end of speech in the stream. */
export interface StreamSpeechStoppedEvent {
  readonly type: "speech_stopped";
  readonly ms: number;
}

/** An interim transcript that a later partial or final replaces. */
export interface StreamPartialEvent {
  readonly type: "partial";
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** A final transcript of one speech segment. */
export interface StreamFinalEvent {
  readonly type: "final";
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly audioDurationMs: number;
  readonly processingDurationMs: number;
  readonly model: string;
  readonly eouProbability?: number;
  readonly words: readonly Word[];
  readonly segments: readonly Segment[];
  readonly speechContext?: SpeechContext;
}

/** The stream failed; Vox reports it as a message, not a status. */
export interface StreamErrorEvent {
  readonly type: "error";
  readonly message: string;
}

/** Every event of a live transcription stream, discriminated by `type`. */
export type TranscriptionEvent =
  | StreamSpeechStartedEvent
  | StreamSpeechStoppedEvent
  | StreamPartialEvent
  | StreamFinalEvent
  | StreamErrorEvent;
