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
 * Safely send a message to a tab.
 * @param {number} tabId - The tab ID to send to
 * @param {object} message - The message to send
 * @returns {Promise<any>} - The response or null on error
 */
async function safeSendTabMessage(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    console.warn('[Background] Tab message failed:', error.message);
    return null;
  }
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

    case 'MIC_AUDIO_DATA':
      // Forward mic audio data to offscreen document
      safeSendMessage({
        target: 'offscreen',
        type: 'MIC_AUDIO_DATA',
        audioData: message.audioData,
        sampleRate: message.sampleRate
      });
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
    // Inject content script to capture microphone
    console.log('[Background] Injecting content script for mic capture...');
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['content/content.js']
    });

    // Start mic capture in content script with retry logic
    // The script may not be fully initialized immediately after injection
    let micResponse = null;
    let lastError = null;
    
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Wait for script to initialize before sending message
        await new Promise(resolve => setTimeout(resolve, 100));
        micResponse = await chrome.tabs.sendMessage(tabId, { type: 'START_MIC_CAPTURE' });
        break; // Success, exit retry loop
      } catch (error) {
        lastError = error;
        console.log(`[Background] Mic capture attempt ${attempt + 1} failed, retrying...`);
        if (attempt === 2) {
          console.warn('[Background] All mic capture attempts failed:', error);
          // Continue without mic - tab audio will still work
          micResponse = { success: false, error: error.message };
        }
      }
    }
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
      await setState({
        isRecording: true,
        startTime: Date.now(),
        recordingTabId: tabId
      });
      return { success: true };
    } else {
      // Stop mic capture if recording failed
      safeSendTabMessage(tabId, { type: 'STOP_MIC_CAPTURE' });
      return { success: false, error: response.error };
    }
  } catch (error) {
    console.error('[Background] Failed to start recording:', error);
    return { success: false, error: error.message };
  }
}

async function stopRecording() {
  try {
    // Get current state to access recordingTabId
    const state = await getState();
    
    // Stop mic capture in content script
    if (state.recordingTabId) {
      safeSendTabMessage(state.recordingTabId, { type: 'STOP_MIC_CAPTURE' });
    }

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
    await chrome.downloads.download({
      url: blobUrl,
      filename: filename,
      saveAs: false // Auto-save to downloads
    });

    // Notify popup that recording stopped
    safeSendMessage({ type: 'RECORDING_STOPPED' });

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
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (tabId === state.recordingTabId && state.isRecording) {
    stopRecording();
  }
});
