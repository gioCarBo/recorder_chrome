import {
  MessageTarget,
  MessageType,
  POPUP_PORT_NAME,
  normalizeRecordingFormat,
  RecordingStatus as STATUS,
  createIdleState,
  normalizeState as normalizeRecordingState
} from '../shared/protocol.js';
import { RecorderDB } from '../shared/db.js';

const OFFSCREEN_PATH = 'offscreen/offscreen.html';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);
const POPUP_URL = chrome.runtime.getURL('popup/popup.html');
const STATE_KEY = 'recordingState';

const DEFAULT_STATE = Object.freeze(createIdleState());
const recoveryDB = new RecorderDB();

let creatingOffscreen = null;
let commandQueue = Promise.resolve();
let completionQueue = Promise.resolve();
const popupPorts = new Set();

function serializeCommand(command) {
  const result = commandQueue.then(command, command);
  commandQueue = result.catch(() => {});
  return result;
}

function serializeCompletion(command) {
  const result = completionQueue.then(command, command);
  completionQueue = result.catch(() => {});
  return result;
}

function normalizeState(state = {}) {
  return normalizeRecordingState(state);
}

async function getState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return normalizeState(stored[STATE_KEY]);
}

async function replaceState(state) {
  const normalized = normalizeState(state);
  await chrome.storage.local.set({ [STATE_KEY]: normalized });
  await updateActionIndicator(normalized);
  notifyPopup({ type: MessageType.STATE_CHANGED, state: normalized });
  return normalized;
}

async function updateState(updates) {
  return replaceState({ ...(await getState()), ...updates });
}

async function resetState() {
  return replaceState(DEFAULT_STATE);
}

function notifyPopup(message) {
  for (const port of [...popupPorts]) {
    try {
      port.postMessage(message);
    } catch {
      popupPorts.delete(port);
    }
  }
}

async function updateActionIndicator(state) {
  if (!chrome.action) return;

  const indicators = {
    [STATUS.IDLE]: { text: '', color: '#2ed573', title: 'Ready to record' },
    [STATUS.STARTING]: { text: '…', color: '#ffa502', title: 'Starting recording' },
    [STATUS.RECORDING]: {
      text: 'REC',
      color: '#ff4757',
      title: state.includeMicrophone ? 'Recording tab and microphone' : 'Recording tab audio'
    },
    [STATUS.STOPPING]: { text: '…', color: '#ffa502', title: 'Stopping recording' },
    [STATUS.FINALIZING]: { text: '…', color: '#ffa502', title: 'Finalizing recording' },
    [STATUS.DOWNLOADING]: { text: '↓', color: '#1e90ff', title: 'Saving recording' },
    [STATUS.ERROR]: { text: '!', color: '#ff4757', title: 'Recording needs attention' }
  };
  const indicator = indicators[state.status] || indicators[STATUS.ERROR];

  try {
    await Promise.all([
      chrome.action.setBadgeText({ text: indicator.text }),
      chrome.action.setBadgeBackgroundColor({ color: indicator.color }),
      chrome.action.setTitle({ title: indicator.title })
    ]);
  } catch (error) {
    console.warn('[Background] Could not update action indicator:', errorMessage(error));
  }
}

function errorMessage(error, fallback = 'Unexpected error') {
  return error instanceof Error ? error.message : String(error || fallback);
}

function stoppedTiming(state, stoppedAt = Date.now()) {
  const startTime = Number(state.startTime);
  return {
    stoppedAt,
    durationMs: Number.isFinite(startTime) ? Math.max(0, stoppedAt - startTime) : null
  };
}

function offscreenResponseError(response, fallback) {
  const error = new Error(response?.error || fallback);
  error.canRetryDownload = response?.retryable !== false;
  return error;
}

function isExtensionSender(sender) {
  return sender?.id === chrome.runtime.id;
}

function isPopupSender(sender) {
  return isExtensionSender(sender) && sender.url === POPUP_URL;
}

function isOffscreenSender(sender) {
  return isExtensionSender(sender) && sender.url === OFFSCREEN_URL;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRecordingId(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128;
}

function isBlobUrl(value) {
  return typeof value === 'string' &&
    value.startsWith(`blob:${chrome.runtime.getURL('')}`);
}

function safeFilename(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return `recording_${new Date().toISOString().replace(/[:.]/g, '-')}.webm`;
  }

  const sanitized = value
    .slice(0, 240)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '');
  return sanitized || 'recording.webm';
}

async function offscreenContexts() {
  return chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [OFFSCREEN_URL]
  });
}

async function hasOffscreenDocument() {
  return (await offscreenContexts()).length > 0;
}

async function setupOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }

  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      // Do not use AUDIO_PLAYBACK here: Chrome may close documents with that
      // reason after 30 seconds without audible output, including silent tabs.
      reasons: ['USER_MEDIA', 'BLOBS'],
      justification: 'Capture tab audio and optional microphone audio, retain the recording blob, and keep captured tab audio audible.'
    }).finally(() => {
      creatingOffscreen = null;
    });
  }

  await creatingOffscreen;
}

async function closeOffscreenDocument() {
  if (creatingOffscreen) {
    await creatingOffscreen.catch(() => {});
  }
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

async function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ ...message, target: MessageTarget.OFFSCREEN });
}

async function safeSendToOffscreen(message) {
  try {
    return await sendToOffscreen(message);
  } catch (error) {
    console.warn('[Background] Offscreen message failed:', message.type, errorMessage(error));
    return null;
  }
}

async function setLevelMonitoring(enabled) {
  if (!(await hasOffscreenDocument())) {
    return;
  }
  await safeSendToOffscreen({ type: MessageType.SET_LEVEL_MONITORING, enabled });
}

async function getOffscreenRecordingStatus(recordingId) {
  if (!isRecordingId(recordingId) || !(await hasOffscreenDocument())) {
    return null;
  }
  const response = await safeSendToOffscreen({
    type: MessageType.GET_RECORDING_STATUS,
    recordingId
  });
  return response?.success ? response : null;
}

async function storedRecordingSnapshot(recordingId) {
  if (!isRecordingId(recordingId)) {
    return { metadata: null, chunks: [] };
  }
  try {
    const metadata = await recoveryDB.getRecording(recordingId);
    const chunks = metadata ? await recoveryDB.getChunks(recordingId) : [];
    return { metadata, chunks };
  } catch (error) {
    console.warn('[Background] Could not inspect recording data:', errorMessage(error));
    return { metadata: null, chunks: [], inspectionFailed: true };
  }
}

async function finishConfirmedStartFailure(recordingId, message) {
  try {
    await recoveryDB.deleteRecording(recordingId);
  } catch (error) {
    const cleanupError = `${message}. Cleanup failed: ${errorMessage(error)}`;
    const state = await updateState({
      status: STATUS.ERROR,
      error: cleanupError,
      recoverable: true,
      canRetryDownload: false
    });
    return { success: false, error: cleanupError, state };
  }

  const state = await replaceState({ ...DEFAULT_STATE, error: message });
  return { success: false, error: message, state };
}

async function reconcileAmbiguousStart(recordingId, originalError) {
  const message = errorMessage(originalError, 'The recording start response was lost');
  const live = await getOffscreenRecordingStatus(recordingId);
  const current = await getState();
  if (current.recordingId !== recordingId) {
    return { success: false, error: message, state: current };
  }

  if (live?.found && live.active && live.state === STATUS.RECORDING) {
    const state = await updateState({
      status: STATUS.RECORDING,
      startTime: current.startTime || live.startedAt || Date.now(),
      error: null,
      recoverable: false,
      canRetryDownload: false
    });
    return { success: true, state, recovered: true };
  }

  const stored = await storedRecordingSnapshot(recordingId);
  if (live?.found || stored.metadata || stored.inspectionFailed) {
    const hasAudio = stored.chunks.length > 0;
    const state = await updateState({
      status: STATUS.ERROR,
      error: live?.error || `${message}. The session was preserved for recovery`,
      recoverable: true,
      canRetryDownload: hasAudio,
      filename: live?.filename || stored.metadata?.filename || current.filename
    });
    notifyPopup({ type: MessageType.ERROR, error: state.error, recoverable: true });
    return { success: false, error: state.error, state };
  }

  return finishConfirmedStartFailure(recordingId, message);
}

async function startRecording(tabId, includeMicrophone = true, format) {
  const state = await getState();
  if (state.status !== STATUS.IDLE) {
    return { success: false, error: `Cannot start while recorder is ${state.status}` };
  }
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { success: false, error: 'Invalid tab ID' };
  }

  const recordingId = globalThis.crypto.randomUUID();
  const shouldIncludeMicrophone = includeMicrophone !== false;
  const recordingFormat = normalizeRecordingFormat(format);
  await replaceState({
    ...DEFAULT_STATE,
    status: STATUS.STARTING,
    recordingTabId: tabId,
    recordingId,
    includeMicrophone: shouldIncludeMicrophone,
    format: recordingFormat
  });

  let streamId;
  try {
    await setupOffscreenDocument();
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (error) {
    return finishConfirmedStartFailure(
      recordingId,
      errorMessage(error, 'Failed to prepare the recording')
    );
  }

  let response;
  try {
    // START is side-effecting and the stream id is single-use. A lost response
    // is reconciled through GET_RECORDING_STATUS; the command is never retried.
    response = await sendToOffscreen({
      type: MessageType.START_RECORDING,
      streamId,
      recordingId,
      includeMicrophone: shouldIncludeMicrophone,
      format: recordingFormat
    });
  } catch (error) {
    return reconcileAmbiguousStart(recordingId, error);
  }

  if (!response?.success) {
    return finishConfirmedStartFailure(
      recordingId,
      response?.error || 'Offscreen document did not start recording'
    );
  }

  const currentState = await getState();
  if (currentState.recordingId !== recordingId) {
    return reconcileAmbiguousStart(recordingId, new Error('Recording start was superseded'));
  }
  if (currentState.status === STATUS.ERROR) {
    return { success: false, error: currentState.error, state: currentState };
  }
  if (currentState.status !== STATUS.STARTING) {
    return { success: true, state: currentState };
  }

  const nextState = await updateState({
    status: STATUS.RECORDING,
    startTime: Date.now(),
    error: null,
    recoverable: false,
    canRetryDownload: false
  });
  if (popupPorts.size > 0) {
    await setLevelMonitoring(true);
  }
  return { success: true, state: nextState };
}

async function stopRecording() {
  const state = await getState();
  if (state.status !== STATUS.RECORDING || !isRecordingId(state.recordingId)) {
    return { success: false, error: `Cannot stop while recorder is ${state.status}` };
  }

  await updateState({
    status: STATUS.STOPPING,
    ...stoppedTiming(state),
    error: null,
    recoverable: false,
    canRetryDownload: false
  });
  try {
    const response = await sendToOffscreen({
      type: MessageType.STOP_RECORDING,
      recordingId: state.recordingId
    });
    if (!response?.success) {
      throw new Error(response?.error || 'Offscreen document did not stop recording');
    }

    return { success: true, state: await getState() };
  } catch (error) {
    const message = errorMessage(error, 'Failed to stop recording');
    const current = await getState();
    if (
      current.recordingId === state.recordingId &&
      [STATUS.FINALIZING, STATUS.DOWNLOADING].includes(current.status)
    ) {
      return { success: true, state: current, recovered: true };
    }
    const failedState = await updateState({
      status: STATUS.ERROR,
      error: message,
      recoverable: true,
      canRetryDownload: true
    });
    notifyPopup({ type: MessageType.ERROR, error: message, recoverable: true });
    return { success: false, error: message, state: failedState };
  }
}

async function startDownload(blobUrl, filename) {
  if (!isBlobUrl(blobUrl)) {
    throw new Error('Invalid recording blob URL');
  }

  const normalizedFilename = safeFilename(filename);
  await updateState({
    status: STATUS.FINALIZING,
    blobUrl,
    filename: normalizedFilename,
    downloadId: null,
    error: null,
    recoverable: true
  });

  const downloadId = await chrome.downloads.download({
    url: blobUrl,
    filename: normalizedFilename,
    saveAs: false
  });
  if (!Number.isInteger(downloadId)) {
    throw new Error('Chrome did not accept the recording download');
  }

  const state = await updateState({
    status: STATUS.DOWNLOADING,
    downloadId,
    error: null,
    recoverable: true
  });

  // Queue reconciliation behind the current START/STOP command. This lets the
  // offscreen RECORDING_COMPLETE message receive its response before a very
  // small completed download causes the document to be released.
  void serializeCommand(() => reconcileDownload(state)).catch(error => {
    console.error('[Background] Download reconciliation failed:', error);
  });
  return downloadId;
}

async function handleRecordingComplete(message) {
  let state = await getState();
  if (!isRecordingId(message.recordingId) || message.recordingId !== state.recordingId) {
    return { success: false, error: 'Stale or invalid recording completion' };
  }
  if (![STATUS.RECORDING, STATUS.STOPPING, STATUS.FINALIZING].includes(state.status)) {
    return { success: false, error: `Cannot finalize while recorder is ${state.status}` };
  }

  try {
    if (state.durationMs === null || !Number.isFinite(Number(state.durationMs))) {
      state = await updateState(stoppedTiming(state));
    }
    const downloadId = await startDownload(message.blobUrl, message.filename);
    return { success: true, downloadId };
  } catch (error) {
    const messageText = errorMessage(error, 'Failed to download recording');
    const failedState = await updateState({
      status: STATUS.ERROR,
      blobUrl: isBlobUrl(message.blobUrl) ? message.blobUrl : state.blobUrl,
      filename: safeFilename(message.filename || state.filename),
      error: messageText,
      recoverable: true,
      canRetryDownload: true
    });
    notifyPopup({ type: MessageType.ERROR, error: messageText, recoverable: true });
    return { success: false, error: messageText, state: failedState };
  }
}

async function completeDownload(state) {
  if (!isRecordingId(state.recordingId)) {
    return;
  }

  const releaseResponse = await safeSendToOffscreen({
    type: MessageType.RELEASE_RECORDING,
    recordingId: state.recordingId,
    blobUrl: state.blobUrl
  });
  await closeOffscreenDocument().catch(error => {
    console.warn('[Background] Failed to close completed offscreen document:', errorMessage(error));
  });
  if (!releaseResponse?.success) {
    await recoveryDB.deleteRecording(state.recordingId).catch(error => {
      console.warn('[Background] Failed to remove completed recording data:', errorMessage(error));
    });
  }
  await resetState();
}

async function markDownloadInterrupted(state, reason) {
  const message = reason || 'Recording download was interrupted';
  await updateState({
    status: STATUS.ERROR,
    error: message,
    recoverable: true,
    canRetryDownload: true
  });
  notifyPopup({ type: MessageType.ERROR, error: message, recoverable: true });
}

async function reconcileDownload(state) {
  if (!state) {
    state = await getState();
  }
  if (!Number.isInteger(state.downloadId)) {
    if (state.status === STATUS.DOWNLOADING) {
      await markDownloadInterrupted(state, 'Lost download tracking; the recording can be retried');
    }
    return getState();
  }

  const [download] = await chrome.downloads.search({ id: state.downloadId });
  const latestState = await getState();
  if (latestState.downloadId !== state.downloadId) {
    return latestState;
  }
  if (!download) {
    await markDownloadInterrupted(latestState, 'Download not found; the recording can be retried');
  } else if (download.state === 'complete') {
    await completeDownload(latestState);
  } else if (download.state === 'interrupted') {
    await markDownloadInterrupted(latestState, download.error || 'Recording download was interrupted');
  } else if (download.state === 'in_progress' && latestState.status !== STATUS.DOWNLOADING) {
    await updateState({
      status: STATUS.DOWNLOADING,
      error: null,
      recoverable: true,
      canRetryDownload: false
    });
  }
  return getState();
}

async function prepareDownloadArtifact(state) {
  if (isBlobUrl(state.blobUrl) && state.filename && await hasOffscreenDocument()) {
    return { blobUrl: state.blobUrl, filename: state.filename };
  }

  await setupOffscreenDocument();
  const response = await sendToOffscreen({
    type: MessageType.PREPARE_DOWNLOAD,
    recordingId: state.recordingId
  });
  if (!response?.success || !isBlobUrl(response.blobUrl)) {
    throw offscreenResponseError(response, 'The saved recording could not be prepared');
  }
  return { blobUrl: response.blobUrl, filename: safeFilename(response.filename || state.filename) };
}

async function retryDownload() {
  let state = await getState();
  if (state.status !== STATUS.ERROR || !state.recoverable || !isRecordingId(state.recordingId)) {
    return { success: false, error: 'No recoverable recording is available' };
  }

  if (Number.isInteger(state.downloadId)) {
    state = await reconcileDownload(state);
    if (state.status === STATUS.IDLE) {
      return { success: true, state };
    }
    if (state.status === STATUS.DOWNLOADING) {
      return { success: true, downloadId: state.downloadId, state };
    }
  }

  try {
    let artifact = await prepareDownloadArtifact(state);
    let downloadId;
    try {
      downloadId = await startDownload(artifact.blobUrl, artifact.filename);
    } catch (firstError) {
      // A blob URL may have become stale after a worker restart. Ask the
      // offscreen owner for a fresh URL before declaring the artifact lost.
      await setupOffscreenDocument();
      const response = await sendToOffscreen({
        type: MessageType.PREPARE_DOWNLOAD,
        recordingId: state.recordingId,
        refresh: true
      });
      if (!response?.success || !isBlobUrl(response.blobUrl)) {
        throw offscreenResponseError(response, 'The saved recording could not be refreshed');
      }
      if (response.blobUrl === artifact.blobUrl) {
        throw firstError;
      }
      artifact = { blobUrl: response.blobUrl, filename: safeFilename(response.filename || artifact.filename) };
      downloadId = await startDownload(artifact.blobUrl, artifact.filename);
    }
    return { success: true, downloadId, state: await getState() };
  } catch (error) {
    const message = errorMessage(error, 'Failed to retry recording download');
    const failedState = await updateState({
      status: STATUS.ERROR,
      error: message,
      recoverable: true,
      canRetryDownload: error.canRetryDownload !== false
    });
    notifyPopup({ type: MessageType.ERROR, error: message, recoverable: true });
    return { success: false, error: message, state: failedState };
  }
}

async function discardRecording() {
  const state = await getState();
  if ([STATUS.STARTING, STATUS.RECORDING, STATUS.STOPPING].includes(state.status)) {
    return { success: false, error: `Cannot discard while recorder is ${state.status}` };
  }
  if (state.status === STATUS.IDLE) {
    return { success: true, state };
  }

  if (Number.isInteger(state.downloadId)) {
    const [download] = await chrome.downloads.search({ id: state.downloadId }).catch(() => []);
    if (download?.state === 'in_progress') {
      await chrome.downloads.cancel(state.downloadId).catch(() => {});
    }
  }

  let discardedByOffscreen = false;
  if (await hasOffscreenDocument()) {
    const response = await safeSendToOffscreen({
      type: MessageType.DISCARD_RECORDING,
      recordingId: state.recordingId,
      blobUrl: state.blobUrl
    });
    discardedByOffscreen = response?.success === true;
  }
  await closeOffscreenDocument().catch(() => {});
  if (!discardedByOffscreen) {
    try {
      await recoveryDB.deleteRecording(state.recordingId);
    } catch (error) {
      const message = `Could not discard the saved recording: ${errorMessage(error)}`;
      const failedState = await updateState({
        status: STATUS.ERROR,
        error: message,
        recoverable: true,
        canRetryDownload: state.canRetryDownload
      });
      notifyPopup({ type: MessageType.ERROR, error: message, recoverable: true });
      return { success: false, error: message, state: failedState };
    }
  }

  return { success: true, state: await resetState() };
}

async function handleOffscreenError(message) {
  const state = await getState();
  if (!isRecordingId(message.recordingId) || message.recordingId !== state.recordingId) {
    return { success: false, error: 'Stale recording error' };
  }

  const text = typeof message.error === 'string' && message.error
    ? message.error
    : 'The recorder encountered an error';
  const recoverable = message.recoverable !== false;
  if (!recoverable) {
    const idleState = await replaceState({ ...DEFAULT_STATE, error: text });
    return { success: true, state: idleState };
  }
  const failedState = await updateState({
    status: STATUS.ERROR,
    ...(!state.stoppedAt && state.startTime ? stoppedTiming(state) : {}),
    error: text,
    recoverable,
    canRetryDownload: message.retryable !== false
  });
  notifyPopup({ type: MessageType.ERROR, error: text, recoverable });
  return { success: true, state: failedState };
}

async function recoverOrphanedRecording(state) {
  if (state.status !== STATUS.IDLE) {
    return state;
  }

  try {
    const recordings = await recoveryDB.listRecordings();
    const ordered = recordings
      .filter(recording => isRecordingId(recording.id))
      .sort((left, right) => (right.updatedAt || right.createdAt || 0) -
        (left.updatedAt || left.createdAt || 0));
    for (const recording of ordered) {
      const chunks = await recoveryDB.getChunks(recording.id);
      if (chunks.length === 0) {
        await recoveryDB.deleteRecording(recording.id);
        continue;
      }

      return replaceState({
        ...DEFAULT_STATE,
        status: STATUS.ERROR,
        recordingId: recording.id,
        includeMicrophone: recording.includeMicrophone !== false,
        format: normalizeRecordingFormat(recording.format),
        filename: recording.filename || null,
        error: 'An unfinished recording was found and can be downloaded or discarded',
        recoverable: true,
        canRetryDownload: true
      });
    }
    return state;
  } catch (error) {
    console.warn('[Background] Could not inspect recoverable recordings:', errorMessage(error));
    return state;
  }
}

async function recoverInterruptedLiveState(state, reason) {
  const stored = await storedRecordingSnapshot(state.recordingId);
  if (stored.chunks.length > 0) {
    return updateState({
      status: STATUS.ERROR,
      ...(!state.stoppedAt && state.startTime ? stoppedTiming(state) : {}),
      filename: stored.metadata?.filename || state.filename,
      error: reason,
      recoverable: true,
      canRetryDownload: true
    });
  }
  if (stored.inspectionFailed) {
    return updateState({
      status: STATUS.ERROR,
      error: `${reason}. Saved data could not be inspected`,
      recoverable: true,
      canRetryDownload: false
    });
  }

  if (stored.metadata) {
    try {
      await recoveryDB.deleteRecording(state.recordingId);
    } catch (error) {
      return updateState({
        status: STATUS.ERROR,
        error: `${reason}. Empty session cleanup failed: ${errorMessage(error)}`,
        recoverable: true,
        canRetryDownload: false
      });
    }
  }
  return replaceState({ ...DEFAULT_STATE, error: `${reason}. No audio data was saved` });
}

async function reconcileRecorderState() {
  let state = await recoverOrphanedRecording(await getState());

  if (state.status === STATUS.DOWNLOADING || Number.isInteger(state.downloadId)) {
    return reconcileDownload(state);
  }

  if (state.status === STATUS.FINALIZING) {
    return recoverInterruptedLiveState(
      state,
      'Download hand-off was interrupted; the recording can be retried'
    );
  }

  if (![STATUS.STARTING, STATUS.RECORDING, STATUS.STOPPING].includes(state.status)) {
    return state;
  }

  const live = await getOffscreenRecordingStatus(state.recordingId);
  const latest = await getState();
  if (
    latest.recordingId !== state.recordingId ||
    latest.status !== state.status ||
    latest.downloadId !== state.downloadId
  ) {
    if (latest.status === STATUS.DOWNLOADING || Number.isInteger(latest.downloadId)) {
      return reconcileDownload(latest);
    }
    return latest;
  }

  if (live?.found && live.active && live.state === STATUS.RECORDING) {
    return updateState({
      status: STATUS.RECORDING,
      startTime: state.startTime || live.startedAt || Date.now(),
      error: null,
      recoverable: false,
      canRetryDownload: false
    });
  }

  if (live?.found && live.state === STATUS.ERROR) {
    return updateState({
      status: STATUS.ERROR,
      ...(!state.stoppedAt && state.startTime ? stoppedTiming(state) : {}),
      filename: live.filename || state.filename,
      error: live.error || 'The recording process stopped unexpectedly',
      recoverable: live.recoverable !== false,
      canRetryDownload: live.recoverable !== false
    });
  }

  return recoverInterruptedLiveState(
    state,
    live
      ? 'The live recorder session ended unexpectedly'
      : 'The recorder was interrupted by a browser or extension restart'
  );
}

async function handleMessage(message, sender) {
  if (!isObject(message) || typeof message.type !== 'string') {
    return { success: false, error: 'Invalid message' };
  }

  if (message.type === MessageType.LEVEL_UPDATE) {
    if (!isOffscreenSender(sender)) {
      return { success: false, error: 'Unauthorized sender' };
    }
    notifyPopup({
      type: MessageType.LEVEL_UPDATE,
      tabLevel: Number.isFinite(message.tabLevel) ? Math.max(0, Math.min(1, message.tabLevel)) : 0,
      micLevel: Number.isFinite(message.micLevel) ? Math.max(0, Math.min(1, message.micLevel)) : 0
    });
    return { success: true };
  }

  if (message.type === MessageType.RECORDING_COMPLETE) {
    if (!isOffscreenSender(sender)) {
      return { success: false, error: 'Unauthorized sender' };
    }
    // This must run while STOP_RECORDING is awaiting the offscreen hand-off.
    return serializeCompletion(() => handleRecordingComplete(message));
  }

  if (message.type === MessageType.ERROR) {
    if (!isOffscreenSender(sender)) {
      return { success: false, error: 'Unauthorized sender' };
    }
    return handleOffscreenError(message);
  }

  if (!isPopupSender(sender)) {
    return { success: false, error: 'Unauthorized sender' };
  }

  switch (message.type) {
    case MessageType.GET_STATE:
      return serializeCommand(reconcileRecorderState);
    case MessageType.START_RECORDING:
      return serializeCommand(() => startRecording(
        message.tabId,
        message.includeMicrophone,
        message.format
      ));
    case MessageType.STOP_RECORDING:
      return serializeCommand(stopRecording);
    case MessageType.RETRY_DOWNLOAD:
      return serializeCommand(retryDownload);
    case MessageType.DISCARD_RECORDING:
      return serializeCommand(discardRecording);
    default:
      return { success: false, error: 'Unknown message type' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Targeted offscreen commands are for the document, never for the worker.
  if (message?.target === MessageTarget.OFFSCREEN) {
    return false;
  }

  handleMessage(message, sender)
    .then(sendResponse)
    .catch(error => {
      console.error('[Background] Unhandled message error:', error);
      sendResponse({ success: false, error: errorMessage(error) });
    });
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== POPUP_PORT_NAME || !isPopupSender(port.sender)) {
    port.disconnect();
    return;
  }

  popupPorts.add(port);
  serializeCommand(reconcileRecorderState)
    .then(state => port.postMessage({ type: MessageType.STATE_CHANGED, state }))
    .catch(() => {});
  if (popupPorts.size === 1) {
    setLevelMonitoring(true).catch(() => {});
  }

  port.onDisconnect.addListener(() => {
    popupPorts.delete(port);
    if (popupPorts.size === 0) {
      setLevelMonitoring(false).catch(() => {});
    }
  });
});

chrome.downloads.onChanged.addListener(delta => {
  if (!delta.state || !['complete', 'interrupted'].includes(delta.state.current)) {
    return;
  }

  serializeCommand(async () => {
    const state = await getState();
    if (state.downloadId !== delta.id) {
      return;
    }
    if (delta.state.current === 'complete') {
      await completeDownload(state);
    } else {
      await markDownloadInterrupted(state, delta.error?.current || 'Recording download was interrupted');
    }
  }).catch(error => console.error('[Background] Download state handling failed:', error));
});

chrome.tabs.onRemoved.addListener(tabId => {
  serializeCommand(async () => {
    const state = await getState();
    if (state.recordingTabId === tabId && state.status === STATUS.RECORDING) {
      await stopRecording();
    }
  }).catch(error => console.error('[Background] Tab removal handling failed:', error));
});

serializeCommand(reconcileRecorderState)
  .then(updateActionIndicator)
  .catch(error => console.warn('[Background] Could not restore action indicator:', errorMessage(error)));
