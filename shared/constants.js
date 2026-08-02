/** Audio capture, encoding, and metering defaults. */
export const AUDIO_CONFIG = Object.freeze({
  SAMPLE_RATE: 48_000,
  AUDIO_BITS_PER_SECOND: 128_000,
  MP3_BITRATE_KBPS: 128,
  RECORDING_CHUNK_INTERVAL: 500,
  LEVEL_UPDATE_INTERVAL: 100,
  LEVEL_SAMPLE_COUNT: 512
});
