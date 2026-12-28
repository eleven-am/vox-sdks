import { EventEmitter } from "node:events";
import type { ClientDuplexStream } from "@grpc/grpc-js";

/** A gRPC stream whose writes never complete and whose transport never ends it by itself. */
export class StalledStream extends EventEmitter {
  readonly written: unknown[] = [];
  cancelled = false;

  write(message: unknown): boolean {
    this.written.push(message);
    return true;
  }

  end(): void {
    return undefined;
  }

  cancel(): void {
    this.cancelled = true;
  }

  asClientStream<Outgoing, Incoming>(): ClientDuplexStream<Outgoing, Incoming> {
    return this as unknown as ClientDuplexStream<Outgoing, Incoming>;
  }
}
