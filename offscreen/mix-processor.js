// AudioWorklet processor for mixing microphone audio
// Uses a ring buffer for glitch-free audio processing

class MixProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    
    // Ring buffer configuration
    // 8192 samples = ~170ms at 48kHz, provides good buffer against jitter
    this.bufferSize = 8192;
    this.ringBuffer = new Float32Array(this.bufferSize);
    this.writeIndex = 0;
    this.readIndex = 0;
    this.samplesInBuffer = 0;
    
    // Pre-buffering: accumulate at least this many samples before starting output
    // 2048 samples = ~42ms at 48kHz
    this.preBufferThreshold = 2048;
    this.isPreBuffering = true;
    
    // Smoothing for underrun handling
    this.lastSample = 0;
    this.underrunFadeLength = 32;
    
    // Receive mic audio data from main thread
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && (data instanceof Float32Array || Array.isArray(data))) {
        this.writeToBuffer(data);
      }
    };
  }

  writeToBuffer(samples) {
    const length = samples.length;
    
    for (let i = 0; i < length; i++) {
      // Write sample to ring buffer
      this.ringBuffer[this.writeIndex] = samples[i];
      this.writeIndex = (this.writeIndex + 1) % this.bufferSize;
      
      // Track samples in buffer (cap at buffer size to handle overflow)
      if (this.samplesInBuffer < this.bufferSize) {
        this.samplesInBuffer++;
      } else {
        // Buffer overflow: advance read index to discard oldest sample
        this.readIndex = (this.readIndex + 1) % this.bufferSize;
      }
    }
    
    // Check if we've accumulated enough samples to exit pre-buffering
    if (this.isPreBuffering && this.samplesInBuffer >= this.preBufferThreshold) {
      this.isPreBuffering = false;
    }
  }

  readFromBuffer() {
    if (this.samplesInBuffer > 0) {
      const sample = this.ringBuffer[this.readIndex];
      this.readIndex = (this.readIndex + 1) % this.bufferSize;
      this.samplesInBuffer--;
      this.lastSample = sample;
      return sample;
    }
    // Buffer underrun: return 0 (will be smoothed in process())
    return null;
  }

  process(inputs, outputs, parameters) {
    const output = outputs[0];
    if (!output || !output[0]) {
      return true;
    }
    
    const outputChannel = output[0];
    const frameSize = outputChannel.length; // Usually 128 samples
    
    // During pre-buffering, output silence
    if (this.isPreBuffering) {
      for (let i = 0; i < frameSize; i++) {
        outputChannel[i] = 0;
      }
      return true;
    }
    
    // Process audio with smooth underrun handling
    let consecutiveUnderruns = 0;
    
    for (let i = 0; i < frameSize; i++) {
      const sample = this.readFromBuffer();
      
      if (sample !== null) {
        outputChannel[i] = sample;
        consecutiveUnderruns = 0;
      } else {
        // Buffer underrun: fade to silence smoothly to avoid clicks
        consecutiveUnderruns++;
        
        if (consecutiveUnderruns <= this.underrunFadeLength) {
          // Linear fade from last sample to zero
          const fadeProgress = consecutiveUnderruns / this.underrunFadeLength;
          outputChannel[i] = this.lastSample * (1 - fadeProgress);
        } else {
          outputChannel[i] = 0;
        }
      }
    }
    
    // If we had significant underrun, re-enter pre-buffering mode
    if (this.samplesInBuffer === 0) {
      this.isPreBuffering = true;
    }
    
    return true; // Keep processor alive
  }
}

registerProcessor('mix-processor', MixProcessor);
