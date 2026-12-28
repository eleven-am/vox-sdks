import type { ErrorCode } from "./conversation/events.js";
import { valueText } from "./known-value.js";

/** Why a Vox operation failed. The `kind` field discriminates the cases. */
export type VoxErrorDetail =
  | { readonly kind: "token_unavailable"; readonly cause: unknown }
  | { readonly kind: "invalid_token" }
  | { readonly kind: "rpc"; readonly code: number; readonly message: string }
  | { readonly kind: "closed"; readonly reason?: string }
  | { readonly kind: "timeout"; readonly what: string; readonly generationId?: string }
  | { readonly kind: "protocol"; readonly detail: string }
  | {
      readonly kind: "rejected";
      readonly code: ErrorCode;
      readonly message: string;
      readonly recoverable: boolean;
    };

function describe(detail: VoxErrorDetail): string {
  switch (detail.kind) {
    case "token_unavailable":
      return "the access-token source failed";
    case "invalid_token":
      return "the access token is empty or contains characters other than visible ASCII";
    case "rpc":
      return `rpc failed with gRPC status ${detail.code}: ${detail.message}`;
    case "closed":
      return detail.reason === undefined
        ? "the stream or session has ended"
        : `the stream or session has ended: ${detail.reason}`;
    case "timeout":
      return `timed out waiting for ${detail.what}`;
    case "protocol":
      return `protocol violation: ${detail.detail}`;
    case "rejected":
      return `Vox refused the request (${valueText(detail.code)}): ${detail.message}`;
  }
}

/**
 * The error type for every failure of a call to Vox or its stream. A caller's own
 * mistake, such as a bad endpoint, an empty ID or an invalid argument, is a
 * native `TypeError` or `RangeError` instead.
 *
 * Inspect `detail.kind` to branch on the case. Messages never contain access
 * tokens. A `token_unavailable` error carries the token source's own failure in
 * `cause`. In-call conversation errors are events, not VoxError instances.
 */
export class VoxError extends Error {
  /** The typed case and its fields. */
  readonly detail: VoxErrorDetail;

  /**
   * Builds an error for one case.
   *
   * @param detail - The case and its fields.
   */
  constructor(detail: VoxErrorDetail) {
    super(
      describe(detail),
      detail.kind === "token_unavailable" ? { cause: detail.cause } : undefined,
    );
    this.name = "VoxError";
    this.detail = detail;
  }

  /** The case discriminator, the same value as `detail.kind`. */
  get kind(): VoxErrorDetail["kind"] {
    return this.detail.kind;
  }
}

/**
 * Narrows an unknown thrown value to {@link VoxError}.
 *
 * @param value - Any thrown or rejected value.
 * @returns True when the value is a VoxError.
 */
export function isVoxError(value: unknown): value is VoxError {
  return value instanceof VoxError;
}

/**
 * Builds the error for a stream or session that has ended.
 *
 * @param reason - Why it ended, when that is more than a normal end.
 * @returns A `closed` VoxError.
 */
export function closedError(reason?: string): VoxError {
  return new VoxError(reason === undefined ? { kind: "closed" } : { kind: "closed", reason });
}

/**
 * Builds the error for a contract violation.
 *
 * @param detail - What Vox sent, or what the caller asked for, that the contract forbids.
 * @returns A `protocol` VoxError.
 */
export function protocolError(detail: string): VoxError {
  return new VoxError({ kind: "protocol", detail });
}

/**
 * Builds the error for an expired wait.
 *
 * @param what - The thing that did not happen in time.
 * @param generationId - The response generation the wait was for, so the caller can cancel it.
 * @returns A `timeout` VoxError.
 */
export function timeoutError(what: string, generationId?: string): VoxError {
  return new VoxError(
    generationId === undefined
      ? { kind: "timeout", what }
      : { kind: "timeout", what, generationId },
  );
}

/**
 * Builds the error for a startup that Vox refused with an error message.
 *
 * @param code - Vox's error code.
 * @param message - Vox's explanation.
 * @param recoverable - Whether Vox says the caller can correct the request and retry.
 * @returns A `rejected` VoxError.
 */
export function rejectedError(code: ErrorCode, message: string, recoverable: boolean): VoxError {
  return new VoxError({ kind: "rejected", code, message, recoverable });
}

/**
 * Turns anything thrown while decoding a Vox message into a VoxError.
 *
 * @param failure - A caught value.
 * @returns The same VoxError, or a `protocol` error describing the malformed message.
 */
export function toVoxError(failure: unknown): VoxError {
  if (failure instanceof VoxError) return failure;
  const text = failure instanceof Error ? failure.message : String(failure);
  return protocolError(`Vox sent a malformed message: ${text}`);
}
