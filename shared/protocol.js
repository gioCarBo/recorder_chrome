export const RecordingStatus = Object.freeze({
  IDLE: 'IDLE',
  STARTING: 'STARTING',
  RECORDING: 'RECORDING',
  STOPPING: 'STOPPING',
  FINALIZING: 'FINALIZING',
  DOWNLOADING: 'DOWNLOADING',
  ERROR: 'ERROR'
});

export const RecordingFormat = Object.freeze({
  WEBM: 'webm',
  MP3: 'mp3'
});

export function normalizeRecordingFormat(value) {
  return Object.values(RecordingFormat).includes(value)
    ? value
    : RecordingFormat.WEBM;
}

export const MessageType = Object.freeze({
  DISCARD_RECORDING: 'DISCARD_RECORDING',
  ERROR: 'ERROR',
  GET_RECORDING_STATUS: 'GET_RECORDING_STATUS',
  GET_STATE: 'GET_STATE',
  LEVEL_UPDATE: 'LEVEL_UPDATE',
  PREPARE_DOWNLOAD: 'PREPARE_DOWNLOAD',
  RECORDING_COMPLETE: 'RECORDING_COMPLETE',
  RELEASE_RECORDING: 'RELEASE_RECORDING',
  RETRY_DOWNLOAD: 'RETRY_DOWNLOAD',
  SET_LEVEL_MONITORING: 'SET_LEVEL_MONITORING',
  START_RECORDING: 'START_RECORDING',
  STATE_CHANGED: 'STATE_CHANGED',
  STOP_RECORDING: 'STOP_RECORDING'
});

export const MessageTarget = Object.freeze({
  BACKGROUND: 'background',
  OFFSCREEN: 'offscreen',
  POPUP: 'popup'
});

export const POPUP_PORT_NAME = 'recorder-popup';

const KNOWN_STATUSES = new Set(Object.values(RecordingStatus));

const ALLOWED_TRANSITIONS = Object.freeze({
  [RecordingStatus.IDLE]: new Set([
    RecordingStatus.STARTING,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.STARTING]: new Set([
    RecordingStatus.IDLE,
    RecordingStatus.RECORDING,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.RECORDING]: new Set([
    RecordingStatus.STOPPING,
    RecordingStatus.FINALIZING,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.STOPPING]: new Set([
    RecordingStatus.FINALIZING,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.FINALIZING]: new Set([
    RecordingStatus.DOWNLOADING,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.DOWNLOADING]: new Set([
    RecordingStatus.IDLE,
    RecordingStatus.ERROR
  ]),
  [RecordingStatus.ERROR]: new Set([
    RecordingStatus.IDLE,
    RecordingStatus.FINALIZING,
    RecordingStatus.DOWNLOADING
  ])
});

export function createIdleState() {
  return {
    status: RecordingStatus.IDLE,
    isRecording: false,
    format: RecordingFormat.WEBM,
    includeMicrophone: true,
    startTime: null,
    stoppedAt: null,
    durationMs: null,
    recordingTabId: null,
    recordingId: null,
    error: null,
    recoverable: false,
    canRetryDownload: false,
    downloadId: null,
    filename: null,
    blobUrl: null
  };
}

export function normalizeState(value) {
  const idle = createIdleState();
  if (!value || typeof value !== 'object') return idle;

  const status = KNOWN_STATUSES.has(value.status)
    ? value.status
    : value.isRecording
      ? RecordingStatus.RECORDING
      : RecordingStatus.IDLE;
  const format = normalizeRecordingFormat(value.format);

  return {
    ...idle,
    ...value,
    status,
    format,
    isRecording: status === RecordingStatus.RECORDING,
    includeMicrophone: value.includeMicrophone !== false,
    canRetryDownload: Boolean(value.canRetryDownload ?? value.recoverable)
  };
}

export function isBusyStatus(status) {
  return [
    RecordingStatus.STARTING,
    RecordingStatus.STOPPING,
    RecordingStatus.FINALIZING,
    RecordingStatus.DOWNLOADING
  ].includes(status);
}

export function recordingElapsedMs(state, now = Date.now(), fallback = 0) {
  const startTime = Number(state?.startTime);
  if (!Number.isFinite(startTime) || startTime <= 0) return 0;

  if (state.durationMs !== null && typeof state.durationMs !== 'undefined') {
    const duration = Number(state.durationMs);
    if (Number.isFinite(duration) && duration >= 0) return duration;
  }

  const stoppedAt = Number(state.stoppedAt ?? state.endTime);
  if (Number.isFinite(stoppedAt) && stoppedAt > 0) {
    return Math.max(0, stoppedAt - startTime);
  }

  if ([RecordingStatus.RECORDING, RecordingStatus.STOPPING].includes(state.status)) {
    return Math.max(0, now - startTime);
  }
  return Math.max(0, Number(fallback) || 0);
}

export function canTransition(from, to) {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}

export function isMessage(message, type) {
  return Boolean(
    message &&
    typeof message === 'object' &&
    message.type === type
  );
}
