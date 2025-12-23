// AudioWorklet processor for microphone audio capture
// This runs in the audio worklet thread for better performance
// Implements batching to reduce message passing overhead

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    
    // Batch buffer configuration
    // 2048 samples = ~42ms at 48kHz, good balance between latency and efficiency
    this.batchSize = 2048;
    this.batchBuffer = new Float32Array(this.batchSize);
    this.batchIndex = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }
    
    const inputChannel = input[0];
    const inputLength = inputChannel.length;
    
    // Copy input samples to batch buffer
    for (let i = 0; i < inputLength; i++) {
      this.batchBuffer[this.batchIndex] = inputChannel[i];
      this.batchIndex++;
      
      // When batch is full, send it to main thread
      if (this.batchIndex >= this.batchSize) {
        // Create a copy to send (Float32Array for efficiency)
        const dataToSend = new Float32Array(this.batchBuffer);
        this.port.postMessage(dataToSend, [dataToSend.buffer]);
        
        // Reset batch index
        this.batchIndex = 0;
      }
    }
    
    return true; // Keep processor alive
  }
}

registerProcessor('mic-processor', MicProcessor);
