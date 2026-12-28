/** Why a Vox operation failed. The `kind` field discriminates the cases. */
export type VoxErrorDetail =
  | { readonly kind: "token_unavailable"; readonly cause: unknown }
  | { readonly kind: "invalid_token" }
  | { readonly kind: "rpc"; readonly code: number; readonly message: string }
  | { readonly kind: "closed" }
  | { readonly kind: "timeout"; readonly what: string }
  | { readonly kind: "protocol"; readonly detail: string };

function describe(detail: VoxErrorDetail): string {
  switch (detail.kind) {
    case "token_unavailable":
      return "the access-token source failed";
    case "invalid_token":
      return "the access token is empty or contains characters other than visible ASCII";
    case "rpc":
      return `rpc failed with gRPC status ${detail.code}: ${detail.message}`;
    case "closed":
      return "the stream or session has ended";
    case "timeout":
      return `timed out waiting for ${detail.what}`;
    case "protocol":
      return `protocol violation: ${detail.detail}`;
  }
}

/**
 * The single error type every SDK operation rejects with.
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
 * @returns A `closed` VoxError.
 */
export function closedError(): VoxError {
  return new VoxError({ kind: "closed" });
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
 * @returns A `timeout` VoxError.
 */
export function timeoutError(what: string): VoxError {
  return new VoxError({ kind: "timeout", what });
}
