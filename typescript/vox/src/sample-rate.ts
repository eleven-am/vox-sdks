const MIN_SAMPLE_RATE_HZ = 8000;
const MAX_SAMPLE_RATE_HZ = 48000;

/**
 * Checks the sample rate a caller configures for a session or stream.
 *
 * @param sampleRate - The rate in Hz, or undefined or 0 for Vox's default.
 * @returns The wire value: the rate, or 0 for Vox's default.
 * @throws {RangeError} When the rate is not 0 or an integer from 8000 to 48000.
 */
export function configuredSampleRate(sampleRate: number | undefined): number {
  return sampleRate === undefined || sampleRate === 0 ? 0 : pcmSampleRate(sampleRate);
}

/**
 * Checks the sample rate a caller gives for one chunk of PCM audio.
 *
 * @param sampleRate - The rate in Hz, or undefined to use the stream's configured rate.
 * @returns The wire value: the rate, or 0 for the configured rate.
 * @throws {RangeError} When the rate is not an integer from 8000 to 48000.
 */
export function pcmSampleRate(sampleRate: number | undefined): number {
  if (sampleRate === undefined) return 0;
  const valid =
    Number.isInteger(sampleRate) &&
    sampleRate >= MIN_SAMPLE_RATE_HZ &&
    sampleRate <= MAX_SAMPLE_RATE_HZ;
  if (!valid) {
    throw new RangeError(
      `sampleRate must be an integer from ${String(MIN_SAMPLE_RATE_HZ)} to ${String(MAX_SAMPLE_RATE_HZ)} Hz, got ${String(sampleRate)}`,
    );
  }
  return sampleRate;
}
