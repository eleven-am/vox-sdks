import { opusFormat } from "../opus-frame.js";
import { configuredSampleRate, pcmSampleRate } from "../sample-rate.js";
import type { WaitOptions } from "../await-event.js";
import type { DuplexCall } from "../duplex.js";
import { rejectedError } from "../errors.js";
import type { EventStream } from "../event-stream.js";
import { openWithHandshake } from "../open-stream.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { decodeOptionalSpeechContext } from "../speech-context.js";
import { optionalField, requiredPayload } from "../wire/fields.js";
import type { WireStreamInput, WireStreamOutput, WireStreamTranscript } from "../wire/messages.js";
import { decodeSegment, decodeWord } from "./decode.js";
import type { StreamConfig, TranscriptionEvent } from "./types.js";

const DEFAULT_READY_TIMEOUT_MS = 10_000;

type StreamCall = DuplexCall<WireStreamInput, WireStreamOutput>;

/** The sending half of a live transcription stream. */
export class TranscriptionInput {
  readonly #call: StreamCall;

  /**
   * Wraps an opened stream. Use {@link streamTranscription} to open one.
   *
   * @param call - The opened duplex call.
   */
  constructor(call: StreamCall) {
    this.#call = call;
  }

  /**
   * Sends PCM16 audio.
   *
   * @param pcm16 - Little-endian 16-bit mono PCM.
   * @param sampleRate - Overrides the configured rate (8000 to 48000 Hz) for this frame.
   * @throws {RangeError} When `sampleRate` is not an integer from 8000 to 48000.
   * @throws {VoxError} `closed` when the stream has ended or finished.
   * @returns Resolves when the transport has accepted the frame.
   */
  async sendPcm(pcm16: Uint8Array, sampleRate?: number): Promise<void> {
    await this.#call.write({ audio: { pcm16, sample_rate: pcmSampleRate(sampleRate) } });
  }

  /**
   * Sends one Opus frame.
   *
   * @param packet - The Opus packet.
   * @param sampleRate - The decoded sample rate; 0 means 48000.
   * @param channels - The channel count; 0 means mono.
   * @throws {RangeError} When the packet, rate or channel count is one Vox rejects (see
   *   {@link opusFormat}).
   * @throws {VoxError} `closed` when the stream has ended or finished.
   * @returns Resolves when the transport has accepted the frame.
   */
  async sendOpus(packet: Uint8Array, sampleRate: number, channels: number): Promise<void> {
    const format = opusFormat(packet, sampleRate, channels);
    await this.#call.write({
      // eslint-disable-next-line id-denylist -- proto field name
      opus_frame: { data: packet, sample_rate: format.sampleRate, channels: format.channels },
    });
  }

  /**
   * Sends audio in a container format Vox decodes.
   *
   * @param bytes - The encoded bytes.
   * @param format - The container format name.
   * @throws {VoxError} `closed` when the stream has ended or finished.
   * @returns Resolves when the transport has accepted the frame.
   */
  sendEncoded(bytes: Uint8Array, format: string): Promise<void> {
    // eslint-disable-next-line id-denylist -- proto field name
    return this.#call.write({ encoded_audio: { data: bytes, format } });
  }

  /**
   * Sends EndOfStream and half-closes, so Vox flushes the last transcript and
   * ends the stream. Drain the events until they end.
   *
   * @throws {VoxError} `closed` when the stream has already ended.
   */
  async finish(): Promise<void> {
    await this.#call.write({ end_of_stream: {} });
    this.#call.halfClose();
  }
}

/** An opened live transcription: audio in, events out. */
export class StreamingTranscription {
  /** Where audio is sent. */
  readonly input: TranscriptionInput;
  readonly #call: StreamCall;
  readonly #events: EventStream<TranscriptionEvent>;

  /**
   * Wraps an opened stream. Use {@link streamTranscription} to open one.
   *
   * @param call - The opened duplex call.
   * @param events - The stream its messages are pushed into.
   */
  constructor(call: StreamCall, events: EventStream<TranscriptionEvent>) {
    this.input = new TranscriptionInput(call);
    this.#call = call;
    this.#events = events;
  }

  /**
   * The ordered events. It can be iterated once; it ends when Vox ends the
   * stream. When 4,096 events wait unconsumed the stream ends with `closed`.
   *
   * @returns The event stream.
   */
  events(): AsyncIterable<TranscriptionEvent> {
    return this.#events;
  }

  /** Abandons the stream without waiting for Vox; the events end. Safe to call again. */
  cancel(): void {
    this.#call.cancel();
  }
}

function decodeOutput(output: WireStreamOutput): TranscriptionEvent | undefined {
  switch (output.msg) {
    case "speech_started":
      return {
        type: "speech_started",
        ms: requiredPayload(output.speech_started, "speech_started").timestamp_ms,
      };
    case "speech_stopped":
      return {
        type: "speech_stopped",
        ms: requiredPayload(output.speech_stopped, "speech_stopped").timestamp_ms,
      };
    case "error":
      return { type: "error", message: requiredPayload(output.error, "error").message };
    case "transcript":
      return decodeTranscript(requiredPayload(output.transcript, "transcript"));
    default:
      return undefined;
  }
}

function decodeTranscript(transcript: WireStreamTranscript): TranscriptionEvent {
  if (transcript.is_partial) {
    return {
      type: "partial",
      text: transcript.text,
      startMs: transcript.start_ms,
      endMs: transcript.end_ms,
    };
  }
  return {
    type: "final",
    text: transcript.text,
    startMs: transcript.start_ms,
    endMs: transcript.end_ms,
    audioDurationMs: transcript.audio_duration_ms,
    processingDurationMs: transcript.processing_duration_ms,
    model: transcript.model,
    ...optionalField("eouProbability", transcript.eou_probability),
    words: transcript.words.map(decodeWord),
    segments: transcript.segments.map(decodeSegment),
    ...optionalField("speechContext", decodeOptionalSpeechContext(transcript.speech_context)),
  };
}

function acceptReady(output: WireStreamOutput): true | undefined {
  if (output.msg === "ready") return true;
  if (output.msg !== "error") return undefined;
  const { message } = requiredPayload(output.error, "error");
  throw rejectedError({ unknown: "stream_open_failed" }, message, false);
}

/**
 * Opens `StreamingService.StreamTranscribe`: sends the config first and waits
 * for `ready`.
 *
 * @param transport - The Vox channel.
 * @param config - Stream settings; omitted fields keep Vox's defaults.
 * @param options - `timeoutMs`: how long to wait for `ready` (default 10000).
 * @returns The input and the events.
 * @throws {RangeError} When `config.sampleRate` is not an integer from 8000 to 48000.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout` ("stream ready"),
 *   `closed`, or `rejected` when Vox cannot open the stream (for example an unknown model).
 */
export async function streamTranscription(
  transport: Transport,
  config: StreamConfig,
  options: WaitOptions = {},
): Promise<StreamingTranscription> {
  const opened = await openWithHandshake(transport, {
    method: methods.streamTranscribe,
    first: {
      config: {
        language: config.language ?? "",
        sample_rate: configuredSampleRate(config.sampleRate),
        model: config.model ?? "",
        partials: config.partials ?? false,
        partial_window_ms: config.partialWindowMs ?? 0,
        partial_stride_ms: config.partialStrideMs ?? 0,
        include_word_timestamps: config.includeWordTimestamps ?? false,
        temperature: 0,
        speech_context: config.speechContext ?? false,
      },
    },
    accept: acceptReady,
    decode: decodeOutput,
    wait: { timeoutMs: options.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS, what: "stream ready" },
  });
  return new StreamingTranscription(opened.call, opened.events);
}
