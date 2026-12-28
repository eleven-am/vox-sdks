import type { ServerDuplexStream } from "@grpc/grpc-js";
import { fail, type FakeVox } from "./fake-vox.js";

export type WireMessage = Record<string, Record<string, unknown>>;

export class ScriptedStream {
  readonly received: WireMessage[] = [];
  #call: ServerDuplexStream<WireMessage, unknown> | undefined;
  #halfClosed = false;
  #cancelled = false;
  #holding = false;

  constructor(
    fake: FakeVox,
    method: string,
    onMessage: (message: WireMessage, stream: ScriptedStream) => void = () => undefined,
  ) {
    fake.duplex<WireMessage>(method, (call) => {
      this.#call = call;
      call.on("data", (message: WireMessage) => {
        this.received.push(message);
        onMessage(message, this);
      });
      call.on("cancelled", () => {
        this.#cancelled = true;
      });
      call.on("end", () => {
        this.#halfClosed = true;
        if (!this.#holding) call.end();
      });
    });
  }

  get halfClosed(): boolean {
    return this.#halfClosed;
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  /** Keeps the stream open after the client half-closes, until end() is called. */
  hold(): void {
    this.#holding = true;
  }

  send(message: object): void {
    this.#call?.write(message);
  }

  end(): void {
    this.#call?.end();
  }

  fail(code: number, details: string): void {
    this.#call?.emit("error", fail(code, details));
  }
}

export async function until(
  label: string,
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function memberOf(message: WireMessage): string {
  const member = (message as { msg?: string }).msg;
  return member ?? "";
}

export async function collect<Event>(
  events: AsyncIterable<Event>,
  count: number,
): Promise<Event[]> {
  const collected: Event[] = [];
  for await (const event of events) {
    collected.push(event);
    if (collected.length === count) break;
  }
  return collected;
}
