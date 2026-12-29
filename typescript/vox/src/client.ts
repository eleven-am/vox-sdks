import type { TokenSource } from "./auth.js";
import type { WaitOptions } from "./await-event.js";
import { converse, type Conversation } from "./conversation/converse.js";
import type { SessionConfig } from "./conversation/commands.js";
import {
  health,
  listModels,
  showModel,
  type Health,
  type ModelDetails,
  type ModelInfo,
} from "./models.js";
import {
  createRtcSession,
  type CreateRtcSessionOptions,
  type RtcBootstrap,
} from "./rtc/bootstrap.js";
import { attachRtc, type RtcCall } from "./rtc/call.js";
import {
  synthesize,
  synthesizeAll,
  synthesizeEncoded,
  synthesizeFile,
} from "./speech/synthesize.js";
import type {
  AudioChunk,
  EncodedChunk,
  EncodedFormat,
  CreatedVoice,
  CreateVoiceOptions,
  DeletedVoice,
  SynthesizedAudio,
  SynthesizeOptions,
  Voice,
} from "./speech/types.js";
import { createVoice, deleteVoice, listVoices } from "./speech/voices.js";
import { streamTranscription, type StreamingTranscription } from "./transcription/stream.js";
import { transcribe } from "./transcription/transcribe.js";
import type { StreamConfig, TranscribeOptions, Transcript } from "./transcription/types.js";
import { Transport } from "./transport.js";

/** Where Vox is and how the SDK signs in. */
export interface ClientOptions {
  /**
   * The Vox endpoint: `https://vox.horus.maix.ovh`, or `http://127.0.0.1:9090`
   * for an open loopback Vox. `https` uses TLS with the system roots; plaintext
   * is allowed only for `http`.
   */
  readonly endpoint: string;
  /**
   * Returns a raw ISIS access token. Called before every RPC and stream open;
   * the caller owns caching and refresh. May be omitted only for an open
   * loopback Vox, in which case no authorization is sent. The SDK reads no
   * environment variables.
   */
  readonly tokenSource?: TokenSource;
  /**
   * The deadline of every unary RPC, in milliseconds. Defaults to 120000; raise
   * it for transcribing long recordings.
   */
  readonly requestTimeoutMs?: number;
}

/**
 * The entry point to Vox over gRPC: transcription, speech, voices, models,
 * health, PCM conversations and WebRTC call control.
 */
export class Client {
  readonly #transport: Transport;

  /**
   * Creates a client. The channel connects lazily.
   *
   * @param options - The endpoint and token source.
   * @throws {TypeError} When the endpoint is malformed, or lacks a token source and is not loopback.
   * @throws {RangeError} When `requestTimeoutMs` is not a positive finite number.
   */
  constructor(options: ClientOptions) {
    this.#transport = new Transport(options);
  }

  /**
   * Transcribes a recording.
   *
   * @param audio - The encoded recording, at most 64 MiB.
   * @param options - Model, language, word timestamps, container hint and speech context.
   * @returns The transcript.
   * @throws {RangeError} Over 64 MiB.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  transcribe(audio: Uint8Array, options?: TranscribeOptions): Promise<Transcript> {
    return transcribe(this.#transport, audio, options);
  }

  /**
   * Opens a live transcription stream and waits for Vox to be ready.
   *
   * @param config - Stream settings.
   * @param options - `timeoutMs`: how long to wait for `ready` (default 10000).
   * @returns The input, the events and a way to cancel.
   * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout`, `closed` or
   *   `rejected` when Vox cannot open the stream.
   */
  streamTranscription(
    config: StreamConfig = {},
    options?: WaitOptions,
  ): Promise<StreamingTranscription> {
    return streamTranscription(this.#transport, config, options);
  }

  /**
   * Stream MP3 or Ogg Opus bytes, checking every format echo.
   *
   * @param text - The text to speak.
   * @param format - The requested encoding.
   * @param options - As for PCM synthesis.
   * @returns A stream that marks the final chunk after successful trailers.
   * @throws {TypeError} For an unsupported format.
   * @throws {VoxError} On RPC failure or a malformed reply.
   */
  synthesizeEncoded(
    text: string,
    format: EncodedFormat,
    options?: SynthesizeOptions,
  ): AsyncGenerator<EncodedChunk, void> {
    return synthesizeEncoded(this.#transport, text, format, options);
  }

  /**
   * Collect one complete file.
   *
   * @param text - The text to speak.
   * @param format - The requested encoding.
   * @param options - As for PCM synthesis.
   * @returns The encoded bytes in order.
   * @throws {TypeError} For an unsupported format.
   * @throws {VoxError} On failure, including a late RPC error.
   */
  synthesizeFile(
    text: string,
    format: EncodedFormat,
    options?: SynthesizeOptions,
  ): Promise<Uint8Array> {
    return synthesizeFile(this.#transport, text, format, options);
  }

  /**
   * Synthesizes speech as a stream of PCM chunks.
   *
   * @param text - The text to speak.
   * @param options - Model, voice, language, speed and parameters.
   * @returns The chunks, in order; the call opens when iteration starts.
   * @throws {VoxError} Raised while iterating: `token_unavailable`, `invalid_token` or `rpc`.
   */
  synthesize(text: string, options?: SynthesizeOptions): AsyncGenerator<AudioChunk> {
    return synthesize(this.#transport, text, options);
  }

  /**
   * Synthesizes speech and collects it into one PCM buffer.
   *
   * @param text - The text to speak.
   * @param options - As {@link Client.synthesize}.
   * @returns The PCM and its sample rate.
   * @throws {VoxError} `protocol`, `token_unavailable`, `invalid_token` or `rpc`.
   */
  synthesizeAll(text: string, options?: SynthesizeOptions): Promise<SynthesizedAudio> {
    return synthesizeAll(this.#transport, text, options);
  }

  /**
   * Lists voices.
   *
   * @param model - Restricts the list to one TTS model.
   * @returns The voices.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  listVoices(model?: string): Promise<Voice[]> {
    return listVoices(this.#transport, model);
  }

  /**
   * Registers a cloned voice.
   *
   * @param name - The voice name.
   * @param audio - A reference recording.
   * @param options - Language, gender, reference text and container format.
   * @returns The created voice.
   * @throws {VoxError} `protocol`, `token_unavailable`, `invalid_token` or `rpc`.
   */
  createVoice(
    name: string,
    audio: Uint8Array,
    options?: CreateVoiceOptions,
  ): Promise<CreatedVoice> {
    return createVoice(this.#transport, name, audio, options);
  }

  /**
   * Deletes a voice.
   *
   * @param id - The voice ID.
   * @returns Whether Vox deleted it.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  deleteVoice(id: string): Promise<DeletedVoice> {
    return deleteVoice(this.#transport, id);
  }

  /**
   * Lists installed models.
   *
   * @returns The models.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  listModels(): Promise<ModelInfo[]> {
    return listModels(this.#transport);
  }

  /**
   * Shows one model.
   *
   * @param name - The model name.
   * @returns Its configuration and layers.
   * @throws {VoxError} `rpc` (NOT_FOUND), `token_unavailable` or `invalid_token`.
   */
  showModel(name: string): Promise<ModelDetails> {
    return showModel(this.#transport, name);
  }

  /**
   * Checks Vox's health.
   *
   * @returns The status.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  health(): Promise<Health> {
    return health(this.#transport);
  }

  /**
   * Starts a PCM voice conversation and waits for `session_created`.
   *
   * @param config - Session settings.
   * @param options - `timeoutMs`: how long to wait for `session_created` (default 5000).
   * @returns The conversation handle.
   * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout`, `closed`, or
   *   `rejected` when Vox refuses the session settings (for example an unknown model).
   */
  converse(config: SessionConfig = {}, options?: WaitOptions): Promise<Conversation> {
    return converse(this.#transport, config, options);
  }

  /**
   * Creates a Vox-hosted WebRTC session owned by this caller.
   *
   * @param options - Whether browser data-channel events reach the backend.
   * @returns The session ID, expiry, attach window and ICE servers.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  createRtcSession(options?: CreateRtcSessionOptions): Promise<RtcBootstrap> {
    return createRtcSession(this.#transport, options);
  }

  /**
   * Attaches this caller's control stream to a session it created.
   *
   * @param sessionId - The session ID from {@link Client.createRtcSession}.
   * @param options - `timeoutMs`: how long to wait for `attached` (default 10000).
   * @returns The call handle.
   * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout`, `closed` or `rejected`.
   */
  attachRtc(sessionId: string, options?: WaitOptions): Promise<RtcCall> {
    return attachRtc(this.#transport, sessionId, options);
  }

  /**
   * Cancels every open call, including conversations, RTC calls and streams, and
   * closes the channel. Their events end, and every later call fails with `closed`.
   */
  close(): void {
    this.#transport.close();
  }
}
