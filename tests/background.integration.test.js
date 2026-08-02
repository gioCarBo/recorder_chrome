import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { RecorderDB } from '../shared/db.js';
import { MessageType, RecordingStatus } from '../shared/protocol.js';

test('background serializes start, finalization, download, and cleanup', async () => {
  const messageListeners = [];
  const downloadListeners = [];
  const storage = new Map();
  const downloads = new Map();
  let offscreenOpen = false;
  let nextDownloadId = 1;
  let activeRecordingId = null;
  let loseStartResponse = true;
  let loseStopResponse = true;
  const startRequests = [];

  const extensionId = 'test-extension';
  const extensionRoot = `chrome-extension://${extensionId}/`;
  const popupSender = {
    id: extensionId,
    url: `${extensionRoot}popup/popup.html`
  };
  const offscreenSender = {
    id: extensionId,
    url: `${extensionRoot}offscreen/offscreen.html`
  };

  async function dispatch(message, sender) {
    assert.equal(messageListeners.length, 1);
    return new Promise((resolve, reject) => {
      let responded = false;
      const timeout = setTimeout(() => {
        if (!responded) reject(new Error(`No response for ${message.type}`));
      }, 1_000);
      const sendResponse = (response) => {
        responded = true;
        clearTimeout(timeout);
        resolve(response);
      };
      const keepAlive = messageListeners[0](message, sender, sendResponse);
      if (keepAlive === false && !responded) {
        clearTimeout(timeout);
        resolve(undefined);
      }
    });
  }

  globalThis.chrome = {
    runtime: {
      id: extensionId,
      lastError: null,
      getURL(path = '') {
        return `${extensionRoot}${path}`;
      },
      async getContexts() {
        return offscreenOpen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [];
      },
      async sendMessage(message) {
        if (message.target !== 'offscreen') {
          throw new Error(`Unexpected runtime target: ${message.target}`);
        }
        if (message.type === MessageType.START_RECORDING) {
          startRequests.push(message);
          activeRecordingId = message.recordingId;
          if (loseStartResponse) {
            loseStartResponse = false;
            throw new Error('START response channel closed');
          }
          return { success: true };
        }
        if (message.type === MessageType.GET_RECORDING_STATUS) {
          return {
            success: true,
            found: activeRecordingId === message.recordingId,
            active: activeRecordingId === message.recordingId,
            activeRecordingId,
            recordingId: message.recordingId,
            state: RecordingStatus.RECORDING,
            startedAt: Date.now()
          };
        }
        if (message.type === MessageType.STOP_RECORDING) {
          const completion = await dispatch({
            target: 'background',
            type: MessageType.RECORDING_COMPLETE,
            recordingId: message.recordingId,
            blobUrl: `${extensionRoot.replace('chrome-extension:', 'blob:chrome-extension:')}recording`,
            filename: 'recording.mp3',
            format: 'mp3'
          }, offscreenSender);
          activeRecordingId = null;
          if (completion.success && loseStopResponse) {
            loseStopResponse = false;
            throw new Error('STOP response channel closed');
          }
          return completion.success ? { success: true } : completion;
        }
        return { success: true };
      },
      onMessage: {
        addListener(listener) {
          messageListeners.push(listener);
        }
      },
      onConnect: { addListener() {} }
    },
    storage: {
      local: {
        async get(key) {
          return { [key]: storage.get(key) };
        },
        async set(values) {
          for (const [key, value] of Object.entries(values)) storage.set(key, value);
        }
      }
    },
    offscreen: {
      async createDocument() {
        offscreenOpen = true;
      },
      async closeDocument() {
        offscreenOpen = false;
      }
    },
    tabCapture: {
      async getMediaStreamId({ targetTabId }) {
        return `stream-${targetTabId}`;
      }
    },
    downloads: {
      async download(options) {
        const id = nextDownloadId++;
        downloads.set(id, { id, state: 'in_progress', ...options });
        return id;
      },
      async search({ id }) {
        return downloads.has(id) ? [downloads.get(id)] : [];
      },
      async cancel(id) {
        downloads.get(id).state = 'interrupted';
      },
      onChanged: {
        addListener(listener) {
          downloadListeners.push(listener);
        }
      }
    },
    tabs: { onRemoved: { addListener() {} } }
  };

  await import(`../background/background.js?test=${crypto.randomUUID()}`);

  const initial = await dispatch({ type: MessageType.GET_STATE }, popupSender);
  assert.equal(initial.status, RecordingStatus.IDLE);

  const started = await dispatch({
    type: MessageType.START_RECORDING,
    tabId: 10,
    includeMicrophone: false,
    format: 'mp3'
  }, popupSender);
  assert.equal(started.success, true);
  assert.equal(started.state.status, RecordingStatus.RECORDING);
  assert.equal(started.state.includeMicrophone, false);
  assert.equal(started.state.format, 'mp3');
  assert.equal(startRequests[0].includeMicrophone, false);
  assert.equal(startRequests[0].format, 'mp3');

  const duplicate = await dispatch({
    type: MessageType.START_RECORDING,
    tabId: 11
  }, popupSender);
  assert.equal(duplicate.success, false);
  assert.match(duplicate.error, /cannot start/i);

  const stopped = await dispatch({ type: MessageType.STOP_RECORDING }, popupSender);
  assert.equal(stopped.success, true);
  assert.equal(stopped.state.status, RecordingStatus.DOWNLOADING);
  assert.equal(downloads.size, 1);
  assert.equal(downloads.get(1).filename, 'recording.mp3');

  const [firstDownloadId] = downloads.keys();
  const downloadingState = storage.get('recordingState');
  storage.set('recordingState', {
    ...downloadingState,
    status: RecordingStatus.ERROR,
    error: 'Worker response was lost',
    recoverable: true
  });
  const reused = await dispatch({ type: MessageType.RETRY_DOWNLOAD }, popupSender);
  assert.equal(reused.success, true);
  assert.equal(reused.downloadId, firstDownloadId);
  assert.equal(reused.state.status, RecordingStatus.DOWNLOADING);
  assert.equal(downloads.size, 1);

  downloads.get(firstDownloadId).state = 'interrupted';
  downloads.get(firstDownloadId).error = 'NETWORK_FAILED';
  downloadListeners[0]({
    id: firstDownloadId,
    state: { current: 'interrupted' },
    error: { current: 'NETWORK_FAILED' }
  });

  await waitFor(async () => {
    const state = await dispatch({ type: MessageType.GET_STATE }, popupSender);
    return state.status === RecordingStatus.ERROR && state.recoverable;
  });

  const retried = await dispatch({ type: MessageType.RETRY_DOWNLOAD }, popupSender);
  assert.equal(retried.success, true);
  assert.equal(retried.state.status, RecordingStatus.DOWNLOADING);
  assert.equal(downloads.size, 2);

  const secondDownloadId = retried.downloadId;
  downloads.get(secondDownloadId).state = 'complete';
  downloadListeners[0]({
    id: secondDownloadId,
    state: { current: 'complete' }
  });

  await waitFor(async () => {
    const state = await dispatch({ type: MessageType.GET_STATE }, popupSender);
    return state.status === RecordingStatus.IDLE;
  });
  assert.equal(offscreenOpen, false);

  const orphanDB = new RecorderDB();
  await orphanDB.createRecording({
    id: 'orphaned-recording',
    status: RecordingStatus.ERROR,
    filename: 'orphaned.webm',
    recoverable: true
  });
  await orphanDB.addChunk('orphaned-recording', 0, new Blob(['audio']));

  const recovered = await dispatch({ type: MessageType.GET_STATE }, popupSender);
  assert.equal(recovered.status, RecordingStatus.ERROR);
  assert.equal(recovered.recordingId, 'orphaned-recording');
  assert.equal(recovered.recoverable, true);

  const discarded = await dispatch({ type: MessageType.DISCARD_RECORDING }, popupSender);
  assert.equal(discarded.success, true);
  assert.equal(discarded.state.status, RecordingStatus.IDLE);
  assert.equal(await orphanDB.getRecording('orphaned-recording'), undefined);

  storage.set('recordingState', {
    status: RecordingStatus.STARTING,
    recordingId: 'abandoned-start',
    recordingTabId: 12
  });
  const abandonedStart = await dispatch({ type: MessageType.GET_STATE }, popupSender);
  assert.equal(abandonedStart.status, RecordingStatus.IDLE);
  assert.match(abandonedStart.error, /no audio data/i);

  await orphanDB.createRecording({
    id: 'interrupted-stop',
    status: RecordingStatus.STOPPING,
    filename: 'interrupted.webm',
    recoverable: true
  });
  await orphanDB.addChunk('interrupted-stop', 0, new Blob(['partial-audio']));
  storage.set('recordingState', {
    status: RecordingStatus.STOPPING,
    recordingId: 'interrupted-stop',
    recordingTabId: 12,
    startTime: Date.now() - 2_000
  });
  const recoveredStop = await dispatch({ type: MessageType.GET_STATE }, popupSender);
  assert.equal(recoveredStop.status, RecordingStatus.ERROR);
  assert.equal(recoveredStop.canRetryDownload, true);
  assert.ok(recoveredStop.durationMs >= 1_500);

  const discardedStop = await dispatch({ type: MessageType.DISCARD_RECORDING }, popupSender);
  assert.equal(discardedStop.success, true);
  assert.equal(await orphanDB.getRecording('interrupted-stop'), undefined);

  storage.set('recordingState', {
    status: RecordingStatus.ERROR,
    recordingId: null,
    error: 'Malformed persisted state',
    recoverable: true
  });
  const failedDiscard = await dispatch({ type: MessageType.DISCARD_RECORDING }, popupSender);
  assert.equal(failedDiscard.success, false);
  assert.equal(failedDiscard.state.status, RecordingStatus.ERROR);
  assert.match(failedDiscard.error, /could not discard/i);
  orphanDB.close();
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('Condition was not reached');
}
