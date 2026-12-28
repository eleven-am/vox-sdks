import {
  Client as GrpcClient,
  credentials,
  status,
  type ClientReadableStream,
  type ClientUnaryCall,
  type ServiceError,
} from "@grpc/grpc-js";
import { callMetadata, type TokenSource } from "./auth.js";
import { DuplexCall, toRpcError, type DuplexHandlers } from "./duplex.js";
import { parseEndpoint } from "./endpoint.js";
import { closedError, toVoxError, type VoxError } from "./errors.js";
import type { Method } from "./rpc.js";

const MAX_MESSAGE_BYTES = 80 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

/** Where and how to reach Vox. */
export interface TransportOptions {
  /** The Vox endpoint URL. */
  readonly endpoint: string;
  /** The access-token source; omitted only for an open loopback Vox. */
  readonly tokenSource?: TokenSource | undefined;
  /** The deadline of every unary RPC; defaults to 120 seconds. */
  readonly requestTimeoutMs?: number | undefined;
}

interface Cancellable {
  cancel(): void;
}

function isServiceError(failure: unknown): failure is ServiceError {
  return failure instanceof Error && typeof (failure as Partial<ServiceError>).code === "number";
}

/**
 * The one gRPC channel to Vox. It fetches a fresh token and attaches bearer
 * metadata for every RPC and stream open, and cancels every open call when it
 * closes.
 */
export class Transport {
  readonly #client: GrpcClient;
  readonly #tokenSource: TokenSource | undefined;
  readonly #requestTimeoutMs: number;
  readonly #open = new Set<Cancellable>();
  #closed = false;

  /**
   * Opens the channel lazily.
   *
   * @param options - The endpoint, token source and unary deadline.
   * @throws {TypeError} When the endpoint is malformed or a non-loopback endpoint has no token source.
   * @throws {RangeError} When `requestTimeoutMs` is not a positive finite number.
   */
  constructor(options: TransportOptions) {
    const endpoint = parseEndpoint(options.endpoint);
    if (options.tokenSource === undefined && !endpoint.loopback) {
      throw new TypeError("a token source is required unless the endpoint is loopback");
    }
    const timeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new RangeError("requestTimeoutMs must be a positive finite number");
    }
    this.#tokenSource = options.tokenSource;
    this.#requestTimeoutMs = timeout;
    this.#client = new GrpcClient(
      endpoint.target,
      endpoint.secure ? credentials.createSsl() : credentials.createInsecure(),
      {
        "grpc.max_receive_message_length": MAX_MESSAGE_BYTES,
        "grpc.max_send_message_length": MAX_MESSAGE_BYTES,
      },
    );
  }

  /**
   * Performs a unary RPC.
   *
   * @param method - The RPC to call.
   * @param request - The request message.
   * @returns The response message.
   * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc` or `closed`.
   */
  async unary<Request, Response>(
    method: Method<Request, Response>,
    request: Request,
  ): Promise<Response> {
    const metadata = await this.#prepare();
    return new Promise((resolve, reject) => {
      const call: ClientUnaryCall = this.#client.makeUnaryRequest(
        method.path,
        method.serialize,
        method.deserialize,
        request,
        metadata,
        { deadline: Date.now() + this.#requestTimeoutMs },
        (failure: ServiceError | null, response?: Response) => {
          this.#open.delete(call);
          if (failure) reject(this.#failureOf(failure));
          else resolve(response as Response);
        },
      );
      this.#open.add(call);
    });
  }

  /**
   * Performs a server-streaming RPC. The call opens when iteration starts and is
   * cancelled if the consumer stops early.
   *
   * @param method - The RPC to call.
   * @param request - The request message.
   * @yields The response messages, in order.
   * @throws {VoxError} `token_unavailable`, `invalid_token`, `rpc` or `closed`, raised while iterating.
   */
  async *serverStream<Request, Response>(
    method: Method<Request, Response>,
    request: Request,
  ): AsyncGenerator<Response> {
    const metadata = await this.#prepare();
    const call: ClientReadableStream<Response> = this.#client.makeServerStreamRequest(
      method.path,
      method.serialize,
      method.deserialize,
      request,
      metadata,
    );
    this.#open.add(call);
    try {
      yield* call as AsyncIterable<Response>;
    } catch (failure) {
      throw this.#failureOf(failure);
    } finally {
      this.#open.delete(call);
      call.cancel();
    }
  }

  /**
   * Opens a bidirectional streaming RPC.
   *
   * @param method - The RPC to open.
   * @param handlers - Receivers for incoming messages and the end notification.
   * @returns The call, for writing and closing.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `closed` before the stream opens.
   */
  async duplex<Outgoing, Incoming>(
    method: Method<Outgoing, Incoming>,
    handlers: DuplexHandlers<Incoming>,
  ): Promise<DuplexCall<Outgoing, Incoming>> {
    const metadata = await this.#prepare();
    const stream = this.#client.makeBidiStreamRequest<Outgoing, Incoming>(
      method.path,
      method.serialize,
      method.deserialize,
      metadata,
    );
    const call = new DuplexCall(stream, {
      message: (message) => handlers.message(message),
      end: (failure) => {
        this.#open.delete(call);
        handlers.end(failure);
      },
    });
    this.#open.add(call);
    return call;
  }

  /** Cancels every open call, then closes the channel. Later calls fail with `closed`. */
  close(): void {
    this.#closed = true;
    for (const call of [...this.#open]) call.cancel();
    this.#open.clear();
    this.#client.close();
  }

  async #prepare(): ReturnType<typeof callMetadata> {
    this.#assertOpen();
    const metadata = await callMetadata(this.#tokenSource);
    this.#assertOpen();
    return metadata;
  }

  #assertOpen(): void {
    if (this.#closed) throw closedError();
  }

  #failureOf(failure: unknown): VoxError {
    if (!isServiceError(failure)) return toVoxError(failure);
    if (this.#closed && failure.code === status.CANCELLED) return closedError();
    return toRpcError(failure);
  }
}
