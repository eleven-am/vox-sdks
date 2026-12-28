import { test } from "node:test";
import { float32ToPcm16 } from "../src/speech/pcm.js";
import { expectEqual, expectVoxError } from "./expect.js";

function convert(samples: number[]): number[] {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4));
  const pcm = Buffer.from(float32ToPcm16(bytes));
  return samples.map((_sample, index) => pcm.readInt16LE(index * 2));
}

test("samples are clamped to [-1, 1] before scaling", () => {
  const input = [2, -2, 1, -1, 0, 1e30, -1e30];
  expectEqual("clamping", input, convert(input), [32767, -32767, 32767, -32767, 0, 32767, -32767]);
});

test("scaled samples round half away from zero", () => {
  const input = [0.5, -0.5, 2 ** -16, -(2 ** -16), 0.25];
  expectEqual("rounding", input, convert(input), [16384, -16384, 0, 0, 8192]);
});

test("a chunk whose length is not a multiple of 4 is a protocol error", async () => {
  for (const length of [1, 2, 3, 5, 7]) {
    await expectVoxError("chunk length", length, () => float32ToPcm16(new Uint8Array(length)), {
      kind: "protocol",
    });
  }
});

test("a non-finite sample is a protocol error", async () => {
  for (const sample of [Number.NaN, Infinity, -Infinity]) {
    const bytes = Buffer.alloc(4);
    bytes.writeFloatLE(sample, 0);
    await expectVoxError("non-finite sample", sample, () => float32ToPcm16(bytes), {
      kind: "protocol",
    });
  }
});
