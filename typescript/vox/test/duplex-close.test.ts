import { mock, test } from "node:test";
import { DuplexCall } from "../src/duplex.js";
import { EventStream } from "../src/event-stream.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { StalledStream } from "./stalled-stream.js";

const CLOSE_TIMEOUT_MS = 5000;

test("a forced close gives a pending reader closed while drain itself resolves", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const stream = new StalledStream();
    const events = new EventStream<number>();
    const call = new DuplexCall<object, object>(stream.asClientStream(), {
      message: () => undefined,
      end: (failure) => events.finish(failure),
    });
    const waiting = events[Symbol.asyncIterator]().next();
    const outcome = waiting.then(
      (read) => ({ read }),
      (failure: unknown) => ({ failure }),
    );
    let finished = false;
    const draining = call
      .drain(CLOSE_TIMEOUT_MS, () => call.write({ close: {} }))
      .then(() => void (finished = true));
    await Promise.resolve();
    expectEqual("before the timeout", "stalled write", finished, false);
    mock.timers.tick(CLOSE_TIMEOUT_MS);
    await draining;
    await expectVoxError("pending read", "forced close", () => waiting, { kind: "closed" });
    expectEqual(
      "after the timeout",
      "stalled write, no end from the transport",
      [finished, stream.cancelled, Object.keys(await outcome)],
      [true, true, ["failure"]],
    );
  } finally {
    mock.timers.reset();
  }
});
