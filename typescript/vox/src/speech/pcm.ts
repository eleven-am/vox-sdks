import { protocolError } from "../errors.js";

const FLOAT32_BYTES = 4;
const PCM16_MAX = 32767;

/**
 * Converts little-endian float32 mono samples to little-endian PCM16.
 *
 * Each sample is clamped to [-1, 1], scaled by 32767 and rounded half away from zero.
 *
 * @param float32 - The samples as Vox sends them.
 * @returns The same samples as signed 16-bit little-endian PCM.
 * @throws {VoxError} `protocol` when the byte length is not a multiple of 4 or a sample is not finite.
 */
export function float32ToPcm16(float32: Uint8Array): Uint8Array {
  if (float32.byteLength % FLOAT32_BYTES !== 0) {
    throw protocolError(`audio chunk of ${float32.byteLength} bytes is not whole float32 samples`);
  }
  const input = new DataView(float32.buffer, float32.byteOffset, float32.byteLength);
  const output = Buffer.alloc((float32.byteLength / FLOAT32_BYTES) * 2);
  for (let index = 0; index < output.length / 2; index += 1) {
    const raw = input.getFloat32(index * FLOAT32_BYTES, true);
    if (!Number.isFinite(raw)) throw protocolError("an audio chunk contains a non-finite sample");
    const sample = Math.min(1, Math.max(-1, raw));
    const scaled = Math.sign(sample) * Math.round(Math.abs(sample) * PCM16_MAX);
    output.writeInt16LE(scaled, index * 2);
  }
  return output;
}
