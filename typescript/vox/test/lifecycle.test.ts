import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { methods } from "../src/rpc.js";
import { Transport } from "../src/transport.js";
import { FakeVox } from "./fake-vox.js";
import { recordUncaughtExceptions } from "./process-events.js";
import { memberOf, ScriptedStream, until } from "./scripted-stream.js";

let fake: FakeVox;
let client: Client;
let stream: ScriptedStream;

beforeEach(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
  stream = new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") scripted.send({ session_created: {} });
  });
});

afterEach(async () => {
  client.close();
  await fake.stop();
});

test("with 4,096 events waiting the call is cancelled and events end with closed", async () => {
  const conversation = await client.converse();
  for (let count = 0; count < 4096; count += 1)
    stream.send({ speech_started: { timestamp_ms: count } });
  await until("call cancelled", () => stream.cancelled);
  const got: string[] = [];
  await expectVoxError(
    "stalled consumer",
    "4096 unread events",
    async () => {
      for await (const event of conversation.events()) got.push(event.type);
    },
    { kind: "closed", reason: "event consumer stalled" },
  );
  expectEqual("delivered before the failure", "4096 unread events", got.length, 4096);
});

test("a throwing observer is rethrown outside delivery and does not end the call", async () => {
  const conversation = await client.converse();
  const uncaught = recordUncaughtExceptions();
  try {
    conversation.observe({
      event: () => {
        throw new Error("observer bug");
      },
      end: () => undefined,
    });
    stream.send({ speech_started: { timestamp_ms: 1 } });
    stream.send({ speech_started: { timestamp_ms: 2 } });
    await until("both observer failures", () => uncaught.seen.length === 2);
  } finally {
    uncaught.stop();
  }
  await conversation.sendAudio(new Uint8Array(2));
  expectEqual(
    "call still open",
    "two events",
    uncaught.seen.map((failure) => (failure as Error).message),
    ["observer bug", "observer bug"],
  );
});

test("Client.close cancels open calls, ends their events and fails later calls with closed", async () => {
  fake.unary("HealthService.Health", () => ({ status: "ok" }));
  const conversation = await client.converse();
  client.close();
  const got: string[] = [];
  await expectVoxError(
    "events after Client.close",
    "Client.close()",
    async () => {
      for await (const event of conversation.events()) got.push(event.type);
    },
    { kind: "closed" },
  );
  expectEqual("events before the close", "Client.close()", got, ["session_created"]);
  await expectVoxError("append after close", "appendText", () => conversation.appendText("x"), {
    kind: "closed",
  });
  await expectVoxError("health after close", "health", () => client.health(), { kind: "closed" });
  await expectVoxError("open after close", "converse", () => client.converse(), { kind: "closed" });
});

test("a unary call that Vox never answers fails with an rpc deadline error", async () => {
  fake.unary("HealthService.Health", () => new Promise(() => undefined));
  const impatient = new Client({ endpoint: fake.endpoint, requestTimeoutMs: 100 });
  await expectVoxError("silent unary", "requestTimeoutMs 100", () => impatient.health(), {
    kind: "rpc",
    code: 4,
  });
  impatient.close();
});

test("a response start timeout carries the generation ID so the caller can cancel it", async () => {
  const conversation = await client.converse();
  await expectVoxError(
    "silent start",
    "generationId g1",
    () => conversation.startResponseAndWait({ generationId: "g1" }, { timeoutMs: 50 }),
    { kind: "timeout", what: "response start", generationId: "g1" },
  );
  let generated: unknown;
  try {
    await conversation.startResponseAndWait({}, { timeoutMs: 50 });
  } catch (failure) {
    generated = (failure as { detail: { generationId?: string } }).detail.generationId;
  }
  assert.match(
    String(generated),
    /^[0-9a-f-]{36}$/,
    "input: no generationId, want the generated UUID on the timeout",
  );
});

test("an empty generation ID is a TypeError", async () => {
  const conversation = await client.converse();
  await assert.rejects(
    () => conversation.startResponseAndWait({ generationId: "" }),
    TypeError,
    "input: generationId empty string, want TypeError",
  );
});

test("a transcription stream can be cancelled without waiting for Vox", async () => {
  new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription();
  session.cancel();
  await expectVoxError(
    "events after cancel",
    "cancel()",
    async () => {
      for await (const event of session.events()) expectEqual("no event", "cancel()", event, []);
    },
    { kind: "closed" },
  );
  await expectVoxError(
    "send after cancel",
    "sendPcm",
    () => session.input.sendPcm(new Uint8Array(2)),
    {
      kind: "closed",
    },
  );
});

test("closing a conversation twice is safe", async () => {
  const conversation = await client.converse();
  const first = conversation.close();
  const second = conversation.close();
  await until("Vox saw the half-close", () => stream.halfClosed);
  stream.end();
  await Promise.all([first, second]);
  await conversation.close();
});

test("draining a call Vox never ends cancels it after the timeout and resolves normally", async () => {
  stream.hold();
  const transport = new Transport({ endpoint: fake.endpoint });
  const ends: unknown[] = [];
  const call = await transport.duplex(methods.converse, {
    message: () => undefined,
    end: (failure) => void ends.push(failure),
  });
  await call.write({});
  await call.drain(50);
  expectEqual(
    "end notifications",
    "drain(50) on a silent Vox",
    ends.map((failure) => (failure as { detail: { kind: string } }).detail.kind),
    ["closed"],
  );
  await call.drain(50);
  transport.close();
});

test("a read already pending when the client closes gives closed", async () => {
  const conversation = await client.converse();
  const iterator = conversation.events()[Symbol.asyncIterator]();
  await iterator.next();
  const waiting = iterator.next();
  client.close();
  await expectVoxError("pending read after Client.close", "Client.close()", () => waiting, {
    kind: "closed",
  });
});

test("a read already pending when Vox ends the stream ends cleanly", async () => {
  const conversation = await client.converse();
  const iterator = conversation.events()[Symbol.asyncIterator]();
  await iterator.next();
  const waiting = iterator.next();
  stream.end();
  expectEqual("pending read at EOF", "stream.end()", (await waiting).done, true);
});

test("a read already pending when Vox fails the stream gives rpc", async () => {
  const conversation = await client.converse();
  const iterator = conversation.events()[Symbol.asyncIterator]();
  await iterator.next();
  const waiting = iterator.next();
  stream.fail(14, "vox restarting");
  await expectVoxError("pending read after failure", "status 14", () => waiting, {
    kind: "rpc",
    code: 14,
  });
});

test("a pending read ends cleanly when the caller's own close() succeeds", async () => {
  const conversation = await client.converse();
  const iterator = conversation.events()[Symbol.asyncIterator]();
  await iterator.next();
  const waiting = iterator.next();
  const closing = conversation.close();
  await until("Vox saw the half-close", () => stream.halfClosed);
  stream.end();
  await closing;
  expectEqual("pending read after close()", "close()", (await waiting).done, true);
});

test("a pending read after StreamingTranscription.cancel gives closed", async () => {
  new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
  const session = await client.streamTranscription();
  const waiting = session.events()[Symbol.asyncIterator]().next();
  session.cancel();
  await expectVoxError("pending read after cancel", "cancel()", () => waiting, { kind: "closed" });
});

test("a CANCELLED status from Vox stays rpc, while a local cancel is closed", async () => {
  const remote = await client.converse();
  const remoteRead = remote.events()[Symbol.asyncIterator]();
  await remoteRead.next();
  const waiting = remoteRead.next();
  stream.fail(1, "cancelled by the server");
  await expectVoxError("server cancel", "status 1 from Vox", () => waiting, {
    kind: "rpc",
    code: 1,
  });
  const local = await client.converse();
  const localRead = local.events()[Symbol.asyncIterator]();
  await localRead.next();
  const pending = localRead.next();
  client.close();
  await expectVoxError("local cancel", "Client.close()", () => pending, { kind: "closed" });
});

test("more than 4,096 unknown messages before session_created do not stall the opener", async () => {
  new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) !== "session_update") return;
    for (let count = 0; count < 4100; count += 1) scripted.send({});
    scripted.send({ session_created: {} });
  });
  const opened = await client.converse();
  const first = await opened.events()[Symbol.asyncIterator]().next();
  expectEqual(
    "first event",
    "4,100 unknown messages then ready",
    (first.value as { type: string }).type,
    "session_created",
  );
});
