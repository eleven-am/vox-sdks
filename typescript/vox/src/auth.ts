import { Metadata } from "@grpc/grpc-js";
import { VoxError } from "./errors.js";

/**
 * Supplies a raw ISIS access token.
 *
 * The SDK calls it before every RPC and every stream open and never caches the
 * result; the caller owns caching and refresh. A rejection is reported as a
 * `token_unavailable` error carrying the rejection as its cause.
 */
export type TokenSource = () => Promise<string>;

const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * Checks that a token is non-empty visible ASCII.
 *
 * @param token - The value a token source returned.
 * @returns The same token.
 * @throws {VoxError} `invalid_token` when the value is not a non-empty visible-ASCII string.
 */
function validateToken(token: unknown): string {
  if (typeof token !== "string" || !VISIBLE_ASCII.test(token)) {
    throw new VoxError({ kind: "invalid_token" });
  }
  return token;
}

/**
 * Builds the per-call metadata, asking the token source for a fresh token.
 *
 * @param source - The caller's token source, or undefined for an open loopback Vox.
 * @returns Metadata with `authorization: Bearer <token>`, or empty metadata without a source.
 * @throws {VoxError} `token_unavailable` when the source fails; `invalid_token` when its token is malformed.
 */
export async function callMetadata(source: TokenSource | undefined): Promise<Metadata> {
  const metadata = new Metadata();
  if (source === undefined) return metadata;
  let token: unknown;
  try {
    token = await source();
  } catch (cause) {
    throw new VoxError({ kind: "token_unavailable", cause });
  }
  metadata.set("authorization", `Bearer ${validateToken(token)}`);
  return metadata;
}
