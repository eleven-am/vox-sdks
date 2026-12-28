import { afterEach, beforeEach, test } from "node:test";
import { Client } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";
import { memberOf, ScriptedStream } from "./scripted-stream.js";

let fake: FakeVox;

beforeEach(async () => {
  fake = await FakeVox.start();
  fake.unary("RtcService.CreateSession", () => ({ session_id: "rtc_1" }));
  new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") scripted.send({ session_created: {} });
  });
  new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach") scripted.send({ attached: { session_id: "rtc_1" } });
  });
  new ScriptedStream(fake, "StreamingService.StreamTranscribe", (message, scripted) => {
    if (memberOf(message) === "config") scripted.send({ ready: {} });
  });
});

afterEach(async () => {
  await fake.stop();
});

test("every duplex stream open sends a fresh bearer token", async () => {
  let issued = 0;
  const client = new Client({
    endpoint: fake.endpoint,
    tokenSource: () => Promise.resolve(`token-${++issued}`),
  });
  const conversation = await client.converse();
  const call = await client.attachRtc("rtc_1");
  const transcription = await client.streamTranscription();
  const second = await client.converse();
  transcription.cancel();
  await Promise.all([conversation.close(), call.close("done"), second.close()]);
  client.close();
  expectEqual(
    "authorization per stream open",
    "Converse, Control, StreamTranscribe, Converse",
    fake.calls.map((entry) => [entry.method, entry.authorization]),
    [
      ["ConversationService.Converse", "Bearer token-1"],
      ["RtcService.Control", "Bearer token-2"],
      ["StreamingService.StreamTranscribe", "Bearer token-3"],
      ["ConversationService.Converse", "Bearer token-4"],
    ],
  );
});

test("token failures reject every duplex open before any network call", async () => {
  const cause = new Error("isis down");
  const failing = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.reject(cause) });
  const invalid = new Client({ endpoint: fake.endpoint, tokenSource: () => Promise.resolve("") });
  const opens: [string, (client: Client) => Promise<unknown>][] = [
    ["converse", (client) => client.converse()],
    ["attachRtc", (client) => client.attachRtc("rtc_1")],
    ["streamTranscription", (client) => client.streamTranscription()],
  ];
  for (const [name, open] of opens) {
    await expectVoxError(`${name} with failing source`, name, () => open(failing), {
      kind: "token_unavailable",
      cause,
    });
    await expectVoxError(`${name} with invalid token`, name, () => open(invalid), {
      kind: "invalid_token",
    });
  }
  expectEqual("network calls", "token failures", fake.calls.length, 0);
  failing.close();
  invalid.close();
});
