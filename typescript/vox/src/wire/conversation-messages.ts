import type { WireStruct } from "../json.js";
import type { WireWord } from "./messages.js";

/** Decoded or encodable `ConversationResponseOutput`. */
export interface WireResponseOutput {
  model?: string;
  voice?: string;
  language?: string;
  speed?: number;
  params?: WireStruct | null;
}

/** Encodable `ConversationSessionUpdate`. */
export interface WireSessionUpdate {
  stt_model: string;
  tts_model: string;
  voice: string;
  language: string;
  sample_rate: number;
  turn_profile: string;
  include_word_timestamps: boolean;
  speech_context: boolean;
  turn_previews: boolean;
}

/** Encodable commands shared by `ConverseClientMessage` and `RtcControlClientMessage`. */
export interface WireSharedCommand {
  session_update?: WireSessionUpdate;
  response_start?: {
    allow_interruptions?: boolean;
    generation_id: string;
    output?: WireResponseOutput;
    supersedes_generation_id: string;
  };
  response_delta?: { delta: string; generation_id: string };
  response_commit?: { generation_id: string };
  response_cancel?: { generation_id: string };
}

/** Encodable `ConverseClientMessage`. */
export interface WireConverseClientMessage extends WireSharedCommand {
  audio_append?: { pcm16: Uint8Array; sample_rate: number };
}

/** Encodable `RtcControlClientMessage`. */
export interface WireRtcClientMessage extends WireSharedCommand {
  attach?: { session_id: string };
  client_event?: { event: string; payload_json: string };
  offer?: { offer: { type: string; sdp: string }; restart: boolean; generation?: number };
  candidate?: WireIceCandidate & { generation?: number };
  candidates_complete?: { generation?: number };
  close?: { reason: string };
}

/** Decoded or encodable `RtcIceCandidate`, without its generation, which differs by direction. */
export interface WireIceCandidate {
  candidate: string;
  sdp_mid?: string;
  sdp_m_line_index?: number;
  username_fragment?: string;
}

/** Decoded payloads of `ConverseServerMessage`, keyed by oneof member name. */
export interface WireServerPayloads {
  session_created: {
    turn_profile: string;
    turn_previews: boolean;
    turn_detector: string;
    stt_model: string;
    tts_model: string;
    voice: string;
    language: string;
    sample_rate: number;
    vad_backend: string;
    policy?: {
      allow_interrupt_while_speaking?: boolean | null;
      partial_interrupts?: boolean | null;
    } | null;
  };
  speech_started: { timestamp_ms: number };
  speech_stopped: { timestamp_ms: number };
  transcript_delta: { delta: string; start_ms: number; end_ms: number };
  transcript_done: {
    transcript: string;
    language: string;
    start_ms: number;
    end_ms: number;
    eou_probability?: number;
    words: WireWord[];
    speech_context: WireStruct | null;
    preview_id?: string;
  };
  turn_preview: { preview_id: string; transcript: string; start_ms: number; end_ms: number };
  turn_preview_revoked: { preview_id: string };
  turn_eou_predicted: {
    probability: number;
    threshold: number;
    decision: string;
    action: string;
    delay_ms: number;
    turn_detector: string;
    start_ms: number;
    end_ms: number;
  };
  state_changed: { state: string; previous_state: string };
  response_created: {
    response_id: string;
    generation_id: string;
    output: WireResponseOutput | null;
    supersedes_generation_id: string;
  };
  response_committed: { response_id: string; generation_id: string };
  audio_delta: { audio: Uint8Array; sample_rate: number; response_id: string; sequence: number };
  audio_clear: {
    response_id: string;
    generation_id: string;
    reason: string;
    superseded_by_generation_id: string;
  };
  audio_suspend: { response_id: string; candidate_id: string; generation_id: string };
  audio_resume: { response_id: string; candidate_id: string; generation_id: string };
  interruption_detected: {
    response_id: string;
    vad_active_ms: number;
    partial_transcript: string;
    generation_id: string;
  };
  interruption_false_positive: {
    response_id: string;
    vad_active_ms: number;
    partial_transcript: string;
    reason: string;
    generation_id: string;
  };
  response_cancelled: {
    response_id: string;
    generation_id: string;
    reason: string;
    superseded_by_generation_id: string;
  };
  response_spoken_text: {
    response_id: string;
    generation_id: string;
    spoken_text: string;
    partial_status: string;
    played_audio_ms: number;
  };
  response_done: { response_id: string; generation_id: string };
  error: { message: string; code: string; recoverable: boolean; generation_id: string };
}

/** The member names of `ConverseServerMessage`. */
export type WireServerKey = keyof WireServerPayloads;

/** Decoded `ConverseServerMessage`. */
export type WireConverseServerMessage = { msg?: WireServerKey } & Partial<WireServerPayloads>;

/** Decoded `RtcControlServerMessage`. */
export interface WireRtcServerMessage {
  msg?:
    | "attached"
    | "answer"
    | "candidate"
    | "candidates_complete"
    | "conversation"
    | "error"
    | "closed"
    | "browser_event"
    | "event";
  attached?: { session_id: string; provider: string };
  answer?: {
    session_id: string;
    answer: { type: string; sdp: string } | null;
    generation?: string;
  };
  candidate?: WireIceCandidate & { generation?: string };
  candidates_complete?: { generation?: string };
  conversation?: WireConverseServerMessage;
  error?: {
    message: string;
    code: string;
    recoverable: boolean;
    generation_id: string;
    generation?: string;
  };
  closed?: { session_id: string; reason: string };
  browser_event?: { event: string; payload_json: string };
  event?: { type: string; payload_json: string };
}

/** Decoded `RtcSessionBootstrap`. */
export interface WireRtcBootstrap {
  session_id: string;
  expires_at: string;
  attach_ttl_seconds: number;
  ice_servers: { urls: string[]; username: string; credential: string }[];
}
