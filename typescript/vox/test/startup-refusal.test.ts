import { afterEach, beforeEach, test } from "node:test";
import { Client } from "../src/index.js";
import { expectVoxError } from "./expect.js";
import { FakeVox } from "./fake-vox.js";
import { memberOf, ScriptedStream } from "./scripted-stream.js";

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

test("an error answering attach fails with rejected, never protocol", async () => {
  new ScriptedStream(fake, "RtcService.Control", (message, scripted) => {
    if (memberOf(message) === "attach") {
      scripted.send({
        error: { code: "command_invalid", message: "not your session", recoverable: false },
      });
    }
  });
  await expectVoxError("attach refused", "error before attached", () => client.attachRtc("rtc_9"), {
    kind: "rejected",
    code: "command_invalid",
    message: "not your session",
    recoverable: false,
  });
});

test("an unrecognised error code is kept as unknown in rejected", async () => {
  new ScriptedStream(fake, "ConversationService.Converse", (message, scripted) => {
    if (memberOf(message) === "session_update") {
      scripted.send({ error: { code: "quota_exceeded", message: "slow down", recoverable: true } });
    }
  });
  await expectVoxError("future code", "quota_exceeded", () => client.converse(), {
    kind: "rejected",
    code: { unknown: "quota_exceeded" },
    message: "slow down",
    recoverable: true,
  });
});
