import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Client, type RtcCall } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";
import { memberOf, ScriptedStream, until, type WireMessage } from "./scripted-stream.js";

let fake: FakeVox;
let client: Client;
let stream: ScriptedStream;

function serveAttach(onMessage?: (message: WireMessage, scripted: ScriptedStream) => void): void {
  stream = new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach") {
      scripted.send({ attached: { session_id: "rtc_1", provider: "vox" } });
    }
    onMessage?.(message, scripted);
  });
}

async function attached(): Promise<RtcCall> {
  return client.attachRtc("rtc_1");
}

beforeEach(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.resolve("tok") });
});

afterEach(async () => {
  client.close();
  await fake.stop();
});

test("configure resolves on session_created and records the options only then", async () => {
  serveAttach((message, scripted) => {
    if (memberOf(message) !== "session_update") return;
    const { voice } = message["session_update"] as { voice: string };
    if (voice === "nope") {
      scripted.send({
        conversation: {
          error: { code: "command_invalid", message: "unknown voice", recoverable: true },
        },
      });
    } else scripted.send({ conversation: { session_created: {} } });
  });
  const call = await attached();
  await expectVoxError(
    "invalid update",
    "voice nope answered by an error",
    () => call.configure({ voice: "nope", includeWordTimestamps: true }),
    { kind: "rejected", code: "command_invalid", recoverable: true },
  );
  expectEqual("after the rejection", "voice nope", call.recognition, {
    includeWordTimestamps: false,
    speechContext: false,
  });
  await call.configure({ speechContext: true });
  expectEqual("after the valid update", "speechContext true", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("a second configure waits for the first one's answer, and a response error does not answer it", async () => {
  const updates: unknown[] = [];
  serveAttach((message) => {
    if (memberOf(message) === "session_update") updates.push(message["session_update"]);
  });
  const call = await attached();
  const first = call.configure({ includeWordTimestamps: true });
  const second = call.configure({ speechContext: true });
  await until("first update at Vox", () => updates.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("updates in flight", "two configures back to back", updates.length, 1);
  stream.send({
    conversation: { error: { code: "response_failed", message: "tts", generation_id: "g1" } },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual("after a response error", "error with generation_id", updates.length, 1);
  stream.send({ conversation: { session_created: {} } });
  await first;
  await until("second update at Vox", () => updates.length === 2);
  stream.send({ conversation: { session_created: {} } });
  await second;
  expectEqual("recognition", "second configure applied last", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("a configure that timed out keeps its slot until Vox answers it, so a late answer never completes the next one", async () => {
  for (const lateAnswer of [
    { conversation: { session_created: {} } },
    {
      conversation: {
        error: { code: "command_invalid", message: "unknown voice", recoverable: true },
      },
    },
  ]) {
    const updates: unknown[] = [];
    serveAttach((message) => {
      if (memberOf(message) === "session_update") updates.push(message["session_update"]);
    });
    const call = await attached();
    await expectVoxError(
      "first update",
      "no answer within 50 ms",
      () => call.configure({ includeWordTimestamps: true }, { timeoutMs: 50 }),
      { kind: "timeout", what: "session update" },
    );
    let secondSettled = false;
    const second = call.configure({ speechContext: true }).then(
      () => void (secondSettled = true),
      () => void (secondSettled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectEqual("second update sent early", "first still unanswered", updates.length, 1);
    stream.send(lateAnswer);
    await until("second update sent after the late answer", () => updates.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expectEqual(
      "second settled by the late answer",
      "late answer for the first",
      secondSettled,
      false,
    );
    stream.send({ conversation: { session_created: {} } });
    await second;
    expectEqual("recognition", "second update applied last", call.recognition, {
      includeWordTimestamps: false,
      speechContext: true,
    });
    client.close();
    client = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.resolve("tok") });
  }
});

test("configure uses the settings as they were when it was called, even if the caller changes them", async () => {
  const updates: unknown[] = [];
  serveAttach((message) => {
    if (memberOf(message) === "session_update") updates.push(message["session_update"]);
  });
  const call = await attached();
  const settings = { speechContext: true, includeWordTimestamps: false };
  const applying = call.configure(settings);
  await until("update at Vox", () => updates.length === 1);
  settings.speechContext = false;
  settings.includeWordTimestamps = true;
  stream.send({ conversation: { session_created: {} } });
  await applying;
  expectEqual("recognition", "settings changed between the write and the reply", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("the recognition options of one call cannot be altered through another's", async () => {
  serveAttach();
  const first = await attached();
  const second = await attached();
  assert.throws(
    () => {
      (first.recognition as { speechContext: boolean }).speechContext = true;
    },
    TypeError,
    "input: write to the getter result, want TypeError",
  );
  expectEqual("second call", "first call's getter written to", second.recognition, {
    includeWordTimestamps: false,
    speechContext: false,
  });
});

test("a finished configure never answers or releases a newer one", async () => {
  const updates: unknown[] = [];
  serveAttach((message) => {
    if (memberOf(message) === "session_update") updates.push(message["session_update"]);
  });
  const call = await attached();
  const first = call.configure({ includeWordTimestamps: true });
  await until("first update at Vox", () => updates.length === 1);
  stream.send({ conversation: { session_created: {} } });
  await first;
  let secondSettled = false;
  const second = call.configure({ speechContext: true }).then(() => void (secondSettled = true));
  await until("second update at Vox", () => updates.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expectEqual(
    "second before its own answer",
    "first already answered",
    [secondSettled, call.recognition],
    [false, { includeWordTimestamps: true, speechContext: false }],
  );
  stream.send({ conversation: { session_created: {} } });
  await second;
  expectEqual("after its own answer", "second answered", call.recognition, {
    includeWordTimestamps: false,
    speechContext: true,
  });
});

test("settings given as an object with getters are snapshotted too", async () => {
  const updates: Record<string, unknown>[] = [];
  serveAttach((message) => {
    if (memberOf(message) === "session_update") {
      updates.push(message["session_update"] as Record<string, unknown>);
    }
  });
  const call = await attached();
  class GetterSettings {
    get speechContext(): boolean {
      return true;
    }
  }
  const applying = call.configure(new GetterSettings());
  await until("update at Vox", () => updates.length === 1);
  stream.send({ conversation: { session_created: {} } });
  await applying;
  expectEqual(
    "getter settings",
    "speechContext from a prototype getter",
    [updates[0]?.["speech_context"], call.recognition.speechContext],
    [true, true],
  );
});
