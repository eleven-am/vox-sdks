import type { UnknownValue } from "../conversation/events.js";
import { protocolError } from "../errors.js";
import { structToJson, type JsonObject, type WireStruct } from "../json.js";
import { decodeSpeechContext, type SpeechContext } from "../speech-context.js";
import type { Segment, Word } from "../transcription/types.js";
import type { WireSegment, WireWord } from "./messages.js";

/**
 * Reads a 64-bit integer field that the decoder delivers as a string.
 *
 * @param value - The decoded field.
 * @param field - The field name, for the error message.
 * @returns The value as a number.
 * @throws {VoxError} `protocol` when the value exceeds the safe-integer range.
 */
export function longToNumber(value: string | number, field: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw protocolError(`${field} is not a safe integer: ${String(value)}`);
  }
  return number;
}

/**
 * Maps an empty string, which proto3 uses for "absent", to undefined.
 *
 * @param value - A decoded string field.
 * @returns The string, or undefined when empty.
 */
export function presentString(value: string): string | undefined {
  return value === "" ? undefined : value;
}

/**
 * Classifies a string against a fixed set, keeping unrecognised values.
 *
 * @param known - The values this SDK version recognises.
 * @param value - The string Vox sent.
 * @returns The value when recognised, otherwise `{ unknown: value }`.
 */
export function knownOrUnknown<Known extends string>(
  known: readonly Known[],
  value: string,
): Known | UnknownValue {
  return (known as readonly string[]).includes(value) ? (value as Known) : { unknown: value };
}

/**
 * Decodes a word timestamp.
 *
 * @param word - The decoded wire word.
 * @returns The public word.
 */
export function decodeWord(word: WireWord): Word {
  const decoded = { word: word.word, startMs: word.start_ms, endMs: word.end_ms };
  return word.confidence === undefined ? decoded : { ...decoded, confidence: word.confidence };
}

/**
 * Decodes a transcript segment.
 *
 * @param segment - The decoded wire segment.
 * @returns The public segment.
 */
export function decodeSegment(segment: WireSegment): Segment {
  return {
    text: segment.text,
    startMs: segment.start_ms,
    endMs: segment.end_ms,
    words: segment.words.map(decodeWord),
  };
}

/**
 * Decodes an optional speech-context struct.
 *
 * @param struct - The decoded struct, or null when absent.
 * @returns The typed context, or undefined when absent or not schema version 2.
 */
export function decodeOptionalSpeechContext(struct: WireStruct | null): SpeechContext | undefined {
  return struct === null ? undefined : decodeSpeechContext(structToJson(struct));
}

/**
 * Decodes an optional struct to a JSON object.
 *
 * @param struct - The decoded struct, or null/undefined when absent.
 * @returns The object, or an empty object when absent.
 */
export function decodeParams(struct: WireStruct | null | undefined): JsonObject {
  return struct ? structToJson(struct) : {};
}

/**
 * Renders a classified value as its wire string.
 *
 * @param value - A known literal or an {@link UnknownValue}.
 * @returns The string Vox sent.
 */
export function valueText(value: string | UnknownValue): string {
  return typeof value === "string" ? value : value.unknown;
}
