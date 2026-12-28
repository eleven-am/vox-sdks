import type { DuplexCall } from "../duplex.js";
import { protocolError } from "../errors.js";
import type { EventStream } from "../event-stream.js";
import { openWithHandshake } from "../open-stream.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { decodeOptionalSpeechContext, decodeSegment, decodeWord } from "../wire/fields.js";
import type { WireStreamInput, WireStreamOutput } from "../wire/messages.js";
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
   * @throws {VoxError} `closed` when the stream has ended or finished.
   * @returns Resolves when the transport has accepted the frame.
   */
  sendPcm(pcm16: Uint8Array, sampleRate?: number): Promise<void> {
    return this.#call.write({ audio: { pcm16, sample_rate: sampleRate ?? 0 } });
  }

  /**
   * Sends one Opus frame.
   *
   * @param packet - The Opus packet.
   * @param sampleRate - The decoded sample rate.
   * @param channels - The channel count.
   * @throws {VoxError} `closed` when the stream has ended or finished.
   * @returns Resolves when the transport has accepted the frame.
   */
  sendOpus(packet: Uint8Array, sampleRate: number, channels: number): Promise<void> {
    // eslint-disable-next-line id-denylist -- proto field name
    return this.#call.write({ opus_frame: { data: packet, sample_rate: sampleRate, channels } });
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
export interface StreamingTranscription {
  readonly input: TranscriptionInput;
  /** The ordered events; iterable once; ends when Vox ends the stream. */
  readonly events: AsyncIterable<TranscriptionEvent>;
}

function decodeOutput(output: WireStreamOutput): TranscriptionEvent {
  switch (output.msg) {
    case "speech_started":
      return { type: "speech_started", ms: output.speech_started?.timestamp_ms ?? 0 };
    case "speech_stopped":
      return { type: "speech_stopped", ms: output.speech_stopped?.timestamp_ms ?? 0 };
    case "error":
      return { type: "error", message: output.error?.message ?? "" };
    case "transcript":
      return decodeTranscript(output);
    default:
      throw protocolError("Vox sent an unexpected stream message");
  }
}

function decodeTranscript(output: WireStreamOutput): TranscriptionEvent {
  const transcript = output.transcript;
  if (transcript === undefined) throw protocolError("Vox sent an empty transcript message");
  if (transcript.is_partial) {
    return {
      type: "partial",
      text: transcript.text,
      startMs: transcript.start_ms,
      endMs: transcript.end_ms,
    };
  }
  const speechContext = decodeOptionalSpeechContext(transcript.speech_context);
  return {
    type: "final",
    text: transcript.text,
    startMs: transcript.start_ms,
    endMs: transcript.end_ms,
    audioDurationMs: transcript.audio_duration_ms,
    processingDurationMs: transcript.processing_duration_ms,
    model: transcript.model,
    ...(transcript.eou_probability === undefined
      ? {}
      : { eouProbability: transcript.eou_probability }),
    words: transcript.words.map(decodeWord),
    segments: transcript.segments.map(decodeSegment),
    ...(speechContext === undefined ? {} : { speechContext }),
  };
}

function acceptReady(output: WireStreamOutput): true {
  if (output.msg === "ready") return true;
  throw protocolError("Vox sent something other than ready before the stream was configured");
}

/**
 * Opens `StreamingService.StreamTranscribe`: sends the config first and waits
 * for `ready`.
 *
 * @param transport - The Vox channel.
 * @param config - Stream settings; omitted fields keep Vox's defaults.
 * @param timeoutMs - How long to wait for `ready`.
 * @returns The input and the events.
 * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc`, `timeout` ("stream ready"),
 *   `closed` or `protocol`.
 */
export async function streamTranscription(
  transport: Transport,
  config: StreamConfig,
  timeoutMs: number = DEFAULT_READY_TIMEOUT_MS,
): Promise<StreamingTranscription> {
  const opened = await openWithHandshake(transport, {
    method: methods.streamTranscribe,
    first: {
      config: {
        language: config.language ?? "",
        sample_rate: config.sampleRate ?? 0,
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
    wait: { timeoutMs, what: "stream ready" },
  });
  const events: EventStream<TranscriptionEvent> = opened.events;
  return { input: new TranscriptionInput(opened.call), events };
}
