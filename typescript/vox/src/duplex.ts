import { status, type ClientDuplexStream, type ServiceError } from "@grpc/grpc-js";
import { closedError, isVoxError, VoxError } from "./errors.js";

/**
 * Converts a gRPC failure into a VoxError.
 *
 * @param failure - The error a gRPC call produced.
 * @returns An `rpc` VoxError carrying the status code and Vox's message.
 */
export function toRpcError(failure: ServiceError): VoxError {
  return new VoxError({ kind: "rpc", code: failure.code, message: failure.details });
}

/** Receives a duplex call's messages and its single end notification. */
export interface DuplexHandlers<Incoming> {
  /** Called for each message, in order. */
  message(message: Incoming): void;
  /** Called exactly once, with the failure or undefined for a clean end or a local cancel. */
  end(failure: VoxError | undefined): void;
}

/** A call that can be closed in order: a last message, a half-close, then a wait for the server. */
export interface Drainable {
  /**
   * Sends an optional last message, half-closes and waits for the server to end
   * the call. The whole operation, a stalled write included, is bounded by
   * `timeoutMs`; then the call is abandoned and counts as ended cleanly.
   *
   * @param timeoutMs - The longest the whole operation may take.
   * @param farewell - Sends the last message; a `closed` failure from it is ignored.
   * @returns Resolves when the call has ended.
   */
  drain(timeoutMs: number, farewell?: () => Promise<void>): Promise<void>;
}

/**
 * A bidirectional gRPC call with typed writes and one ordered end notification.
 *
 * Writes after the call ended or was half-closed reject with `closed`. The end
 * notification reports the server's own end, or an abandon after the caller's
 * orderly close, as clean; a cancel or an interruption reports `closed`; a
 * failure status from the server reports `rpc`.
 */
export class DuplexCall<Outgoing, Incoming> implements Drainable {
  readonly #stream: ClientDuplexStream<Outgoing, Incoming>;
  readonly #handlers: DuplexHandlers<Incoming>;
  readonly #settled: Promise<void>;
  #markSettled: () => void = () => undefined;
  #endedState: "open" | "half_closed" | "ended" = "open";

  /**
   * Starts listening to an opened stream.
   *
   * @param stream - The gRPC stream, already opened with its metadata.
   * @param handlers - Receivers for messages and the end notification.
   */
  constructor(stream: ClientDuplexStream<Outgoing, Incoming>, handlers: DuplexHandlers<Incoming>) {
    this.#stream = stream;
    this.#handlers = handlers;
    this.#settled = new Promise((resolve) => {
      this.#markSettled = resolve;
    });
    stream.on("data", (message: Incoming) => handlers.message(message));
    stream.on("error", (failure: ServiceError) => this.#finish(this.#failureOf(failure)));
    stream.on("end", () => this.#finish(undefined));
  }

  /**
   * Sends one message.
   *
   * @param message - The message to send.
   * @returns Resolves when the transport has accepted the message.
   * @throws {VoxError} `closed` when the call has ended or was half-closed.
   */
  write(message: Outgoing): Promise<void> {
    if (this.#endedState !== "open") return Promise.reject(closedError());
    return new Promise((resolve, reject) => {
      this.#stream.write(message, (failure?: Error | null) => {
        if (failure) reject(closedError());
        else resolve();
      });
    });
  }

  /** Signals that no more messages will be sent; the server may keep sending. */
  halfClose(): void {
    if (this.#endedState !== "open") return;
    this.#endedState = "half_closed";
    this.#stream.end();
  }

  async drain(timeoutMs: number, farewell?: () => Promise<void>): Promise<void> {
    const timer = setTimeout(() => this.#end(undefined), timeoutMs);
    try {
      if (farewell !== undefined) await Promise.race([this.#send(farewell), this.#settled]);
      this.halfClose();
      await this.#settled;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Aborts the call. The end notification reports `closed`. */
  cancel(): void {
    this.#end(closedError());
  }

  async #send(farewell: () => Promise<void>): Promise<void> {
    try {
      await farewell();
    } catch (failure) {
      if (!isVoxError(failure) || failure.kind !== "closed") throw failure;
    }
  }

  #end(failure: VoxError | undefined): void {
    if (this.#endedState === "ended") return;
    this.#finish(failure);
    this.#stream.cancel();
  }

  #failureOf(failure: ServiceError): VoxError {
    return failure.code === status.CANCELLED ? closedError() : toRpcError(failure);
  }

  #finish(failure: VoxError | undefined): void {
    if (this.#endedState === "ended") return;
    this.#endedState = "ended";
    this.#handlers.end(failure);
    this.#markSettled();
  }
}
