import {
  Metadata,
  Server,
  ServerCredentials,
  status,
  type ServerDuplexStream,
  type ServerUnaryCall,
  type ServerWritableStream,
  type UntypedServiceImplementation,
} from "@grpc/grpc-js";
import { fromJSON } from "@grpc/proto-loader";
import { voxDescriptor } from "../src/generated/vox-descriptor.js";

const definition = fromJSON(voxDescriptor, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  arrays: true,
  objects: true,
});

export interface RecordedCall {
  readonly method: string;
  readonly authorization: string | undefined;
}

export interface FakeStatus {
  readonly code: number;
  readonly details: string;
}

type UnaryHandler = (request: never, metadata: Metadata) => unknown;
type StreamHandler = (request: never, call: ServerWritableStream<never, unknown>) => void;
type DuplexHandler = (call: ServerDuplexStream<never, unknown>) => void;

export function fail(code: number, details: string): Error & FakeStatus {
  return Object.assign(new Error(details), { code, details });
}

export class FakeVox {
  readonly calls: RecordedCall[] = [];
  readonly #server = new Server({ "grpc.max_receive_message_length": 80 * 1024 * 1024 });
  readonly #unary = new Map<string, UnaryHandler>();
  readonly #streams = new Map<string, StreamHandler>();
  readonly #duplex = new Map<string, DuplexHandler>();
  #port = 0;

  static async start(): Promise<FakeVox> {
    const fake = new FakeVox();
    fake.#register();
    fake.#port = await new Promise<number>((resolve, reject) => {
      fake.#server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, port) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
    return fake;
  }

  get endpoint(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  unary<Request, Response>(
    name: string,
    handler: (request: Request, metadata: Metadata) => Response | Promise<Response>,
  ): void {
    this.#unary.set(name, handler as UnaryHandler);
  }

  serverStream<Request>(
    name: string,
    handler: (request: Request, call: ServerWritableStream<Request, unknown>) => void,
  ): void {
    this.#streams.set(name, handler as StreamHandler);
  }

  duplex<Incoming>(
    name: string,
    handler: (call: ServerDuplexStream<Incoming, unknown>) => void,
  ): void {
    this.#duplex.set(name, handler as DuplexHandler);
  }

  stop(): Promise<void> {
    this.#server.forceShutdown();
    return Promise.resolve();
  }

  #record(name: string, metadata: Metadata): void {
    const [authorization] = metadata.get("authorization");
    this.calls.push({ method: name, authorization: authorization?.toString() });
  }

  #register(): void {
    for (const [serviceName, methods] of Object.entries(definition)) {
      if (!serviceName.startsWith("vox.") || "format" in methods) continue;
      const implementation: UntypedServiceImplementation = {};
      for (const [methodName, method] of Object.entries(methods) as [
        string,
        { requestStream: boolean; responseStream: boolean },
      ][]) {
        const name = `${serviceName.slice(4)}.${methodName}`;
        implementation[methodName] = this.#dispatcher(name, method);
      }
      this.#server.addService(methods as never, implementation);
    }
  }

  #dispatcher(name: string, method: { requestStream: boolean; responseStream: boolean }): never {
    if (method.requestStream) return this.#duplexDispatcher(name) as never;
    if (method.responseStream) return this.#streamDispatcher(name) as never;
    return this.#unaryDispatcher(name) as never;
  }

  #unaryDispatcher(name: string) {
    return (
      call: ServerUnaryCall<never, unknown>,
      callback: (error: unknown, response?: unknown) => void,
    ): void => {
      this.#record(name, call.metadata);
      const handler = this.#unary.get(name);
      if (!handler) {
        callback(fail(status.UNIMPLEMENTED, `no handler for ${name}`));
        return;
      }
      Promise.resolve()
        .then(() => handler(call.request, call.metadata))
        .then(
          (response) => callback(null, response),
          (error: unknown) => callback(error),
        );
    };
  }

  #streamDispatcher(name: string) {
    return (call: ServerWritableStream<never, unknown>): void => {
      this.#record(name, call.metadata);
      const handler = this.#streams.get(name);
      if (!handler) {
        call.emit("error", fail(status.UNIMPLEMENTED, `no handler for ${name}`));
        return;
      }
      handler(call.request, call);
    };
  }

  #duplexDispatcher(name: string) {
    return (call: ServerDuplexStream<never, unknown>): void => {
      this.#record(name, call.metadata);
      const handler = this.#duplex.get(name);
      if (!handler) {
        call.emit("error", fail(status.UNIMPLEMENTED, `no handler for ${name}`));
        return;
      }
      handler(call);
    };
  }
}
