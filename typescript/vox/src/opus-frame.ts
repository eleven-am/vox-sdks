const MAX_OPUS_PACKET_BYTES = 1275;
const OPUS_SAMPLE_RATES_HZ: readonly number[] = [8000, 12000, 16000, 24000, 48000];
const OPUS_CHANNEL_COUNTS: readonly number[] = [1, 2];

/**
 * Checks the arguments of one Opus frame against what Vox accepts.
 *
 * @param packet - The Opus packet.
 * @param sampleRate - The decoded sample rate.
 * @param channels - The channel count.
 * @throws {RangeError} When the packet is empty or over 1275 bytes, the rate is not one of
 *   8000, 12000, 16000, 24000 or 48000 Hz, or the channel count is not 1 or 2.
 */
export function checkOpusFrame(packet: Uint8Array, sampleRate: number, channels: number): void {
  if (packet.length === 0 || packet.length > MAX_OPUS_PACKET_BYTES) {
    throw new RangeError(
      `an Opus packet must be 1 to ${String(MAX_OPUS_PACKET_BYTES)} bytes, got ${String(packet.length)}`,
    );
  }
  if (!OPUS_SAMPLE_RATES_HZ.includes(sampleRate)) {
    throw new RangeError(
      `an Opus sampleRate must be one of ${OPUS_SAMPLE_RATES_HZ.join(", ")} Hz, got ${String(sampleRate)}`,
    );
  }
  if (!OPUS_CHANNEL_COUNTS.includes(channels)) {
    throw new RangeError(`Opus channels must be 1 or 2, got ${String(channels)}`);
  }
}
