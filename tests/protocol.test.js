import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MessageType,
  RecordingFormat,
  RecordingStatus,
  canTransition,
  createIdleState,
  isBusyStatus,
  isMessage,
  normalizeState,
  recordingElapsedMs
} from '../shared/protocol.js';

test('idle state has no active or recoverable recording', () => {
  assert.deepEqual(createIdleState(), {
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
  });
});

test('microphone defaults on but preserves an explicit opt-out', () => {
  assert.equal(normalizeState({}).includeMicrophone, true);
  assert.equal(normalizeState({ includeMicrophone: false }).includeMicrophone, false);
});

test('output format defaults to WebM and accepts MP3', () => {
  assert.equal(normalizeState({}).format, RecordingFormat.WEBM);
  assert.equal(normalizeState({ format: RecordingFormat.MP3 }).format, RecordingFormat.MP3);
  assert.equal(normalizeState({ format: 'wav' }).format, RecordingFormat.WEBM);
});

test('legacy recording state is normalized', () => {
  const state = normalizeState({ isRecording: true, startTime: 123 });

  assert.equal(state.status, RecordingStatus.RECORDING);
  assert.equal(state.isRecording, true);
  assert.equal(state.startTime, 123);
});

test('status is authoritative over a stale boolean', () => {
  const state = normalizeState({
    status: RecordingStatus.DOWNLOADING,
    isRecording: true
  });

  assert.equal(state.status, RecordingStatus.DOWNLOADING);
  assert.equal(state.isRecording, false);
  assert.equal(isBusyStatus(state.status), true);
});

test('recoverable legacy errors remain retryable unless explicitly disabled', () => {
  assert.equal(normalizeState({ recoverable: true }).canRetryDownload, true);
  assert.equal(normalizeState({ recoverable: true, canRetryDownload: false }).canRetryDownload, false);
});

test('a null duration does not freeze the live recording timer at zero', () => {
  assert.equal(recordingElapsedMs({
    status: RecordingStatus.RECORDING,
    startTime: 1_000,
    durationMs: null
  }, 6_000), 5_000);
  assert.equal(recordingElapsedMs({
    status: RecordingStatus.ERROR,
    startTime: 1_000,
    stoppedAt: 4_500,
    durationMs: null
  }, 9_000), 3_500);
  assert.equal(recordingElapsedMs({
    status: RecordingStatus.DOWNLOADING,
    startTime: 1_000,
    durationMs: 2_000
  }, 9_000), 2_000);
});

test('only lifecycle transition states are busy', () => {
  assert.equal(isBusyStatus(RecordingStatus.STARTING), true);
  assert.equal(isBusyStatus(RecordingStatus.STOPPING), true);
  assert.equal(isBusyStatus(RecordingStatus.FINALIZING), true);
  assert.equal(isBusyStatus(RecordingStatus.DOWNLOADING), true);
  assert.equal(isBusyStatus(RecordingStatus.IDLE), false);
  assert.equal(isBusyStatus(RecordingStatus.RECORDING), false);
  assert.equal(isBusyStatus(RecordingStatus.ERROR), false);
});

test('state machine blocks unsafe overlap transitions', () => {
  assert.equal(
    canTransition(RecordingStatus.IDLE, RecordingStatus.STARTING),
    true
  );
  assert.equal(
    canTransition(RecordingStatus.STOPPING, RecordingStatus.FINALIZING),
    true
  );
  assert.equal(
    canTransition(RecordingStatus.DOWNLOADING, RecordingStatus.IDLE),
    true
  );
  assert.equal(
    canTransition(RecordingStatus.STOPPING, RecordingStatus.STARTING),
    false
  );
  assert.equal(
    canTransition(RecordingStatus.DOWNLOADING, RecordingStatus.RECORDING),
    false
  );
});

test('message guard rejects malformed payloads', () => {
  assert.equal(isMessage(null, MessageType.GET_STATE), false);
  assert.equal(isMessage({}, MessageType.GET_STATE), false);
  assert.equal(
    isMessage({ type: MessageType.GET_STATE }, MessageType.GET_STATE),
    true
  );
});
