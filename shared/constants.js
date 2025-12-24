/**
 * Shared constants for the Tab & Mic Audio Recorder extension.
 * These values are used across multiple components for consistency.
 */

// Audio configuration
export const AUDIO_CONFIG = {
  /**
   * Sample rate in Hz. 48kHz is the standard for high-quality audio
   * and matches the default sample rate of most modern audio devices.
   */
  SAMPLE_RATE: 48000,
  
  /**
   * Audio bitrate for the MediaRecorder output.
   * 128kbps provides good quality for voice and general audio.
   */
  AUDIO_BITS_PER_SECOND: 128000,
  
  /**
   * Batch size for mic audio processing in samples.
   * 2048 samples = ~42ms at 48kHz.
   * This balances latency vs message passing overhead.
   */
  MIC_BATCH_SIZE: 2048,
  
  /**
   * Ring buffer size for audio mixing in samples.
   * 8192 samples = ~170ms at 48kHz.
   * Provides buffer against network/processing jitter.
   */
  RING_BUFFER_SIZE: 8192,
  
  /**
   * Pre-buffer threshold before starting audio output.
   * 2048 samples = ~42ms at 48kHz.
   * Prevents initial audio glitches by buffering before playback.
   */
  PRE_BUFFER_THRESHOLD: 2048,
  
  /**
   * Number of samples to fade during buffer underrun.
   * Prevents audio clicks when buffer runs dry.
   */
  UNDERRUN_FADE_LENGTH: 32,
  
  /**
   * Interval for collecting MediaRecorder data chunks in ms.
   * Smaller values = more responsive, larger = more efficient.
   */
  RECORDING_CHUNK_INTERVAL: 500,
  
  /**
   * Interval for audio level monitoring updates in ms.
   */
  LEVEL_UPDATE_INTERVAL: 100,
  
  /**
   * Number of samples to keep for mic level monitoring.
   */
  LEVEL_SAMPLE_COUNT: 512
};

// Message retry configuration
export const RETRY_CONFIG = {
  /**
   * Maximum number of retry attempts for content script messaging.
   */
  MAX_ATTEMPTS: 3,
  
  /**
   * Delay between retry attempts in ms.
   */
  RETRY_DELAY_MS: 100
};

// Blob cleanup configuration  
export const CLEANUP_CONFIG = {
  /**
   * Delay before revoking blob URLs in ms.
   * Allows time for download to complete.
   */
  BLOB_REVOKE_DELAY_MS: 60000
};

// URLs that cannot be captured
export const NON_CAPTURABLE_URL_PATTERNS = [
  'chrome://',
  'chrome-extension://',
  'devtools://',
  'edge://',
  'about:',
  'chrome.google.com/webstore'
];
