import { expectVoxError } from "./expect.js";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client, EncodedFormat } from "../src/index.js";
import { fail, FakeVox } from "./fake-vox.js";

const PCM = "old";
const WRONG_FINAL = "wrong";
const MISSING_FINAL = "missing";
const EXTRA = "extra";
const LATE = "late";
const UNKNOWN = "unknown";
const OMITTED = "omitted";
const EMPTY = "empty";

let fake: FakeVox;
let client: Client;
before(async () => {
  fake = await FakeVox.start();
  client = new Client({ endpoint: fake.endpoint });
  fake.serverStream(
    "SynthesisService.Synthesize",
    (request: { input: string; format: string }, call) => {
      const { input, format } = request;
      if (input === EMPTY) {
        call.end();
        return;
      }
      const first = {
        ...echo(input, format),
        audio: Buffer.from([255, 0]),
        sample_rate: 24000,
      };
      call.write(first);
      const last = {
        ...first,
        audio: Buffer.from([2]),
        format: input === WRONG_FINAL ? "SPEECH_FORMAT_PCM" : format,
        is_final: true,
      };
      if (input !== MISSING_FINAL) call.write(last);
      if (input === EXTRA) call.write(last);
      if (input === LATE) call.emit("error", fail(14, "interrupted"));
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

function echo(input: string, format: string) {
  if (input === OMITTED) return {};
  if (input === UNKNOWN) return { format: 3 };
  return { format: input === PCM ? "SPEECH_FORMAT_PCM" : format };
}

for (const [input, scenario] of [
  [PCM, "a PCM echo for an Opus request"],
  [UNKNOWN, "an unknown echo"],
  [OMITTED, "an omitted echo"],
  [WRONG_FINAL, "a wrong echo on the final chunk"],
  [MISSING_FINAL, "a stream without a final chunk"],
  [EXTRA, "audio after a final chunk"],
  [EMPTY, "an empty stream"],
] as const) {
  test(`${scenario} is a protocol error`, async () => {
    await assert.rejects(client.synthesizeFile(input, EncodedFormat.OPUS), { kind: "protocol" });
  });
}

test("late RPC failure prevents delivery of the final chunk", async () => {
  const stream = client.synthesizeEncoded(LATE, EncodedFormat.MP3);
  assert.equal((await stream.next()).value?.isFinal, false);
  await expectVoxError("final chunk", LATE, () => stream.next(), { kind: "rpc", code: 14 });
});

test("late RPC failure never completes the file", async () => {
  await expectVoxError(
    "late trailers",
    LATE,
    () => client.synthesizeFile(LATE, EncodedFormat.MP3),
    { kind: "rpc", code: 14 },
  );
});
