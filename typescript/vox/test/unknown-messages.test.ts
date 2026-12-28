import { afterEach, beforeEach, test } from "node:test";
import { Client } from "../src/index.js";
import { expectEqual, expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";
import { collect, memberOf, ScriptedStream } from "./scripted-stream.js";

let fake: FakeVox;
let client: Client;

beforeEach(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
});

afterEach(async () => {
  client.close();
  await fake.stop();
});

test("a conversation message with no known member is skipped and the call stays open", async () => {
  const stream = new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") scripted.send({ session_created: {} });
  });
  const conversation = await client.converse();
  stream.send({});
  stream.send({ speech_started: { timestamp_ms: 7 } });
  const got = await collect(conversation.events(), 2);
  expectEqual(
    "events",
    "an empty message between two",
    got.map((event) => event.type),
    ["session_created", "speech_started"],
  );
});

test("an RTC control message with no known member is skipped", async () => {
  const stream = new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach") scripted.send({ attached: { session_id: "rtc_1" } });
  });
  const call = await client.attachRtc("rtc_1");
  stream.send({});
  stream.send({ closed: { session_id: "rtc_1", reason: "bye" } });
  const got = await collect(call.events(), 1);
  expectEqual(
    "events",
    "an empty message before closed",
    got.map((event) => event.type),
    ["closed"],
  );
});

test("a stream transcription message with no known member is skipped", async () => {
  const stream = new ScriptedStream(
    fake,
    "StreamingService.StreamTranscribe",
    (message, scripted) => {
      if (memberOf(message) === "config") scripted.send({ ready: {} });
    },
  );
  const session = await client.streamTranscription();
  stream.send({});
  stream.send({ speech_started: { timestamp_ms: 3 } });
  const got = await collect(session.events(), 1);
  expectEqual("events", "an empty message before speech_started", got, [
    { type: "speech_started", ms: 3 },
  ]);
});

test("a known member with an out-of-range 64-bit field ends the call with protocol", async () => {
  const stream = new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") scripted.send({ session_created: {} });
  });
  const conversation = await client.converse();
  stream.send({ audio_suspend: { response_id: "r", candidate_id: "9007199254740993" } });
  await expectVoxError(
    "malformed audio_suspend",
    "candidate_id 2^53+1",
    () => collect(conversation.events(), 5),
    { kind: "protocol" },
  );
});

test("a malformed message before session_created fails the opener with protocol", async () => {
  new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") {
      scripted.send({ audio_suspend: { response_id: "r", candidate_id: "9007199254740993" } });
    }
  });
  await expectVoxError(
    "malformed first message",
    "audio_suspend before created",
    () => client.converse(),
    {
      kind: "protocol",
    },
  );
});
