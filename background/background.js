import { RETRY_CONFIG } from '../shared/constants.js';

// State is persisted in chrome.storage.session to survive service worker restarts
// Default state structure: { isRecording: false, startTime: null, recordingTabId: null }

async function getState() {
  const { recordingState } = await chrome.storage.session.get('recordingState');
  return recordingState || { isRecording: false, startTime: null, recordingTabId: null };
}

async function setState(updates) {
  const currentState = await getState();
  const newState = { ...currentState, ...updates };
  await chrome.storage.session.set({ recordingState: newState });
  return newState;
}

async function resetState() {
  await chrome.storage.session.set({ 
    recordingState: { isRecording: false, startTime: null, recordingTabId: null } 
  });
}

/**
 * Safely send a message, catching and optionally logging errors.
 * Use this for fire-and-forget messages where failure is acceptable.
 * @param {object} message - The message to send
 * @param {boolean} logOnError - Whether to log a warning on failure (default: false)
 * @returns {Promise<any>} - The response or null on error
 */
async function safeSendMessage(message, logOnError = false) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    if (logOnError) {
      console.warn('[Background] Message failed:', error.message, message.type);
    }
    return null;
  }
}

/**
 * Send message with retry logic.
 * Useful for waking up or ensuring the offscreen document receives the command.
 */
async function sendMessageWithRetry(message, target = 'offscreen') {
  let lastError;
  for (let i = 0; i < RETRY_CONFIG.MAX_ATTEMPTS; i++) {
    try {
      const response = await chrome.runtime.sendMessage({ ...message, target });
      if (response && !response.error) {
        return response;
      }
      if (response && response.error) {
        throw new Error(response.error);
      }
    } catch (error) {
      lastError = error;
      console.warn(`[Background] Attempt ${i + 1} failed:`, error.message);
      if (i < RETRY_CONFIG.MAX_ATTEMPTS - 1) {
        await new Promise(resolve => setTimeout(resolve, RETRY_CONFIG.RETRY_DELAY_MS));
      }
    }
  }
  throw lastError || new Error('Message failed after retries');
}

// Listen for messages from popup, offscreen document, and content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse);
  return true; // Keep the message channel open for async response
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'GET_STATE':
      return await getState();

    case 'START_RECORDING':
      return await startRecording(message.tabId);

    case 'STOP_RECORDING':
      return await stopRecording();

    case 'RECORDING_COMPLETE':
      return await handleRecordingComplete(message.blobUrl, message.filename);

    case 'LEVEL_UPDATE':
      // Forward level updates to popup
      safeSendMessage(message);
      return { success: true };

    case 'ERROR':
      // Reset all recording state on error
      await resetState();
      safeSendMessage(message, true); // Log errors for debugging
      return { success: true };

    default:
      return { error: 'Unknown message type' };
  }
}

async function startRecording(tabId) {
  try {
    // Get the media stream ID for the tab
    const streamId = await chrome.tabCapture.getMediaStreamId({
      targetTabId: tabId
    });

    // Create or get the offscreen document
    await setupOffscreenDocument();

    // Send the stream ID to the offscreen document to start recording
    // Note: offscreen document will handle mic capture directly
    let response;
    try {
      response = await sendMessageWithRetry({
        type: 'START_RECORDING',
        streamId: streamId
      });
    } catch (msgError) {
      console.warn('[Background] Failed to message offscreen doc, recreating...', msgError);
      // Force reset offscreen if messaging fails (zombie check)
      await closeOffscreenDocument();
      await setupOffscreenDocument();
      response = await sendMessageWithRetry({
        type: 'START_RECORDING',
        streamId: streamId
      });
    }

    if (response && response.success) {
      await setState({
        isRecording: true,
        startTime: Date.now(),
        recordingTabId: tabId
      });
      return { success: true };
    } else {
      return { success: false, error: response?.error || 'Failed to start recording' };
    }
  } catch (error) {
    console.error('[Background] Failed to start recording:', error);
    return { success: false, error: error.message };
  }
}

async function stopRecording() {
  try {
    const response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'STOP_RECORDING'
    });

    await resetState();

    return { success: true };
  } catch (error) {
    console.error('[Background] Failed to stop recording:', error);
    return { success: false, error: error.message };
  }
}

async function handleRecordingComplete(blobUrl, filename) {
  try {
    // Download the recorded file
    const downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: filename,
      saveAs: false // Auto-save to downloads
    });

    // Notify popup that recording stopped
    safeSendMessage({ type: 'RECORDING_STOPPED' });

    // Monitor download progress to safely close offscreen document
    chrome.downloads.onChanged.addListener(function listener(delta) {
      if (delta.id === downloadId && delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        chrome.downloads.onChanged.removeListener(listener);
        closeOffscreenDocument().catch(err => console.warn('Failed to close offscreen:', err));
        if (delta.state.current === 'interrupted') {
          console.warn('Recording download was interrupted');
        }
      }
    });

    return { success: true };
  } catch (error) {
    console.error('[Background] Failed to download recording:', error);
    // Even if download fails, we should probably clean up
    closeOffscreenDocument().catch(() => {});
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
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (tabId === state.recordingTabId && state.isRecording) {
    stopRecording();
  }
});
