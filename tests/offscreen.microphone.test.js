import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { MessageTarget, MessageType } from '../shared/protocol.js';

test('offscreen captures microphone only when requested', async () => {
  const listeners = [];
  const captureRequests = [];
  const extensionId = 'microphone-test-extension';
  const extensionRoot = `chrome-extension://${extensionId}/`;
  const backgroundSender = {
    id: extensionId,
    url: `${extensionRoot}background/background.js`
  };

  globalThis.chrome = {
    runtime: {
      id: extensionId,
      getURL(path = '') {
        return `${extensionRoot}${path}`;
      },
      async sendMessage(message) {
        assert.equal(message.target, MessageTarget.BACKGROUND);
        assert.equal(message.type, MessageType.RECORDING_COMPLETE);
        return { success: true };
      },
      onMessage: {
        addListener(listener) {
          listeners.push(listener);
        }
      }
    }
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(constraints) {
          captureRequests.push(constraints);
          return createStream();
        }
      }
    }
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.MediaRecorder = FakeMediaRecorder;

  await import(`../offscreen/offscreen.js?test=${crypto.randomUUID()}`);
  assert.equal(listeners.length, 1);

  const tabOnlyId = 'tab-only-recording';
  const tabOnly = await dispatch(listeners[0], backgroundSender, {
    target: MessageTarget.OFFSCREEN,
    type: MessageType.START_RECORDING,
    recordingId: tabOnlyId,
    streamId: 'tab-only-stream',
    includeMicrophone: false
  });

  assert.equal(tabOnly.success, true);
  assert.equal(tabOnly.includeMicrophone, false);
  assert.equal(captureRequests.length, 1);
  assert.equal(captureRequests[0].audio.mandatory.chromeMediaSource, 'tab');
  await stopAndRelease(listeners[0], backgroundSender, tabOnlyId);

  captureRequests.length = 0;
  const mixedId = 'mixed-audio-recording';
  const mixed = await dispatch(listeners[0], backgroundSender, {
    target: MessageTarget.OFFSCREEN,
    type: MessageType.START_RECORDING,
    recordingId: mixedId,
    streamId: 'mixed-audio-stream',
    includeMicrophone: true
  });

  assert.equal(mixed.success, true);
  assert.equal(mixed.includeMicrophone, true);
  assert.equal(captureRequests.length, 2);
  assert.equal(captureRequests[0].audio.mandatory.chromeMediaSource, 'tab');
  assert.equal(captureRequests[1].audio.echoCancellation, true);
  await stopAndRelease(listeners[0], backgroundSender, mixedId);
});

async function stopAndRelease(listener, sender, recordingId) {
  const stopped = await dispatch(listener, sender, {
    target: MessageTarget.OFFSCREEN,
    type: MessageType.STOP_RECORDING,
    recordingId
  });
  assert.equal(stopped.success, true);

  const released = await dispatch(listener, sender, {
    target: MessageTarget.OFFSCREEN,
    type: MessageType.RELEASE_RECORDING,
    recordingId
  });
  assert.equal(released.success, true);
}

function dispatch(listener, sender, message) {
  return new Promise((resolve) => {
    const keepAlive = listener(message, sender, resolve);
    assert.equal(keepAlive, true);
  });
}

function createStream() {
  const track = {
    addEventListener() {},
    stop() {}
  };
  return {
    getAudioTracks() {
      return [track];
    },
    getTracks() {
      return [track];
    }
  };
}

function createNode(properties = {}) {
  return {
    connect() {},
    disconnect() {},
    ...properties
  };
}

class FakeAudioContext {
  constructor() {
    this.state = 'running';
    this.destination = createNode();
  }

  createMediaStreamDestination() {
    return createNode({ stream: {} });
  }

  createDynamicsCompressor() {
    return createNode({
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 0 },
      attack: { value: 0 },
      release: { value: 0 }
    });
  }

  createMediaStreamSource() {
    return createNode();
  }

  createGain() {
    return createNode({ gain: { value: 0 } });
  }

  createAnalyser() {
    return createNode({
      fftSize: 0,
      getByteTimeDomainData(samples) {
        samples.fill(128);
      }
    });
  }

  async close() {
    this.state = 'closed';
  }
}

class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }

  constructor(_stream, options) {
    this.mimeType = options.mimeType || 'audio/webm';
    this.state = 'inactive';
  }

  start() {
    this.state = 'recording';
  }

  requestData() {
    this.ondataavailable?.({
      data: new Blob(['audio'], { type: this.mimeType })
    });
  }

  stop() {
    this.state = 'inactive';
    globalThis.queueMicrotask(() => this.onstop?.());
  }
}
