import { methods } from "./rpc.js";
import type { Transport } from "./transport.js";
import { longToNumber } from "./wire/fields.js";
import { optionalField } from "./wire/fields.js";

/** Vox's health report. */
export interface Health {
  readonly status: string;
  readonly detail?: string;
}

/** An installed model. */
export interface ModelInfo {
  readonly name: string;
  readonly type: string;
  readonly format: string;
  readonly architecture: string;
  readonly sizeBytes: number;
  readonly description: string;
}

/** One file layer of a model. */
export interface ModelLayer {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
  readonly filename: string;
}

/** A model's configuration and layers. */
export interface ModelDetails {
  readonly name: string;
  readonly config: Readonly<Record<string, string>>;
  readonly layers: readonly ModelLayer[];
}

/**
 * Checks Vox's health with `HealthService.Health`.
 *
 * @param transport - The Vox channel.
 * @returns The status and optional detail.
 * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
 */
export async function health(transport: Transport): Promise<Health> {
  const response = await transport.unary(methods.health, {});
  return {
    status: response.status,
    ...optionalField("detail", response.detail),
  };
}

/**
 * Lists installed models with `ModelService.List`.
 *
 * @param transport - The Vox channel.
 * @returns The models.
 * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
 */
export async function listModels(transport: Transport): Promise<ModelInfo[]> {
  const response = await transport.unary(methods.listModels, {});
  return response.models.map((model) => ({
    name: model.name,
    type: model.type,
    format: model.format,
    architecture: model.architecture,
    sizeBytes: longToNumber(model.size_bytes, "size_bytes"),
    description: model.description,
  }));
}

/**
 * Shows one model with `ModelService.Show`.
 *
 * @param transport - The Vox channel.
 * @param name - The model name.
 * @returns The configuration and layers.
 * @throws {VoxError} `rpc` with `NOT_FOUND` when the model is absent; `token_unavailable` or `invalid_token`.
 */
export async function showModel(transport: Transport, name: string): Promise<ModelDetails> {
  const response = await transport.unary(methods.showModel, { name });
  return {
    name: response.name,
    config: response.config,
    layers: response.layers.map((layer) => ({
      mediaType: layer.media_type,
      digest: layer.digest,
      size: longToNumber(layer.size, "size"),
      filename: layer.filename,
    })),
  };
}
