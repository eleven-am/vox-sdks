import { protocolError } from "../errors.js";
import { jsonToStruct } from "../json.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { float32ToPcm16 } from "./pcm.js";
import {
  EncodedFormat,
  type EncodedChunk,
  type AudioChunk,
  type SynthesizedAudio,
  type SynthesizeOptions,
} from "./types.js";
import { optionalField } from "../wire/fields.js";

function speechRequest(text: string, options: SynthesizeOptions) {
  return {
    model: options.model ?? "",
    input: text,
    voice: options.voice ?? "",
    speed: options.speed ?? 0,
    language: options.language ?? "",
    ...optionalField("params", options.params && jsonToStruct(options.params)),
  };
}

/**
 * Synthesizes speech with `SynthesisService.Synthesize`.
 *
 * Vox sends float32 samples; each chunk is converted to PCM16 before it is yielded. The call
 * opens when iteration starts and is cancelled if the consumer stops early.
 *
 * @param transport - The Vox channel.
 * @param text - The text to speak.
 * @param options - Model, voice, language, speed and model-specific parameters.
 * @yields The audio chunks, in order.
 * @throws {VoxError} `protocol` for a chunk that is not whole float32 samples;
 *   `token_unavailable`, `invalid_token` or `rpc`, raised while iterating.
 */
export async function* synthesize(
  transport: Transport,
  text: string,
  options: SynthesizeOptions = {},
): AsyncGenerator<AudioChunk> {
  const request = speechRequest(text, options);
  for await (const chunk of transport.serverStream(methods.synthesize, request)) {
    yield {
      pcm16: float32ToPcm16(chunk.audio),
      sampleRate: chunk.sample_rate,
      isFinal: chunk.is_final,
    };
  }
}

/**
 * Synthesizes speech and collects every chunk into one PCM buffer.
 *
 * @param transport - The Vox channel.
 * @param text - The text to speak.
 * @param options - As {@link synthesize}.
 * @returns The concatenated PCM and its sample rate.
 * @throws {VoxError} `protocol` when Vox sends no audio or changes the sample rate mid-stream;
 *   `token_unavailable`, `invalid_token` or `rpc` otherwise.
 */
export async function synthesizeAll(
  transport: Transport,
  text: string,
  options: SynthesizeOptions = {},
): Promise<SynthesizedAudio> {
  const parts: Uint8Array[] = [];
  let sampleRate: number | undefined;
  for await (const chunk of synthesize(transport, text, options)) {
    if (sampleRate !== undefined && sampleRate !== chunk.sampleRate) {
      throw protocolError(
        `sample rate changed mid-stream from ${sampleRate} to ${chunk.sampleRate}`,
      );
    }
    sampleRate = chunk.sampleRate;
    parts.push(chunk.pcm16);
  }
  if (sampleRate === undefined) throw protocolError("Vox sent no audio");
  return { pcm16: Buffer.concat(parts), sampleRate };
}

/**
 * Return compressed chunks after validating the requested encoding.
 *
 * @param transport - The Vox channel.
 * @param text - Text to speak.
 * @param format - The expected wire format.
 * @param options - Speech settings.
 * @yields Bytes in stream order, with the final chunk held until successful completion.
 * @throws {TypeError} For an unsupported format.
 * @throws {VoxError} On an invalid stream or RPC failure.
 */
export async function* synthesizeEncoded(
  transport: Transport,
  text: string,
  format: EncodedFormat,
  options: SynthesizeOptions = {},
): AsyncGenerator<EncodedChunk, void> {
  if (!Object.values(EncodedFormat).includes(format)) throw new TypeError("expected MP3 or OPUS");
  const request = { ...speechRequest(text, options), format };
  let last: EncodedChunk | undefined;
  for await (const chunk of transport.serverStream(methods.synthesize, request)) {
    if (last) throw protocolError("audio after final chunk");
    if (chunk.format !== request.format) throw protocolError("unexpected speech format");
    const encoded = {
      // eslint-disable-next-line id-denylist -- proto field name
      data: chunk.audio,
      sampleRate: chunk.sample_rate,
      isFinal: chunk.is_final,
    };
    if (chunk.is_final) last = encoded;
    else yield encoded;
  }
  if (!last) throw protocolError("missing final audio chunk");
  yield last;
}

/**
 * Collect a complete encoded file after successful trailers.
 *
 * @param transport - The Vox channel.
 * @param text - Text to speak.
 * @param format - The requested encoding.
 * @param options - Speech settings.
 * @returns The encoded bytes in order.
 * @throws {TypeError} For an unsupported format.
 * @throws {VoxError} On an invalid stream or RPC failure.
 */
export async function synthesizeFile(
  transport: Transport,
  text: string,
  format: EncodedFormat,
  options: SynthesizeOptions = {},
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of synthesizeEncoded(transport, text, format, options))
    parts.push(chunk.data);
  return Buffer.concat(parts);
}
