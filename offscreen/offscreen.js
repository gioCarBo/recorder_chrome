import { AUDIO_CONFIG, CLEANUP_CONFIG } from '../shared/constants.js';
import { RecorderDB } from '../shared/db.js';

// Recording components
let mediaRecorder = null;
let audioContext = null;
let tabStream = null;
let micStream = null;
// We'll reuse the same audio context for analysis and mixing
let analyserTab = null;
let analyserMic = null;
let levelInterval = null;
let recorderDB = new RecorderDB();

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
    
    // Initialize DB and clear previous data
    await recorderDB.open();
    await recorderDB.clear();
    
    // Create a single AudioContext for everything
    audioContext = new AudioContext({ sampleRate: AUDIO_CONFIG.SAMPLE_RATE });
    const destination = audioContext.createMediaStreamDestination();

    // Helper to setup source -> gain -> analyser -> dest
    function setupAudioChain(stream, gainValue = 1.0) {
      const source = audioContext.createMediaStreamSource(stream);
      const gain = audioContext.createGain();
      gain.gain.value = gainValue;
      
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256; // Could be moved to constant if needed
      
      source.connect(analyser);
      source.connect(gain);
      gain.connect(destination);
      
      return { source, gain, analyser };
    }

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

    const tabChain = setupAudioChain(tabStream, 1.0);
    analyserTab = tabChain.analyser;

    // Also connect to context destination for local playback (hearing the tab)
    // Note: tabCapture suppresses audio in the tab itself, so we must route it to speakers
    tabChain.source.connect(audioContext.destination);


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

      const micChain = setupAudioChain(micStream, 1.0);
      analyserMic = micChain.analyser;
      
    } catch (micError) {
      console.warn('[Offscreen] Could not capture microphone:', micError);
      // Proceed without mic
    }

    // 3. Start Recording
    const mixedStream = destination.stream;
    
    mediaRecorder = new MediaRecorder(mixedStream, {
      mimeType: 'audio/webm;codecs=opus',
      audioBitsPerSecond: AUDIO_CONFIG.AUDIO_BITS_PER_SECOND
    });

    mediaRecorder.ondataavailable = async (event) => {
      if (event.data.size > 0) {
        try {
          await recorderDB.addChunk(event.data);
        } catch (err) {
          console.error('[Offscreen] Failed to save chunk:', err);
        }
      }
    };

    mediaRecorder.onstop = async () => {
      try {
        const chunks = await recorderDB.getAllChunks();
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
        
      } catch (err) {
        console.error('[Offscreen] Failed to process recording:', err);
      } finally {
        await cleanup();
        // Clear DB after successful processing (or failure)
        // Note: We might want to keep it if processing failed, but for now we clear to reset state
        await recorderDB.clear();
      }
    };

    mediaRecorder.start(AUDIO_CONFIG.RECORDING_CHUNK_INTERVAL); 
    startLevelMonitoring();

    return { success: true };

  } catch (error) {
    console.error('[Offscreen] Failed to start recording:', error);
    await cleanup();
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

async function cleanup() {
  if (tabStream) {
    tabStream.getTracks().forEach(track => track.stop());
    tabStream = null;
  }
  if (micStream) {
    micStream.getTracks().forEach(track => track.stop());
    micStream = null;
  }
  if (audioContext) {
    await audioContext.close();
    audioContext = null;
  }
  mediaRecorder = null;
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
  }, AUDIO_CONFIG.LEVEL_UPDATE_INTERVAL);
}

function stopLevelMonitoring() {
  if (levelInterval) {
    clearInterval(levelInterval);
    levelInterval = null;
  }
}
