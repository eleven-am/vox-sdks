import type { WireStruct } from "../json.js";

/** Decoded `HealthResponse`. */
export interface WireHealthResponse {
  status: string;
  detail?: string;
}

/** Decoded `ModelInfo`. */
export interface WireModelInfo {
  name: string;
  type: string;
  format: string;
  architecture: string;
  size_bytes: string;
  description: string;
}

/** Decoded `ShowResponse`. */
export interface WireShowResponse {
  name: string;
  config: Record<string, string>;
  layers: { media_type: string; digest: string; size: string; filename: string }[];
}

/** Decoded `WordTimestamp`. */
export interface WireWord {
  word: string;
  start_ms: number;
  end_ms: number;
  confidence?: number;
}

/** Decoded `TranscriptSegment`. */
export interface WireSegment {
  text: string;
  start_ms: number;
  end_ms: number;
  words: WireWord[];
}

/** Encodable `TranscribeRequest`. */
export interface WireTranscribeRequest {
  audio: Uint8Array;
  model: string;
  language: string;
  word_timestamps: boolean;
  format_hint: string;
  speech_context: boolean;
}

/** Decoded `TranscribeResponse`. */
export interface WireTranscribeResponse {
  model: string;
  text: string;
  language: string;
  duration_ms: number;
  processing_ms: number;
  segments: WireSegment[];
  speech_context: WireStruct | null;
}

/** Encodable `SynthesizeRequest`. */
export interface WireSynthesizeRequest {
  format?: string;
  model: string;
  input: string;
  voice: string;
  speed: number;
  language: string;
  params?: WireStruct;
}

/** Decoded `AudioChunk`. */
export interface WireAudioChunk {
  format: string | number;
  audio: Uint8Array;
  sample_rate: number;
  is_final: boolean;
}

/** Decoded `VoiceInfo`. */
export interface WireVoiceInfo {
  id: string;
  name: string;
  language: string;
  gender: string;
  description: string;
  is_cloned: boolean;
  model: string;
}

/** Encodable `CreateVoiceRequest`. */
export interface WireCreateVoiceRequest {
  name: string;
  audio: Uint8Array;
  language: string;
  gender: string;
  reference_text: string;
  format_hint: string;
}

/** Encodable `StreamConfig`. */
export interface WireStreamConfig {
  language: string;
  sample_rate: number;
  model: string;
  partials: boolean;
  partial_window_ms: number;
  partial_stride_ms: number;
  include_word_timestamps: boolean;
  temperature: number;
  speech_context: boolean;
}

/** Encodable `StreamInput`: exactly one member is set. */
export interface WireStreamInput {
  config?: WireStreamConfig;
  audio?: { pcm16: Uint8Array; sample_rate: number };
  // eslint-disable-next-line id-denylist -- proto field name
  opus_frame?: { data: Uint8Array; sample_rate: number; channels: number };
  // eslint-disable-next-line id-denylist -- proto field name
  encoded_audio?: { data: Uint8Array; format: string };
  end_of_stream?: Record<string, never>;
}

/** Decoded `StreamTranscriptResult`. */
export interface WireStreamTranscript {
  text: string;
  is_partial: boolean;
  start_ms: number;
  end_ms: number;
  audio_duration_ms: number;
  processing_duration_ms: number;
  model: string;
  eou_probability?: number;
  words: WireWord[];
  segments: WireSegment[];
  speech_context: WireStruct | null;
}

/** Decoded `StreamOutput`: `msg` names the member that is set. */
export interface WireStreamOutput {
  msg?: "ready" | "speech_started" | "speech_stopped" | "transcript" | "error";
  speech_started?: { timestamp_ms: number };
  speech_stopped?: { timestamp_ms: number };
  transcript?: WireStreamTranscript;
  error?: { message: string };
}
