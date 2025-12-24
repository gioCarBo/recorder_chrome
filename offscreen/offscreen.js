// Recording components
let mediaRecorder = null;
let audioContext = null;
let audioOutputContext = null; // For tab audio playback
let tabStream = null;
let analyserTab = null;
let levelInterval = null;
let chunks = [];

// Mic audio processing
let micWorkletNode = null;
let micGainNode = null;
let micLevelBuffer = []; // For level monitoring only

// Listen for messages from the background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handle messages targeted at offscreen
  if (message.target === 'offscreen') {
    handleMessage(message).then(sendResponse);
    return true;
  }
  
  // Handle mic audio data from content script (forwarded by background)
  if (message.type === 'MIC_AUDIO_DATA') {
    // Convert to Float32Array if needed
    let audioData;
    if (Array.isArray(message.audioData)) {
      audioData = new Float32Array(message.audioData);
    } else {
      audioData = message.audioData;
    }
    
    // Keep recent samples for level monitoring (only need a small sample)
    if (audioData.length > 0) {
      // Just keep latest samples for level display
      micLevelBuffer = Array.from(audioData.slice(-512));
    }
    
    // Forward audio data to worklet if available
    if (micWorkletNode) {
      micWorkletNode.port.postMessage(audioData);
    }
    return false;
  }
});

async function handleMessage(message) {
  switch (message.type) {
    case 'START_RECORDING':
      return await startRecording(message.streamId, message.hasMic);
    case 'STOP_RECORDING':
      return stopRecording();
    default:
      return { error: 'Unknown message type' };
  }
}

async function startRecording(streamId, hasMic) {
  try {
    console.log('[Offscreen] Starting recording with streamId:', streamId, 'hasMic:', hasMic);
    
    // Get tab audio stream using the stream ID
    tabStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
    console.log('[Offscreen] Tab audio stream obtained');

    // Create audio context for mixing with explicit sample rate
    audioContext = new AudioContext({ sampleRate: 48000 });
    const destination = audioContext.createMediaStreamDestination();

    // Connect tab audio
    const tabSource = audioContext.createMediaStreamSource(tabStream);
    const tabGain = audioContext.createGain();
    tabGain.gain.value = 1.0;
    
    // Create analyser for tab audio levels
    analyserTab = audioContext.createAnalyser();
    analyserTab.fftSize = 256;
    tabSource.connect(analyserTab);
    tabSource.connect(tabGain);
    tabGain.connect(destination);

    // Also play tab audio back to user (tab capture suppresses local playback)
    audioOutputContext = new AudioContext({ sampleRate: 48000 });
    const outputSource = audioOutputContext.createMediaStreamSource(tabStream);
    outputSource.connect(audioOutputContext.destination);

    // Setup mic audio processing if mic is available
    if (hasMic) {
      console.log('[Offscreen] Setting up AudioWorklet for mic mixing');
      
      // Load AudioWorklet processor using chrome.runtime.getURL
      const processorUrl = chrome.runtime.getURL('offscreen/mix-processor.js');
      console.log('[Offscreen] Loading processor from:', processorUrl);
      await audioContext.audioWorklet.addModule(processorUrl);
      console.log('[Offscreen] Mix processor module loaded');
      
      // Create AudioWorkletNode for mixing
      micWorkletNode = new AudioWorkletNode(audioContext, 'mix-processor');
      micGainNode = audioContext.createGain();
      // Slightly boost mic to balance with tab audio
      micGainNode.gain.value = 1.2;
      
      // Connect worklet to destination
      micWorkletNode.connect(micGainNode);
      micGainNode.connect(destination);
      
      console.log('[Offscreen] AudioWorklet mic mixing ready with ring buffer');
    }

    // Get the mixed stream
    const mixedStream = destination.stream;

    // Create MediaRecorder with optimized settings
    chunks = [];
    mediaRecorder = new MediaRecorder(mixedStream, {
      mimeType: 'audio/webm;codecs=opus',
      audioBitsPerSecond: 128000 // 128kbps for good quality
    });

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    mediaRecorder.onstop = async () => {
      // Create blob from chunks
      const blob = new Blob(chunks, { type: 'audio/webm' });
      const blobUrl = URL.createObjectURL(blob);
      
      // Generate filename with timestamp
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `recording_${timestamp}.webm`;

      // Send to background for download
      chrome.runtime.sendMessage({
        type: 'RECORDING_COMPLETE',
        blobUrl: blobUrl,
        filename: filename
      });

      // Revoke blob URL after delay to allow download to complete
      // 60 seconds should be sufficient for the download to start
      setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
        console.log('[Offscreen] Blob URL revoked');
      }, 60000);

      // Cleanup
      cleanup();
    };

    // Start recording with smaller chunks for responsiveness
    mediaRecorder.start(500); // Collect data every 500ms

    // Start level monitoring
    startLevelMonitoring(hasMic);

    return { success: true };
  } catch (error) {
    console.error('[Offscreen] Failed to start recording:', error);
    cleanup();
    
    // Send error to background
    chrome.runtime.sendMessage({
      type: 'ERROR',
      error: error.message
    });
    
    return { success: false, error: error.message };
  }
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    stopLevelMonitoring();
    return { success: true };
  }
  return { success: false, error: 'No active recording' };
}

function cleanup() {
  // Stop all tracks
  if (tabStream) {
    tabStream.getTracks().forEach(track => track.stop());
    tabStream = null;
  }
  
  // Disconnect worklet
  if (micWorkletNode) {
    micWorkletNode.disconnect();
    micWorkletNode = null;
  }
  if (micGainNode) {
    micGainNode.disconnect();
    micGainNode = null;
  }
  
  // Close audio contexts
  if (audioContext) {
    audioContext.close();
    audioContext = null;
  }
  if (audioOutputContext) {
    audioOutputContext.close();
    audioOutputContext = null;
  }
  
  mediaRecorder = null;
  chunks = [];
  micLevelBuffer = [];
  analyserTab = null;
}

function startLevelMonitoring(hasMic) {
  const tabDataArray = new Uint8Array(analyserTab ? analyserTab.frequencyBinCount : 0);

  levelInterval = setInterval(() => {
    let tabLevel = 0;
    let micLevel = 0;

    if (analyserTab) {
      analyserTab.getByteFrequencyData(tabDataArray);
      tabLevel = Math.max(...tabDataArray) / 255;
    }

    // Mic level from level monitoring buffer
    if (hasMic && micLevelBuffer.length > 0) {
      const maxVal = Math.max(...micLevelBuffer.map(Math.abs));
      micLevel = Math.min(1, maxVal * 2);
    }

    // Send levels to background (which forwards to popup)
    chrome.runtime.sendMessage({
      type: 'LEVEL_UPDATE',
      tabLevel: tabLevel,
      micLevel: micLevel
    }).catch(() => {});
  }, 100);
}

function stopLevelMonitoring() {
  if (levelInterval) {
    clearInterval(levelInterval);
    levelInterval = null;
  }
}
