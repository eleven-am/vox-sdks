import { expectVoxError } from "./expect.js";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client, EncodedFormat } from "../src/index.js";
import { fail, FakeVox } from "./fake-vox.js";

let fake: FakeVox;
let client: Client;
before(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
  fake.serverStream(
    "SynthesisService.Synthesize",
    (request: { input: string; format: string }, call) => {
      const { input, format } = request;
      const first = {
        format: input === "old" ? "SPEECH_FORMAT_PCM" : format,
        audio: Buffer.from([255, 0]),
        sample_rate: 24000,
      };
      call.write(first);
      const last = {
        ...first,
        audio: Buffer.from([2]),
        format: input === "wrong" ? "SPEECH_FORMAT_PCM" : format,
        is_final: true,
      };
      if (input !== "missing") call.write(last);
      if (input === "extra") call.write(last);
      if (input === "late") call.emit("error", fail(14, "interrupted"));
      else call.end();
    },
  );
});
after(async () => {
  client.close();
  await fake.stop();
});

test("MP3 and Ogg Opus bytes survive chunk boundaries", async () => {
  for (const format of [EncodedFormat.MP3, EncodedFormat.OPUS]) {
    const bytes = await client.synthesizeFile("hi", format);
    assert.deepEqual([...bytes], [255, 0, 2]);
  }
});

test("only the last successful chunk is final", async () => {
  const stream = client.synthesizeEncoded("hi", EncodedFormat.MP3);
  assert.equal((await stream.next()).value?.isFinal, false);
  assert.equal((await stream.next()).value?.isFinal, true);
  assert.equal((await stream.next()).done, true);
});

for (const input of ["old", "wrong", "missing", "extra"]) {
  test(`bad encoded reply: ${input}`, async () => {
    await assert.rejects(client.synthesizeFile(input, EncodedFormat.OPUS), { kind: "protocol" });
  });
}

test("late RPC failure never completes the file", async () => {
  await expectVoxError(
    "late trailers",
    "late",
    () => client.synthesizeFile("late", EncodedFormat.MP3),
    { kind: "rpc", code: 14 },
  );
});
