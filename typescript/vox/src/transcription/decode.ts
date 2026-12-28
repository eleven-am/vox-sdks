import type { WireSegment, WireWord } from "../wire/messages.js";
import { optionalField } from "../wire/fields.js";
import type { Segment, Word } from "./types.js";

/**
 * Decodes a word timestamp.
 *
 * @param word - The decoded wire word.
 * @returns The public word.
 */
export function decodeWord(word: WireWord): Word {
  return {
    word: word.word,
    startMs: word.start_ms,
    endMs: word.end_ms,
    ...optionalField("confidence", word.confidence),
  };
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
