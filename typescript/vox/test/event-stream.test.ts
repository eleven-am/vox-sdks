import { test } from "node:test";
import { EVENT_BACKLOG_LIMIT, EventStream } from "../src/event-stream.js";
import { expectEqual, expectVoxError } from "./expect.js";

test("4,096 waiting events are all kept and the next one stalls the stream once", async () => {
  let stalls = 0;
  const stream = new EventStream<number>(() => void (stalls += 1));
  for (let count = 0; count < EVENT_BACKLOG_LIMIT; count += 1) stream.push(count);
  expectEqual("stalls at the limit", `${EVENT_BACKLOG_LIMIT} pushes`, stalls, 0);
  stream.push(EVENT_BACKLOG_LIMIT);
  stream.push(EVENT_BACKLOG_LIMIT + 1);
  expectEqual("stalls past the limit", `${EVENT_BACKLOG_LIMIT + 2} pushes`, stalls, 1);
  const got: number[] = [];
  await expectVoxError(
    "iteration after the stall",
    "backlog exceeded",
    async () => {
      for await (const event of stream) got.push(event);
    },
    { kind: "closed", reason: "event consumer stalled" },
  );
  expectEqual(
    "kept events",
    "4,096 then refusal",
    [got.length, got[0], got.at(-1)],
    [EVENT_BACKLOG_LIMIT, 0, EVENT_BACKLOG_LIMIT - 1],
  );
});

test("two reads pending at once are served in order", async () => {
  const stream = new EventStream<number>();
  const iterator = stream[Symbol.asyncIterator]();
  const first = iterator.next();
  const second = iterator.next();
  stream.push(1);
  stream.push(2);
  stream.finish(undefined);
  expectEqual(
    "reads",
    "push 1, push 2, finish",
    [await first, await second, await iterator.next()],
    [
      { value: 1, done: false },
      { value: 2, done: false },
      { value: undefined, done: true },
    ],
  );
});

test("every read pending at the end is released", async () => {
  const stream = new EventStream<number>();
  const iterator = stream[Symbol.asyncIterator]();
  const reads = [iterator.next(), iterator.next()];
  stream.finish(undefined);
  expectEqual(
    "pending reads",
    "finish with two reads pending",
    (await Promise.all(reads)).map((read) => read.done),
    [true, true],
  );
});
