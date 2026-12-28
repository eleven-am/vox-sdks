import { EventEmitter } from "node:events";
import { mock, test } from "node:test";
import type { ClientDuplexStream } from "@grpc/grpc-js";
import { DuplexCall } from "../src/duplex.js";
import { expectEqual } from "./expect.js";

const CLOSE_TIMEOUT_MS = 5000;

class StalledStream extends EventEmitter {
  readonly written: unknown[] = [];
  ended = false;
  cancelled = false;

  write(message: unknown): boolean {
    this.written.push(message);
    return true;
  }

  end(): void {
    this.ended = true;
  }

  cancel(): void {
    this.cancelled = true;
  }
}

test("a farewell write that never completes cannot hold close past the timeout", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const stream = new StalledStream();
    const ends: unknown[] = [];
    const call = new DuplexCall<object, object>(
      stream as unknown as ClientDuplexStream<object, object>,
      {
        message: () => undefined,
        end: (failure) => void ends.push(failure),
      },
    );
    let finished = false;
    const draining = call
      .drain(CLOSE_TIMEOUT_MS, () => call.write({ close: {} }))
      .then(() => void (finished = true));
    await Promise.resolve();
    expectEqual("before the timeout", "stalled write", finished, false);
    mock.timers.tick(CLOSE_TIMEOUT_MS);
    await draining;
    expectEqual(
      "after the timeout",
      "stalled write, no end from the transport",
      [finished, stream.cancelled, ends],
      [true, true, [undefined]],
    );
  } finally {
    mock.timers.reset();
  }
});
