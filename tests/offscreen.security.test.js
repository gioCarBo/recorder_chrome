import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { RecorderDB } from '../shared/db.js';
import { MessageTarget, MessageType } from '../shared/protocol.js';

test('offscreen rejects commands sent by extension pages other than the service worker', async () => {
  const listeners = [];
  const extensionId = 'test-extension';
  const extensionRoot = `chrome-extension://${extensionId}/`;

  globalThis.chrome = {
    runtime: {
      id: extensionId,
      getURL(path = '') {
        return `${extensionRoot}${path}`;
      },
      onMessage: {
        addListener(listener) {
          listeners.push(listener);
        }
      }
    }
  };

  await import(`../offscreen/offscreen.js?test=${crypto.randomUUID()}`);
  assert.equal(listeners.length, 1);

  let response;
  const keepAlive = listeners[0]({
    target: MessageTarget.OFFSCREEN,
    type: MessageType.DISCARD_RECORDING,
    recordingId: 'protected-recording'
  }, {
    id: extensionId,
    url: `${extensionRoot}popup/popup.html`
  }, value => {
    response = value;
  });

  assert.equal(keepAlive, false);
  assert.equal(response.success, false);
  assert.equal(response.code, 'UNAUTHORIZED_SENDER');

  const db = new RecorderDB();
  await db.createRecording({
    id: 'empty-recording',
    status: 'ERROR',
    recoverable: true
  });

  const emptyResponse = await new Promise((resolve) => {
    const asyncResponse = listeners[0]({
      target: MessageTarget.OFFSCREEN,
      type: MessageType.PREPARE_DOWNLOAD,
      recordingId: 'empty-recording'
    }, {
      id: extensionId,
      url: `${extensionRoot}background/background.js`
    }, resolve);
    assert.equal(asyncResponse, true);
  });

  assert.equal(emptyResponse.success, false);
  assert.equal(emptyResponse.code, 'NO_AUDIO_DATA');
  assert.equal(emptyResponse.retryable, false);
  await db.deleteRecording('empty-recording');
  db.close();
});
