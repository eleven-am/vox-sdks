import { isVoxError } from "./errors.js";
import {
  structToJson,
  type JsonObject,
  type JsonValue,
  type WireStruct,
  type WireValue,
} from "./json.js";

/** A labelled time span of a transcript. */
export interface SpeechContextSpan {
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** A detected sound with a confidence score in [0, 1]. */
export interface SpeechContextSoundSpan extends SpeechContextSpan {
  readonly score: number;
}

/** The analysis tracks that may be unavailable. */
export type SpeechContextTrack = "speaker" | "sounds";

/** Every track was analysed. */
export interface SpeechContextComplete {
  readonly schemaVersion: 2;
  readonly status: "complete";
  readonly emotions: readonly SpeechContextSpan[];
  readonly vocal: readonly SpeechContextSpan[];
  readonly sounds: readonly SpeechContextSoundSpan[];
}

/** The speaker track was unavailable; only sounds were analysed. */
export interface SpeechContextSpeakerUnavailable {
  readonly schemaVersion: 2;
  readonly status: "partial";
  readonly sounds: readonly SpeechContextSoundSpan[];
  readonly unavailable: readonly ["speaker"];
}

/** The sounds track was unavailable; only the speaker was analysed. */
export interface SpeechContextSoundsUnavailable {
  readonly schemaVersion: 2;
  readonly status: "partial";
  readonly emotions: readonly SpeechContextSpan[];
  readonly vocal: readonly SpeechContextSpan[];
  readonly unavailable: readonly ["sounds"];
}

/** Both tracks failed. */
export interface SpeechContextFailed {
  readonly schemaVersion: 2;
  readonly status: "failed";
  readonly unavailable: readonly ["speaker", "sounds"] | readonly ["sounds", "speaker"];
}

/** Speech-context analysis of one transcript, schema version 2. */
export type SpeechContext =
  | SpeechContextComplete
  | SpeechContextSpeakerUnavailable
  | SpeechContextSoundsUnavailable
  | SpeechContextFailed;

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSpan(value: JsonValue): SpeechContextSpan | undefined {
  if (!isObject(value)) return undefined;
  const { label, start_ms: startMs, end_ms: endMs } = value;
  if (typeof label !== "string" || label === "") return undefined;
  if (typeof startMs !== "number" || typeof endMs !== "number") return undefined;
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) return undefined;
  if (startMs < 0 || endMs <= startMs) return undefined;
  return { label, startMs, endMs };
}

function decodeSoundSpan(value: JsonValue): SpeechContextSoundSpan | undefined {
  const span = decodeSpan(value);
  const score = isObject(value) ? value["score"] : undefined;
  if (span === undefined || typeof score !== "number" || !(score >= 0 && score <= 1))
    return undefined;
  return { ...span, score };
}

function decodeList<Span>(
  value: JsonValue | undefined,
  decode: (entry: JsonValue) => Span | undefined,
): Span[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const spans = value.map(decode);
  return spans.every((span): span is Span => span !== undefined) ? spans : undefined;
}

function decodeUnavailable(value: JsonValue | undefined): SpeechContextTrack[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tracks = value.filter(
    (track): track is SpeechContextTrack => track === "speaker" || track === "sounds",
  );
  const distinct = new Set(tracks).size === tracks.length;
  return tracks.length === value.length && distinct ? tracks : undefined;
}

function decodeComplete(source: JsonObject): SpeechContextComplete | undefined {
  const emotions = decodeList(source["emotions"], decodeSpan);
  const vocal = decodeList(source["vocal"], decodeSpan);
  const sounds = decodeList(source["sounds"], decodeSoundSpan);
  if (!emotions || !vocal || !sounds || source["unavailable"] !== undefined) return undefined;
  return { schemaVersion: 2, status: "complete", emotions, vocal, sounds };
}

function decodePartial(
  source: JsonObject,
  unavailable: SpeechContextTrack[],
): SpeechContext | undefined {
  const [missing] = unavailable;
  if (unavailable.length !== 1) return undefined;
  if (missing === "speaker") {
    const sounds = decodeList(source["sounds"], decodeSoundSpan);
    const speakerAbsent = source["emotions"] === undefined && source["vocal"] === undefined;
    if (!sounds || !speakerAbsent) return undefined;
    return { schemaVersion: 2, status: "partial", sounds, unavailable: ["speaker"] };
  }
  const emotions = decodeList(source["emotions"], decodeSpan);
  const vocal = decodeList(source["vocal"], decodeSpan);
  if (!emotions || !vocal || source["sounds"] !== undefined) return undefined;
  return { schemaVersion: 2, status: "partial", emotions, vocal, unavailable: ["sounds"] };
}

function decodeFailed(
  source: JsonObject,
  unavailable: SpeechContextTrack[],
): SpeechContext | undefined {
  const bare =
    source["emotions"] === undefined &&
    source["vocal"] === undefined &&
    source["sounds"] === undefined;
  if (!bare || unavailable.length !== 2) return undefined;
  const speakerFirst = unavailable[0] === "speaker";
  return {
    schemaVersion: 2,
    status: "failed",
    unavailable: speakerFirst ? ["speaker", "sounds"] : ["sounds", "speaker"],
  };
}

/**
 * Decodes a speech-context document into its typed schema-version-2 form.
 *
 * @param source - The JSON object Vox sent.
 * @returns The typed context, or undefined when the document is not a valid
 *   version-2 structure (an unrecognised schema is ignored, not an error).
 */
export function decodeSpeechContext(source: JsonObject): SpeechContext | undefined {
  if (source["schema_version"] !== 2) return undefined;
  if (source["status"] === "complete") return decodeComplete(source);
  const unavailable = decodeUnavailable(source["unavailable"]);
  if (unavailable === undefined) return undefined;
  if (source["status"] === "partial") return decodePartial(source, unavailable);
  if (source["status"] === "failed") return decodeFailed(source, unavailable);
  return undefined;
}

function encodeSpan(span: SpeechContextSpan): JsonObject {
  return { label: span.label, start_ms: span.startMs, end_ms: span.endMs };
}

function encodeSoundSpan(span: SpeechContextSoundSpan): JsonObject {
  return { ...encodeSpan(span), score: span.score };
}

/**
 * Encodes a typed speech context back to Vox's JSON document form.
 *
 * @param context - The typed context.
 * @returns The JSON object, as Vox sends it.
 */
export function encodeSpeechContext(context: SpeechContext): JsonObject {
  const document: JsonObject = { schema_version: 2, status: context.status };
  if ("emotions" in context) document["emotions"] = context.emotions.map(encodeSpan);
  if ("vocal" in context) document["vocal"] = context.vocal.map(encodeSpan);
  if ("sounds" in context) document["sounds"] = context.sounds.map(encodeSoundSpan);
  if ("unavailable" in context) document["unavailable"] = [...context.unavailable];
  return document;
}

const HEADER_KEYS = ["schema_version", "status", "unavailable"];
const SPAN_KEYS = ["label", "start_ms", "end_ms"];
const SOUND_KEYS = [...SPAN_KEYS, "score"];
const TRACK_SPAN_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ["emotions", SPAN_KEYS],
  ["vocal", SPAN_KEYS],
  ["sounds", SOUND_KEYS],
]);
const ROOT_KEYS = [...HEADER_KEYS, ...TRACK_SPAN_KEYS.keys()];

function keepKeys(struct: WireStruct, keys: readonly string[]): WireStruct {
  const fields = Object.entries(struct.fields ?? {}).filter(([key]) => keys.includes(key));
  return { fields: Object.fromEntries(fields) };
}

function knownSpanKeys(entry: WireValue, spanKeys: readonly string[]): WireValue {
  return entry.structValue
    ? { ...entry, structValue: keepKeys(entry.structValue, spanKeys) }
    : entry;
}

function knownTrackKeys(track: WireValue, spanKeys: readonly string[]): WireValue {
  const values = track.listValue?.values;
  return values
    ? { ...track, listValue: { values: values.map((entry) => knownSpanKeys(entry, spanKeys)) } }
    : track;
}

function knownKeysOnly(struct: WireStruct): WireStruct {
  const root = keepKeys(struct, ROOT_KEYS);
  const fields = Object.entries(root.fields ?? {}).map(([key, value]): [string, WireValue] => {
    const spanKeys = TRACK_SPAN_KEYS.get(key);
    return [key, spanKeys ? knownTrackKeys(value, spanKeys) : value];
  });
  return { fields: Object.fromEntries(fields) };
}

function structToKnownJson(struct: WireStruct): JsonObject | undefined {
  try {
    return structToJson(knownKeysOnly(struct));
  } catch (failure) {
    if (isVoxError(failure) && failure.detail.kind === "protocol") return undefined;
    throw failure;
  }
}

/**
 * Decodes an optional speech-context struct from the wire. Only the schema's
 * known keys are read, so unknown keys, whatever they hold, never matter.
 *
 * @param struct - The decoded struct, or null when absent.
 * @returns The typed context, or undefined when absent or malformed (including an
 *   unset Value in a known field).
 */
export function decodeOptionalSpeechContext(struct: WireStruct | null): SpeechContext | undefined {
  const known = struct === null ? undefined : structToKnownJson(struct);
  return known === undefined ? undefined : decodeSpeechContext(known);
}
