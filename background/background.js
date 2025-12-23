// Recording state
let isRecording = false;
let startTime = null;
let recordingTabId = null;

// Listen for messages from popup, offscreen document, and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse);
  return true; // Keep the message channel open for async response
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'GET_STATE':
      return { isRecording, startTime };

    case 'START_RECORDING':
      return await startRecording(message.tabId);

    case 'STOP_RECORDING':
      return await stopRecording();

    case 'RECORDING_COMPLETE':
      return await handleRecordingComplete(message.blobUrl, message.filename);

    case 'LEVEL_UPDATE':
      // Forward level updates to popup
      chrome.runtime.sendMessage(message).catch(() => {});
      return { success: true };

    case 'MIC_AUDIO_DATA':
      // Forward mic audio data to offscreen document
      chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'MIC_AUDIO_DATA',
        audioData: message.audioData,
        sampleRate: message.sampleRate
      }).catch(() => {});
      return { success: true };

    case 'ERROR':
      isRecording = false;
      chrome.runtime.sendMessage(message).catch(() => {});
      return { success: true };

    default:
      return { error: 'Unknown message type' };
  }
}

async function startRecording(tabId) {
  try {
    // Inject content script to capture microphone
    console.log('[Background] Injecting content script for mic capture...');
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['content/content.js']
    });

    // Start mic capture in content script
    const micResponse = await chrome.tabs.sendMessage(tabId, { type: 'START_MIC_CAPTURE' });
    console.log('[Background] Mic capture response:', micResponse);

    // Get the media stream ID for the tab
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId
    });

    // Create or get the offscreen document
    await setupOffscreenDocument();

    // Send the stream ID to the offscreen document to start recording
    const response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'START_RECORDING',
      streamId: streamId,
      hasMic: micResponse?.success || false
    });

    if (response.success) {
      isRecording = true;
      startTime = Date.now();
      recordingTabId = tabId;
      return { success: true };
    } else {
      // Stop mic capture if recording failed
      chrome.tabs.sendMessage(tabId, { type: 'STOP_MIC_CAPTURE' }).catch(() => {});
      return { success: false, error: response.error };
    }
  } catch (error) {
    console.error('[Background] Failed to start recording:', error);
    return { success: false, error: error.message };
  }
}

async function stopRecording() {
  try {
    // Stop mic capture in content script
    if (recordingTabId) {
      chrome.tabs.sendMessage(recordingTabId, { type: 'STOP_MIC_CAPTURE' }).catch(() => {});
    }

    const response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'STOP_RECORDING'
    });

    isRecording = false;
    startTime = null;
    recordingTabId = null;

    return { success: true };
  } catch (error) {
    console.error('[Background] Failed to stop recording:', error);
    return { success: false, error: error.message };
  }
}

async function handleRecordingComplete(blobUrl, filename) {
  try {
    // Download the recorded file
    await chrome.downloads.download({
      url: blobUrl,
      filename: filename,
      saveAs: false // Auto-save to downloads
    });

    // Notify popup that recording stopped
    chrome.runtime.sendMessage({ type: 'RECORDING_STOPPED' }).catch(() => {});

    // Close the offscreen document
    await closeOffscreenDocument();

    return { success: true };
  } catch (error) {
    console.error('[Background] Failed to download recording:', error);
    return { success: false, error: error.message };
  }
}

async function setupOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });

  if (existingContexts.length > 0) {
    return; // Offscreen document already exists
  }

  await chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Recording audio from tab and microphone'
  });
}

async function closeOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });

  if (existingContexts.length > 0) {
    await chrome.offscreen.closeDocument();
  }
}

// Clean up when the recording tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === recordingTabId && isRecording) {
    stopRecording();
  }
});
