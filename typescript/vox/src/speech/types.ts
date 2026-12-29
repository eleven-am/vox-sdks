import type { JsonObject } from "../json.js";

/** Options for speech synthesis. */
export interface SynthesizeOptions {
  readonly model?: string;
  readonly voice?: string;
  readonly language?: string;
  readonly speed?: number;
  /** Model-specific parameters, validated by the selected TTS adapter. */
  readonly params?: JsonObject;
}

/** One chunk of synthesized audio. */
export interface AudioChunk {
  /** Little-endian 16-bit mono PCM. */
  readonly pcm16: Uint8Array;
  readonly sampleRate: number;
  readonly isFinal: boolean;
}

/** All synthesized audio of one request. */
export interface SynthesizedAudio {
  /** Little-endian 16-bit mono PCM, every chunk concatenated. */
  readonly pcm16: Uint8Array;
  readonly sampleRate: number;
}

/** A voice a TTS model offers. */
export interface Voice {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly gender: string;
  readonly description: string;
  readonly isCloned: boolean;
  readonly model: string;
}

/** Optional details of a cloned voice. */
export interface CreateVoiceOptions {
  readonly language?: string;
  readonly gender?: string;
  readonly referenceText?: string;
  /** The container format of `audio`, such as "wav". */
  readonly formatHint?: string;
}

/** A newly registered voice. */
export interface CreatedVoice {
  readonly voice: Voice;
  /** Creation time as reported by Vox (Unix seconds). */
  readonly createdAt: number;
}

/** The outcome of deleting a voice. */
export interface DeletedVoice {
  readonly id: string;
  readonly deleted: boolean;
}

/** Compressed audio formats supported by Synthesize. */
export const EncodedFormat = {
  MP3: "SPEECH_FORMAT_MP3",
  OPUS: "SPEECH_FORMAT_OPUS",
} as const;

/** Wire encoding requested for compressed speech. */
export type EncodedFormat = (typeof EncodedFormat)[keyof typeof EncodedFormat];

/** Part of a single encoded file. Frames may span multiple chunks. */
export interface EncodedChunk {
  // eslint-disable-next-line id-denylist -- proto field name
  readonly data: Uint8Array;
  readonly sampleRate: number;
  readonly isFinal: boolean;
}
