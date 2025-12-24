import { AUDIO_CONFIG, CLEANUP_CONFIG } from '../shared/constants.js';

// Recording components
let mediaRecorder = null;
let audioContext = null;
let tabStream = null;
let micStream = null;
// We'll reuse the same audio context for analysis and mixing
let analyserTab = null;
let analyserMic = null;
let levelInterval = null;
let chunks = [];

// Listen for messages from the background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handle messages targeted at offscreen
  if (message.target === 'offscreen') {
    handleMessage(message).then(sendResponse);
    return true;
  }
});

async function handleMessage(message) {
  switch (message.type) {
    case 'START_RECORDING':
      return await startRecording(message.streamId);
    case 'STOP_RECORDING':
      return stopRecording();
    default:
      return { error: 'Unknown message type' };
  }
}

async function startRecording(streamId) {
  try {
    console.log('[Offscreen] Starting recording with streamId:', streamId);
    
    // Create a single AudioContext for everything
    audioContext = new AudioContext({ sampleRate: AUDIO_CONFIG.SAMPLE_RATE });
    const destination = audioContext.createMediaStreamDestination();

    // 1. Setup Tab Audio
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

    const tabSource = audioContext.createMediaStreamSource(tabStream);
    const tabGain = audioContext.createGain();
    tabGain.gain.value = 1.0;
    
    // Analyser for tab
    analyserTab = audioContext.createAnalyser();
    analyserTab.fftSize = 256;
    tabSource.connect(analyserTab);
    tabSource.connect(tabGain);
    tabGain.connect(destination);

    // Also connect to context destination for local playback (hearing the tab)
    // Note: tabCapture suppresses audio in the tab itself, so we must route it to speakers
    tabSource.connect(audioContext.destination);


    // 2. Setup Mic Audio (Direct Capture)
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: AUDIO_CONFIG.SAMPLE_RATE
        }
      });
      console.log('[Offscreen] Mic audio stream obtained');

      const micSource = audioContext.createMediaStreamSource(micStream);
      const micGain = audioContext.createGain();
      micGain.gain.value = 1.0; // Adjustable

      // Analyser for mic
      analyserMic = audioContext.createAnalyser();
      analyserMic.fftSize = 256;
      micSource.connect(analyserMic);

      micSource.connect(micGain);
      micGain.connect(destination);
      
    } catch (micError) {
      console.warn('[Offscreen] Could not capture microphone:', micError);
      // Proceed without mic
    }

    // 3. Start Recording
    const mixedStream = destination.stream;
    chunks = [];
    mediaRecorder = new MediaRecorder(mixedStream, {
      mimeType: 'audio/webm;codecs=opus',
      audioBitsPerSecond: AUDIO_CONFIG.AUDIO_BITS_PER_SECOND
    });

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    mediaRecorder.onstop = async () => {
      const blob = new Blob(chunks, { type: 'audio/webm' });
      const blobUrl = URL.createObjectURL(blob);
      
      const now = new Date();
      const timestamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = `recording_${timestamp}.webm`;

      chrome.runtime.sendMessage({
        type: 'RECORDING_COMPLETE',
        blobUrl: blobUrl,
        filename: filename
      });

      // Cleanup blob after delay
      setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
      }, CLEANUP_CONFIG.BLOB_REVOKE_DELAY_MS);

      cleanup();
    };

    mediaRecorder.start(1000); // 1s chunks
    startLevelMonitoring();

    return { success: true };

  } catch (error) {
    console.error('[Offscreen] Failed to start recording:', error);
    cleanup();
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
  if (tabStream) {
    tabStream.getTracks().forEach(track => track.stop());
    tabStream = null;
  }
  if (micStream) {
    micStream.getTracks().forEach(track => track.stop());
    micStream = null;
  }
  if (audioContext) {
    audioContext.close();
    audioContext = null;
  }
  mediaRecorder = null;
  chunks = [];
  analyserTab = null;
  analyserMic = null;
}

function startLevelMonitoring() {
  const dataArray = new Uint8Array(256);

  levelInterval = setInterval(() => {
    let tabLevel = 0;
    let micLevel = 0;

    if (analyserTab) {
      analyserTab.getByteFrequencyData(dataArray);
      tabLevel = Math.max(...dataArray) / 255;
    }
    if (analyserMic) {
      analyserMic.getByteFrequencyData(dataArray);
      micLevel = Math.max(...dataArray) / 255;
    }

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
