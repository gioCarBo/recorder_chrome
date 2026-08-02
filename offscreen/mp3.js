import { AUDIO_CONFIG } from '../shared/constants.js';

const MP3_WORKER_PATH = 'offscreen/mp3-worker.js';

export async function encodeMp3(sourceBlob, audioContext = null) {
  if (!(sourceBlob instanceof Blob) || sourceBlob.size === 0) {
    throw new Error('Cannot encode an empty recording as MP3');
  }

  const context = audioContext || new AudioContext({
    sampleRate: AUDIO_CONFIG.SAMPLE_RATE
  });
  const ownsContext = !audioContext;

  try {
    const audioBuffer = await context.decodeAudioData(await sourceBlob.arrayBuffer());
    const channelCount = Math.min(2, audioBuffer.numberOfChannels);
    if (channelCount < 1) {
      throw new Error('Decoded recording has no audio channels');
    }

    const left = audioBuffer.getChannelData(0).slice();
    const right = channelCount === 2
      ? audioBuffer.getChannelData(1).slice()
      : null;

    return await encodeInWorker({
      left,
      right,
      sampleRate: audioBuffer.sampleRate,
      bitRate: AUDIO_CONFIG.MP3_BITRATE_KBPS
    });
  } finally {
    if (ownsContext) {
      await context.close().catch(() => {});
    }
  }
}

function encodeInWorker(payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(chrome.runtime.getURL(MP3_WORKER_PATH));
    let settled = false;
    const transferables = [payload.left.buffer];
    if (payload.right) {
      transferables.push(payload.right.buffer);
    }

    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      worker.terminate();
      callback(value);
    };

    worker.onmessage = (event) => {
      if (event.data?.type === 'complete') {
        finish(resolve, new Blob([event.data.buffer], { type: 'audio/mpeg' }));
      } else if (event.data?.type === 'error') {
        finish(reject, new Error(event.data.message || 'MP3 encoding failed'));
      }
    };
    worker.onerror = (event) => {
      finish(reject, new Error(event.message || 'MP3 encoding worker failed'));
    };

    worker.postMessage(payload, transferables);
  });
}
