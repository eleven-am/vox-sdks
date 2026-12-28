import type { JsonObject } from "../json.js";
import { optionalField } from "../wire/fields.js";

/**
 * Session settings sent when a conversation starts. Every field is optional and
 * defaults to Vox's own default. Vox's numeric turn policy, `vad_backend` and
 * `turn_detector` are deliberately not exposed.
 */
export interface SessionConfig {
  readonly sttModel?: string;
  readonly ttsModel?: string;
  readonly voice?: string;
  readonly language?: string;
  readonly sampleRate?: number;
  readonly turnProfile?: string;
  readonly includeWordTimestamps?: boolean;
  readonly speechContext?: boolean;
  readonly turnPreviews?: boolean;
}

/**
 * Copies the known fields of session settings into a frozen object, reading each
 * once, so later changes by the caller, and getters on the caller's object, are
 * handled the same way.
 *
 * @param config - The caller's settings.
 * @returns A frozen snapshot holding only the fields that were set.
 */
export function snapshotSessionConfig(config: SessionConfig): SessionConfig {
  return Object.freeze({
    ...optionalField("sttModel", config.sttModel),
    ...optionalField("ttsModel", config.ttsModel),
    ...optionalField("voice", config.voice),
    ...optionalField("language", config.language),
    ...optionalField("sampleRate", config.sampleRate),
    ...optionalField("turnProfile", config.turnProfile),
    ...optionalField("includeWordTimestamps", config.includeWordTimestamps),
    ...optionalField("speechContext", config.speechContext),
    ...optionalField("turnPreviews", config.turnPreviews),
  });
}

/** Per-response output selection. Omitted fields inherit the session configuration. */
export interface ResponseOutputOptions {
  readonly model?: string;
  readonly voice?: string;
  readonly language?: string;
  readonly speed?: number;
  readonly params?: JsonObject;
}

/** Starts an assistant response. */
export interface ResponseStart {
  /** Correlates the response; the SDK generates a UUID v4 when omitted. */
  readonly generationId?: string;
  readonly allowInterruptions?: boolean;
  readonly output?: ResponseOutputOptions;
  /** The active generation this response atomically replaces. */
  readonly supersedesGenerationId?: string;
}

/** The commands shared by the PCM call and the WebRTC call. */
export type ConversationCommand =
  | { readonly type: "configure"; readonly config: SessionConfig }
  | { readonly type: "start_response"; readonly start: ResponseStart }
  | { readonly type: "append_text"; readonly text: string; readonly generationId?: string }
  | { readonly type: "commit"; readonly generationId?: string }
  | { readonly type: "cancel"; readonly generationId?: string };
