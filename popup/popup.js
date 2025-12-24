// State management
let isRecording = false;

// DOM Elements
const recordBtn = document.getElementById("record-btn");
const btnText = document.getElementById("btn-text");
const recordIcon = document.querySelector(".record-icon");
const stopIcon = document.querySelector(".stop-icon");
const statusIndicator = document.getElementById("status-indicator");
const statusText = document.getElementById("status-text");
const timerDisplay = document.getElementById("timer");
const errorMessage = document.getElementById("error-message");
const tabLevel = document.getElementById("tab-level");
const micLevel = document.getElementById("mic-level");

// Timer
let timerInterval = null;
let startTime = null;

// Initialize popup
document.addEventListener("DOMContentLoaded", async () => {
  // Check current recording state from background
  const response = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  if (response && response.isRecording) {
    isRecording = true;
    startTime = response.startTime;
    updateUI(true);
    startTimer();
  }

  // Listen for level updates
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "LEVEL_UPDATE") {
      updateLevels(message.tabLevel, message.micLevel);
    } else if (message.type === "RECORDING_STOPPED") {
      handleRecordingStopped();
    } else if (message.type === "ERROR") {
      showError(message.error);
    }
  });
});

// Record button handler
recordBtn.addEventListener("click", async () => {
  if (isRecording) {
    await stopRecording();
  } else {
    await startRecording();
  }
});

async function startRecording() {
  try {
    // Request microphone permission first to ensure the extension has access
    // This permission persists for the extension origin
    await navigator.mediaDevices.getUserMedia({ audio: true });

    // Get the current active tab
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });

    if (!tab) {
      showError("No active tab found");
      return;
    }

    // URLs that cannot be captured - Chrome restricts audio capture on these
    const nonCapturablePatterns = [
      "chrome://",
      "chrome-extension://",
      "devtools://",
      "edge://",
      "about:",
      "chrome.google.com/webstore",
      "microsoftedge.microsoft.com/addons",
    ];

    // Check if the tab URL matches any non-capturable pattern
    const isNonCapturable = nonCapturablePatterns.some((pattern) =>
      tab.url.includes(pattern)
    );

    if (isNonCapturable) {
      showError("Cannot capture audio from this page");
      return;
    }

    // Send message to background to start recording
    const response = await chrome.runtime.sendMessage({
      type: "START_RECORDING",
      tabId: tab.id,
    });

    if (response.success) {
      isRecording = true;
      startTime = Date.now();
      updateUI(true);
      startTimer();
    } else {
      showError(response.error || "Failed to start recording");
    }
  } catch (error) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      showError("Microphone permission denied. Opening permission page...");
      chrome.tabs.create({ url: 'request_permission.html' });
    } else {
      showError(error.message || "Failed to start recording");
    }
  }
}

async function stopRecording() {
  try {
    const response = await chrome.runtime.sendMessage({
      type: "STOP_RECORDING",
    });

    if (response.success) {
      handleRecordingStopped();
    } else {
      showError(response.error || "Failed to stop recording");
    }
  } catch (error) {
    showError(error.message || "Failed to stop recording");
  }
}

function handleRecordingStopped() {
  isRecording = false;
  stopTimer();
  updateUI(false);
  updateLevels(0, 0);
}

function updateUI(recording) {
  if (recording) {
    recordBtn.classList.add("recording");
    btnText.textContent = "Stop Recording";
    recordIcon.style.display = "none";
    stopIcon.style.display = "flex";
    statusIndicator.classList.add("recording");
    statusText.textContent = "Recording...";
  } else {
    recordBtn.classList.remove("recording");
    btnText.textContent = "Start Recording";
    recordIcon.style.display = "flex";
    stopIcon.style.display = "none";
    statusIndicator.classList.remove("recording");
    statusText.textContent = "Ready to record";
    timerDisplay.textContent = "00:00";
  }
}

function startTimer() {
  if (timerInterval) clearInterval(timerInterval);

  timerInterval = setInterval(() => {
    const elapsed = Date.now() - startTime;
    const minutes = Math.floor(elapsed / 60000);
    const seconds = Math.floor((elapsed % 60000) / 1000);
    timerDisplay.textContent = `${minutes.toString().padStart(2, "0")}:${seconds
      .toString()
      .padStart(2, "0")}`;
  }, 1000);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function updateLevels(tab, mic) {
  tabLevel.style.width = `${Math.min(100, tab * 100)}%`;
  micLevel.style.width = `${Math.min(100, mic * 100)}%`;
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.style.display = "block";
}

function hideError() {
  errorMessage.style.display = "none";
}
