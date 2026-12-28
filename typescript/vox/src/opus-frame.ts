const MAX_OPUS_PACKET_BYTES = 1275;
const OPUS_SAMPLE_RATES_HZ: readonly number[] = [8000, 12000, 16000, 24000, 48000];
const DEFAULT_OPUS_SAMPLE_RATE_HZ = 48000;
const DEFAULT_OPUS_CHANNELS = 1;
const OPUS_CHANNEL_COUNTS: readonly number[] = [1, 2];

/** The sample rate and channel count Vox decodes an Opus frame with. */
export interface OpusFormat {
  readonly sampleRate: number;
  readonly channels: number;
}

/**
 * Checks the arguments of one Opus frame against what Vox accepts and fills
 * Vox's defaults: a zero rate is 48 kHz and zero channels is mono, each on its own.
 *
 * @param packet - The Opus packet.
 * @param sampleRate - The decoded sample rate, or 0 for 48000.
 * @param channels - The channel count, or 0 for 1.
 * @returns The format to send.
 * @throws {RangeError} When the packet is empty or over 1275 bytes, the rate is not one of
 *   8000, 12000, 16000, 24000 or 48000 Hz, or the channel count is not 1 or 2.
 */
export function opusFormat(packet: Uint8Array, sampleRate: number, channels: number): OpusFormat {
  if (packet.length === 0 || packet.length > MAX_OPUS_PACKET_BYTES) {
    throw new RangeError(
      `an Opus packet must be 1 to ${String(MAX_OPUS_PACKET_BYTES)} bytes, got ${String(packet.length)}`,
    );
  }
  const rate = sampleRate === 0 ? DEFAULT_OPUS_SAMPLE_RATE_HZ : sampleRate;
  if (!OPUS_SAMPLE_RATES_HZ.includes(rate)) {
    throw new RangeError(
      `an Opus sampleRate must be 0 or one of ${OPUS_SAMPLE_RATES_HZ.join(", ")} Hz, got ${String(sampleRate)}`,
    );
  }
  const count = channels === 0 ? DEFAULT_OPUS_CHANNELS : channels;
  if (!OPUS_CHANNEL_COUNTS.includes(count)) {
    throw new RangeError(`Opus channels must be 0, 1 or 2, got ${String(channels)}`);
  }
  return { sampleRate: rate, channels: count };
}
