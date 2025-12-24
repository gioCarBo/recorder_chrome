// Content script for capturing microphone audio
// This runs in the context of the web page, which has full getUserMedia access

// Prevent duplicate injection by checking if already loaded
if (typeof window.__micRecorderLoaded === 'undefined') {
  window.__micRecorderLoaded = true;

  let micStream = null;
  let audioContext = null;
  let workletNode = null;

  // Listen for messages from the extension
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'START_MIC_CAPTURE') {
      startMicCapture().then(sendResponse);
      return true; // Will respond asynchronously
    } else if (message.type === 'STOP_MIC_CAPTURE') {
      stopMicCapture();
      sendResponse({ success: true });
      return false; // Synchronous response already sent
    }
    return false; // Not handling this message type
  });

  async function startMicCapture() {
    try {
      console.log('[Content] Requesting microphone access...');
      
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          // Request specific sample rate for consistency
          sampleRate: 48000
        }
      });
      
      console.log('[Content] Microphone access granted!');
      
      // Create audio context with explicit sample rate
      audioContext = new AudioContext({ sampleRate: 48000 });
      const source = audioContext.createMediaStreamSource(micStream);
      
      // Load AudioWorklet processor module
      const processorUrl = chrome.runtime.getURL('content/mic-processor.js');
      await audioContext.audioWorklet.addModule(processorUrl);
      console.log('[Content] AudioWorklet module loaded');
      
      // Create AudioWorkletNode
      workletNode = new AudioWorkletNode(audioContext, 'mic-processor');
      
      // Handle batched audio data from worklet
      workletNode.port.onmessage = (event) => {
        const audioData = event.data;
        
        // Convert Float32Array to regular array for chrome.runtime.sendMessage
        // (structured cloning doesn't support transferables in this context)
        let dataToSend;
        if (audioData instanceof Float32Array) {
          dataToSend = Array.from(audioData);
        } else {
          dataToSend = audioData;
        }
        
        // Send batched audio data to background/offscreen
        chrome.runtime.sendMessage({
          type: 'MIC_AUDIO_DATA',
          audioData: dataToSend,
          sampleRate: audioContext.sampleRate
        }).catch(() => {});
      };
      
      // Connect the graph
      source.connect(workletNode);
      // Note: NOT connecting to destination to avoid feedback/echo
      // The audio is only captured, not played back locally
      
      console.log('[Content] AudioWorklet mic capture started with batching');
      return { success: true };
    } catch (error) {
      console.error('[Content] Microphone capture failed:', error);
      return { success: false, error: error.message };
    }
  }

  function stopMicCapture() {
    if (workletNode) {
      workletNode.disconnect();
      workletNode = null;
    }
    if (audioContext) {
      audioContext.close();
      audioContext = null;
    }
    if (micStream) {
      micStream.getTracks().forEach(track => track.stop());
      micStream = null;
    }
    console.log('[Content] Microphone capture stopped');
  }
}
