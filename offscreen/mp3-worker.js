/* global importScripts, lamejs, self */

importScripts('../vendor/lame.all.js');

const FRAME_SIZE = 1152;

self.onmessage = (event) => {
  try {
    const { left, right, sampleRate, bitRate } = event.data;
    const leftSamples = toInt16(new Float32Array(left));
    const rightSamples = right ? toInt16(new Float32Array(right)) : null;
    const channels = rightSamples ? 2 : 1;
    const encoder = new lamejs.Mp3Encoder(channels, sampleRate, bitRate);
    const frames = [];

    for (let offset = 0; offset < leftSamples.length; offset += FRAME_SIZE) {
      const leftFrame = leftSamples.subarray(offset, offset + FRAME_SIZE);
      const rightFrame = rightSamples?.subarray(offset, offset + FRAME_SIZE);
      const encoded = encoder.encodeBuffer(leftFrame, rightFrame);
      if (encoded.length > 0) {
        frames.push(new Uint8Array(encoded));
      }
    }

    const flushed = encoder.flush();
    if (flushed.length > 0) {
      frames.push(new Uint8Array(flushed));
    }

    const output = joinFrames(frames);
    self.postMessage({ type: 'complete', buffer: output.buffer }, [output.buffer]);
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error)
    });
  }
};

function toInt16(samples) {
  const output = new Int16Array(samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] || 0));
    output[index] = sample < 0 ? sample * 32768 : sample * 32767;
  }
  return output;
}

function joinFrames(frames) {
  const length = frames.reduce((total, frame) => total + frame.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const frame of frames) {
    output.set(frame, offset);
    offset += frame.length;
  }
  return output;
}
