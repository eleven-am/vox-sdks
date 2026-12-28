import { Client as GrpcClient, credentials, type ServiceError } from "@grpc/grpc-js";
import { callMetadata, type TokenSource } from "./auth.js";
import { DuplexCall, toRpcError, type DuplexHandlers } from "./duplex.js";
import { parseEndpoint } from "./endpoint.js";
import { protocolError } from "./errors.js";
import type { Method } from "./rpc.js";

const MAX_MESSAGE_BYTES = 80 * 1024 * 1024;

/** Where and how to reach Vox. */
export interface TransportOptions {
  /** The Vox endpoint URL. */
  readonly endpoint: string;
  /** The access-token source; omitted only for an open loopback Vox. */
  readonly tokenSource?: TokenSource | undefined;
}

/**
 * The one gRPC channel to Vox. It fetches a fresh token and attaches bearer
 * metadata for every RPC and stream open.
 */
export class Transport {
  readonly #client: GrpcClient;
  readonly #tokenSource: TokenSource | undefined;

  /**
   * Opens the channel lazily.
   *
   * @param options - The endpoint and token source.
   * @throws {VoxError} `protocol` when the endpoint is malformed or a non-loopback endpoint has no token source.
   */
  constructor(options: TransportOptions) {
    const endpoint = parseEndpoint(options.endpoint);
    if (options.tokenSource === undefined && !endpoint.loopback) {
      throw protocolError("a token source is required unless the endpoint is loopback");
    }
    this.#tokenSource = options.tokenSource;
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
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`.
   */
  async unary<Request, Response>(
    method: Method<Request, Response>,
    request: Request,
  ): Promise<Response> {
    const metadata = await callMetadata(this.#tokenSource);
    return new Promise((resolve, reject) => {
      this.#client.makeUnaryRequest(
        method.path,
        method.serialize,
        method.deserialize,
        request,
        metadata,
        (failure: ServiceError | null, response?: Response) => {
          if (failure) reject(toRpcError(failure));
          else resolve(response as Response);
        },
      );
    });
  }

  /**
   * Performs a server-streaming RPC. The call opens when iteration starts and is
   * cancelled if the consumer stops early.
   *
   * @param method - The RPC to call.
   * @param request - The request message.
   * @yields The response messages, in order.
   * @throws {VoxError} `token_unavailable`, `invalid_token` or `rpc`, raised while iterating.
   */
  async *serverStream<Request, Response>(
    method: Method<Request, Response>,
    request: Request,
  ): AsyncGenerator<Response> {
    const metadata = await callMetadata(this.#tokenSource);
    const call = this.#client.makeServerStreamRequest(
      method.path,
      method.serialize,
      method.deserialize,
      request,
      metadata,
    );
    try {
      yield* call as AsyncIterable<Response>;
    } catch (failure) {
      throw toRpcError(failure as ServiceError);
    } finally {
      call.cancel();
    }
  }

  /**
   * Opens a bidirectional streaming RPC.
   *
   * @param method - The RPC to open.
   * @param handlers - Receivers for incoming messages and the end notification.
   * @returns The call, for writing and closing.
   * @throws {VoxError} `token_unavailable` or `invalid_token` before the stream opens.
   */
  async duplex<Outgoing, Incoming>(
    method: Method<Outgoing, Incoming>,
    handlers: DuplexHandlers<Incoming>,
  ): Promise<DuplexCall<Outgoing, Incoming>> {
    const metadata = await callMetadata(this.#tokenSource);
    const stream = this.#client.makeBidiStreamRequest<Outgoing, Incoming>(
      method.path,
      method.serialize,
      method.deserialize,
      metadata,
    );
    return new DuplexCall(stream, handlers);
  }

  /** Closes the channel; calls still open are cancelled. */
  close(): void {
    this.#client.close();
  }
}
