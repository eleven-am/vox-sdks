import { protocolError } from "../errors.js";
import { methods } from "../rpc.js";
import type { Transport } from "../transport.js";
import { longToNumber } from "../wire/fields.js";
import type { WireVoiceInfo } from "../wire/messages.js";
import type { CreatedVoice, CreateVoiceOptions, DeletedVoice, Voice } from "./types.js";

function decodeVoice(voice: WireVoiceInfo): Voice {
  return {
    id: voice.id,
    name: voice.name,
    language: voice.language,
    gender: voice.gender,
    description: voice.description,
    isCloned: voice.is_cloned,
    model: voice.model,
  };
}

/**
 * Lists voices with `SynthesisService.ListVoices`.
 *
 * @param transport - The Vox channel.
 * @param model - Restricts the list to one TTS model; omitted lists the default model's voices.
 * @returns The voices.
 * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
 */
export async function listVoices(transport: Transport, model?: string): Promise<Voice[]> {
  const response = await transport.unary(methods.listVoices, { model: model ?? "" });
  return response.voices.map(decodeVoice);
}

/**
 * Registers a cloned voice with `SynthesisService.CreateVoice`.
 *
 * @param transport - The Vox channel.
 * @param name - The voice name.
 * @param audio - A reference recording.
 * @param options - Language, gender, reference text and the recording's container format.
 * @returns The created voice and its creation time.
 * @throws {VoxError} `protocol` when Vox returns no voice; `token_unavailable`, `invalid_token`
 *   or `rpc` otherwise.
 */
export async function createVoice(
  transport: Transport,
  name: string,
  audio: Uint8Array,
  options: CreateVoiceOptions = {},
): Promise<CreatedVoice> {
  const response = await transport.unary(methods.createVoice, {
    name,
    audio,
    language: options.language ?? "",
    gender: options.gender ?? "",
    reference_text: options.referenceText ?? "",
    format_hint: options.formatHint ?? "",
  });
  if (response.voice === null) throw protocolError("CreateVoice returned no voice");
  return {
    voice: decodeVoice(response.voice),
    createdAt: longToNumber(response.created_at, "created_at"),
  };
}

/**
 * Deletes a voice with `SynthesisService.DeleteVoice`.
 *
 * @param transport - The Vox channel.
 * @param id - The voice ID.
 * @returns Whether Vox deleted it.
 * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
 */
export async function deleteVoice(transport: Transport, id: string): Promise<DeletedVoice> {
  const response = await transport.unary(methods.deleteVoice, { id });
  return { id: response.id, deleted: response.deleted };
}
