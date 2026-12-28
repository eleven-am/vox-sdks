import { test } from "node:test";
import { ConversationApi } from "../src/conversation/api.js";
import type { ConversationEvent } from "../src/conversation/events.js";
import { DuplexCall } from "../src/duplex.js";
import { EventStream, type Observable } from "../src/event-stream.js";
import { openWithHandshake } from "../src/open-stream.js";
import { methods } from "../src/rpc.js";
import type { Transport } from "../src/transport.js";
import { expectVoxError } from "./expect.js";
import { StalledStream } from "./stalled-stream.js";

class StalledWriteCall extends ConversationApi<ConversationEvent> {
  readonly #events: EventStream<ConversationEvent>;

  constructor() {
    const events = new EventStream<ConversationEvent>();
    super(events, { drain: () => Promise.resolve() });
    this.#events = events;
  }

  protected send(): Promise<void> {
    return new Promise(() => undefined);
  }

  protected conversationEvents(): Observable<ConversationEvent> {
    return this.#events;
  }
}

test("a response start whose write never completes times out with the generation ID", async () => {
  const call = new StalledWriteCall();
  await expectVoxError(
    "stalled write",
    "write callback never fires, timeoutMs 50",
    () => call.startResponseAndWait({ generationId: "g1" }, { timeoutMs: 50 }),
    { kind: "timeout", what: "response start", generationId: "g1" },
  );
});

test("an open whose first write never completes times out instead of hanging", async () => {
  const stalled = new StalledStream();
  const transport = {
    duplex: (_method: unknown, handlers: ConstructorParameters<typeof DuplexCall>[1]) =>
      Promise.resolve(new DuplexCall(stalled.asClientStream(), handlers)),
  } as unknown as Transport;
  await expectVoxError(
    "stalled first write",
    "write callback never fires, timeoutMs 50",
    () =>
      openWithHandshake(transport, {
        method: methods.converse,
        first: {},
        accept: () => undefined,
        decode: () => undefined,
        wait: { timeoutMs: 50, what: "session created" },
      }),
    { kind: "timeout", what: "session created" },
  );
});
