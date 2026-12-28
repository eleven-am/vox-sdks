import { protocolError } from "../errors.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { decodeOptionalSpeechContext } from "../speech-context.js";
import { optionalField } from "../wire/fields.js";
import { decodeSegment } from "./decode.js";
import type { TranscribeOptions, Transcript } from "./types.js";

const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/**
 * Transcribes a recording with `TranscriptionService.Transcribe`.
 *
 * @param transport - The Vox channel.
 * @param audio - The encoded recording, at most 64 MiB.
 * @param options - Model, language, word timestamps, container hint and speech context.
 * @returns The transcript; Vox's retired `entities` and `topics` are left out.
 * @throws {VoxError} `protocol` when the audio exceeds 64 MiB (use the HTTP route instead);
 *   `token_unavailable`, `invalid_token` or `rpc` otherwise.
 */
export async function transcribe(
  transport: Transport,
  audio: Uint8Array,
  options: TranscribeOptions = {},
): Promise<Transcript> {
  if (audio.byteLength > MAX_AUDIO_BYTES) {
    throw protocolError(
      `audio is ${audio.byteLength} bytes; gRPC accepts at most 64 MiB, use the HTTP route for larger recordings`,
    );
  }
  const wire = await transport.unary(methods.transcribe, {
    audio,
    model: options.model ?? "",
    language: options.language ?? "",
    word_timestamps: options.wordTimestamps ?? false,
    format_hint: options.formatHint ?? "",
    speech_context: options.speechContext ?? false,
  });
  const speechContext = decodeOptionalSpeechContext(wire.speech_context);
  return {
    model: wire.model,
    text: wire.text,
    language: wire.language,
    durationMs: wire.duration_ms,
    processingMs: wire.processing_ms,
    segments: wire.segments.map(decodeSegment),
    ...optionalField("speechContext", speechContext),
  };
}
