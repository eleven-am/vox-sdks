import { status, type ClientDuplexStream, type ServiceError } from "@grpc/grpc-js";
import { closedError, VoxError } from "./errors.js";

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

/** A call that can be half-closed and waited on until the server ends it. */
export interface Drainable {
  /**
   * Half-closes and waits for the server to end the call, cancelling it after `timeoutMs`.
   *
   * @param timeoutMs - The longest to wait for the server before cancelling.
   * @returns Resolves when the call has ended.
   */
  drain(timeoutMs: number): Promise<void>;
}

/**
 * A bidirectional gRPC call with typed writes and one ordered end notification.
 *
 * Writes after the call ended or was half-closed reject with `closed`.
 */
export class DuplexCall<Outgoing, Incoming> implements Drainable {
  readonly #stream: ClientDuplexStream<Outgoing, Incoming>;
  readonly #handlers: DuplexHandlers<Incoming>;
  readonly #settled: Promise<void>;
  #endedState: "open" | "half_closed" | "ended" = "open";
  #cancelled = false;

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
      stream.on("data", (message: Incoming) => handlers.message(message));
      stream.on("error", (failure: ServiceError) =>
        this.#finish(this.#failureOf(failure), resolve),
      );
      stream.on("end", () => this.#finish(undefined, resolve));
    });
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

  async drain(timeoutMs: number): Promise<void> {
    this.halfClose();
    const timer = setTimeout(() => this.cancel(), timeoutMs);
    await this.#settled;
    clearTimeout(timer);
  }

  /** Aborts the call. The end notification reports a clean end. */
  cancel(): void {
    if (this.#endedState === "ended") return;
    this.#cancelled = true;
    this.#endedState = "half_closed";
    this.#stream.cancel();
  }

  #failureOf(failure: ServiceError): VoxError | undefined {
    if (this.#cancelled && failure.code === status.CANCELLED) return undefined;
    return toRpcError(failure);
  }

  #finish(failure: VoxError | undefined, resolve: () => void): void {
    if (this.#endedState === "ended") return;
    this.#endedState = "ended";
    this.#handlers.end(failure);
    resolve();
  }
}
