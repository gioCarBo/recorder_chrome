import {
  isBusyStatus,
  MessageType,
  normalizeState,
  POPUP_PORT_NAME,
  RecordingFormat,
  recordingElapsedMs,
  RecordingStatus as STATUS,
} from "../shared/protocol.js";
import { validateCapturableTab } from "../shared/tab-validation.js";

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
const micMeterItem = document.getElementById("mic-meter-item");
const includeMicrophoneToggle = document.getElementById("include-microphone");
const outputFormatSelect = document.getElementById("output-format");
const retryBtn = document.getElementById("retry-btn");
const discardBtn = document.getElementById("discard-btn");
const recoveryActions = document.getElementById("recovery-actions");
const MICROPHONE_PREFERENCE_KEY = "includeMicrophone";
const OUTPUT_FORMAT_PREFERENCE_KEY = "outputFormat";

let currentState = { status: STATUS.IDLE, startTime: null };
let includeMicrophonePreference = true;
let outputFormatPreference = RecordingFormat.WEBM;
let backgroundPort = null;
let timerInterval = null;
let lastElapsedMs = 0;
let inFlight = false;

document.addEventListener("DOMContentLoaded", initialize);
recordBtn.addEventListener("click", handleRecordAction);
retryBtn?.addEventListener("click", () => runRecoveryAction(MessageType.RETRY_DOWNLOAD));
discardBtn?.addEventListener("click", () => runRecoveryAction(MessageType.DISCARD_RECORDING));
includeMicrophoneToggle.addEventListener("change", handleMicrophonePreferenceChange);
outputFormatSelect.addEventListener("change", handleOutputFormatChange);

async function initialize() {
  configureAccessibility();
  connectToBackground();
  renderState();

  try {
    await loadMicrophonePreference();
    await loadOutputFormatPreference();
    await refreshState();
  } catch (error) {
    showError(error.message || "Unable to read the recorder state");
  }
}

function configureAccessibility() {
  statusIndicator.setAttribute("role", "status");
  statusIndicator.setAttribute("aria-live", "polite");
  statusIndicator.setAttribute("aria-atomic", "true");
  errorMessage.setAttribute("role", "alert");
  errorMessage.setAttribute("aria-live", "assertive");
  errorMessage.setAttribute("aria-atomic", "true");
  tabLevel.parentElement?.setAttribute("role", "meter");
  micLevel.parentElement?.setAttribute("role", "meter");
}

function connectToBackground() {
  try {
    backgroundPort = chrome.runtime.connect({ name: POPUP_PORT_NAME });
    backgroundPort.onMessage.addListener(handlePortMessage);
    backgroundPort.onDisconnect.addListener(() => {
      // Reading lastError prevents an unchecked runtime error on disconnect.
      void chrome.runtime.lastError;
      backgroundPort = null;
    });
  } catch (error) {
    showError(error.message || "Unable to connect to the recorder");
  }
}

function handlePortMessage(message) {
  switch (message?.type) {
    case MessageType.STATE_CHANGED:
      applyState(message.state ?? message.payload ?? message);
      break;
    case MessageType.LEVEL_UPDATE:
      updateLevels(
        message.tabLevel ?? message.levels?.tab,
        message.micLevel ?? message.levels?.mic,
      );
      break;
    case MessageType.ERROR:
      applyState({
        ...currentState,
        ...(message.state ?? {}),
        status: STATUS.ERROR,
        error: message.error ?? message.message ?? message.state?.error ?? currentState.error,
        recoverable:
          message.recoverable ?? message.state?.recoverable ?? currentState.recoverable,
      });
      break;
    default:
      break;
  }
}

async function refreshState() {
  const response = await chrome.runtime.sendMessage({ type: MessageType.GET_STATE });
  if (!response) {
    throw new Error("The recorder did not return its state");
  }

  applyState(response.state ?? response);
}

async function handleRecordAction() {
  if (inFlight) return;

  if (currentState.status === STATUS.RECORDING) {
    await stopRecording();
  } else if (currentState.status === STATUS.IDLE) {
    await startRecording();
  }
}

async function startRecording() {
  const includeMicrophone = includeMicrophoneToggle.checked;
  const format = outputFormatSelect.value;
  inFlight = true;
  hideError();
  renderState();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const validation = validateCapturableTab(tab);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    if (validation.url.protocol === "file:") {
      const fileAccessAllowed = await chrome.extension.isAllowedFileSchemeAccess();
      if (!fileAccessAllowed) {
        throw new Error("Enable “Allow access to file URLs” for this extension, then try again");
      }
    }
    const { tabId } = validation;
    if (includeMicrophone) {
      await preflightMicrophonePermission();
    }

    const response = await chrome.runtime.sendMessage({
      type: MessageType.START_RECORDING,
      tabId,
      includeMicrophone,
      format,
    });

    assertSuccessfulResponse(response, "Failed to start recording");
    hideError();
    applyResponseState(response);
  } catch (error) {
    if (includeMicrophone && isPermissionDenied(error)) {
      showError("Microphone permission denied. Grant access in the opened tab, then try again.");
      await openPermissionPage();
    } else {
      showError(error.message || "Failed to start recording");
    }
  } finally {
    inFlight = false;
    await refreshStateSafely();
    renderState();
  }
}

async function loadMicrophonePreference() {
  const stored = await chrome.storage.local.get(MICROPHONE_PREFERENCE_KEY);
  includeMicrophonePreference = stored[MICROPHONE_PREFERENCE_KEY] !== false;
  renderState();
}

async function loadOutputFormatPreference() {
  const stored = await chrome.storage.local.get(OUTPUT_FORMAT_PREFERENCE_KEY);
  outputFormatPreference = stored[OUTPUT_FORMAT_PREFERENCE_KEY] === RecordingFormat.MP3
    ? RecordingFormat.MP3
    : RecordingFormat.WEBM;
  renderState();
}

function handleMicrophonePreferenceChange() {
  includeMicrophonePreference = includeMicrophoneToggle.checked;
  renderState();
  chrome.storage.local.set({
    [MICROPHONE_PREFERENCE_KEY]: includeMicrophonePreference,
  }).catch((error) => {
    showError(error.message || "Unable to save the microphone preference");
  });
}

function handleOutputFormatChange() {
  outputFormatPreference = outputFormatSelect.value === RecordingFormat.MP3
    ? RecordingFormat.MP3
    : RecordingFormat.WEBM;
  renderState();
  chrome.storage.local.set({
    [OUTPUT_FORMAT_PREFERENCE_KEY]: outputFormatPreference,
  }).catch((error) => {
    showError(error.message || "Unable to save the output format preference");
  });
}

async function stopRecording() {
  inFlight = true;
  hideError();
  renderState();

  try {
    const response = await chrome.runtime.sendMessage({ type: MessageType.STOP_RECORDING });
    assertSuccessfulResponse(response, "Failed to stop recording");
    hideError();
    applyResponseState(response);
  } catch (error) {
    showError(error.message || "Failed to stop recording");
  } finally {
    inFlight = false;
    await refreshStateSafely();
    renderState();
  }
}

async function runRecoveryAction(type) {
  if (inFlight || currentState.status !== STATUS.ERROR || !currentState.recoverable) {
    return;
  }

  inFlight = true;
  hideError();
  renderState();

  try {
    const response = await chrome.runtime.sendMessage({ type });
    assertSuccessfulResponse(response, type === MessageType.RETRY_DOWNLOAD
      ? "Failed to retry the download"
      : "Failed to discard the recording");
    hideError();
    applyResponseState(response);
  } catch (error) {
    showError(error.message || "Recovery action failed");
  } finally {
    inFlight = false;
    await refreshStateSafely();
    renderState();
  }
}

async function preflightMicrophonePermission() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is not available in this browser");
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
  }
}

async function openPermissionPage() {
  try {
    await chrome.tabs.create({
      url: chrome.runtime.getURL("request_permission.html"),
    });
  } catch (error) {
    showError(`Microphone permission denied. ${error.message || "Open the permission page manually."}`);
  }
}

function isPermissionDenied(error) {
  return error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError";
}

function assertSuccessfulResponse(response, fallbackMessage) {
  if (!response || response.success === false || response.error) {
    throw new Error(response?.error || fallbackMessage);
  }
}

function applyResponseState(response) {
  if (response?.state) {
    applyState(response.state);
  } else if (response?.status || typeof response?.isRecording === "boolean") {
    applyState(response);
  }
}

async function refreshStateSafely() {
  const displayedError = errorMessage.style.display !== "none"
    ? errorMessage.textContent
    : "";

  try {
    await refreshState();
  } catch (error) {
    showError(error.message || "Unable to refresh the recorder state");
  }

  if (displayedError) {
    showError(displayedError);
  }
}

function applyState(nextState) {
  if (!nextState || typeof nextState !== "object") return;

  currentState = normalizeState(nextState);
  currentState.startTime = normalizeTimestamp(currentState.startTime);
  const { status } = currentState;

  if (status === STATUS.IDLE) {
    currentState.startTime = null;
    lastElapsedMs = 0;
    updateLevels(0, 0);
  }

  if (status === STATUS.ERROR) {
    showError(getErrorText(currentState.error) || "The recording could not be completed");
  } else {
    hideError();
  }

  renderState();
}

function renderState() {
  const status = currentState.status;
  const isRecording = status === STATUS.RECORDING;
  const isBusy = isBusyStatus(status) || inFlight;
  const labels = {
    [STATUS.IDLE]: ["Ready to record", "Start Recording"],
    [STATUS.STARTING]: ["Starting recording…", "Starting…"],
    [STATUS.RECORDING]: ["Recording…", "Stop Recording"],
    [STATUS.STOPPING]: ["Stopping recording…", "Stopping…"],
    [STATUS.FINALIZING]: ["Finalizing recording…", "Finalizing…"],
    [STATUS.DOWNLOADING]: ["Saving recording…", "Saving…"],
    [STATUS.ERROR]: ["Recording needs attention", "Recording unavailable"],
  };
  const [statusLabel, buttonLabel] = labels[status] || labels[STATUS.ERROR];
  const microphoneEnabled = status === STATUS.IDLE
    ? includeMicrophonePreference
    : currentState.includeMicrophone !== false;
  const outputFormat = status === STATUS.IDLE
    ? outputFormatPreference
    : currentState.format;

  statusText.textContent = statusLabel;
  btnText.textContent = buttonLabel;
  recordBtn.disabled = isBusy || (status !== STATUS.IDLE && status !== STATUS.RECORDING);
  recordBtn.classList.toggle("recording", isRecording);
  recordBtn.setAttribute("aria-pressed", String(isRecording));
  recordBtn.setAttribute("aria-busy", String(isBusy));
  recordBtn.setAttribute("aria-label", buttonLabel);
  recordIcon.style.display = isRecording ? "none" : "flex";
  stopIcon.style.display = isRecording ? "flex" : "none";
  includeMicrophoneToggle.checked = microphoneEnabled;
  includeMicrophoneToggle.disabled = status !== STATUS.IDLE || inFlight;
  outputFormatSelect.value = outputFormat;
  outputFormatSelect.disabled = status !== STATUS.IDLE || inFlight;
  micMeterItem.hidden = !microphoneEnabled;

  statusIndicator.classList.remove(
    "idle", "starting", "recording", "stopping", "finalizing", "downloading", "error",
  );
  statusIndicator.classList.add(status.toLowerCase());

  const showRecovery = status === STATUS.ERROR && currentState.recoverable === true;
  const showRetry = showRecovery && currentState.canRetryDownload !== false;
  if (recoveryActions) recoveryActions.hidden = !showRecovery;
  if (retryBtn) {
    retryBtn.hidden = !showRetry;
    retryBtn.disabled = inFlight;
    retryBtn.setAttribute("aria-busy", String(inFlight));
  }
  if (discardBtn) {
    discardBtn.hidden = !showRecovery;
    discardBtn.disabled = inFlight;
    discardBtn.setAttribute("aria-busy", String(inFlight));
  }

  updateTimerLifecycle();
}

function updateTimerLifecycle() {
  stopTimer();

  if (currentState.status === STATUS.IDLE || !currentState.startTime) {
    lastElapsedMs = 0;
    timerDisplay.textContent = "00:00";
    return;
  }

  updateTimerDisplay();
  if (currentState.status === STATUS.RECORDING || currentState.status === STATUS.STOPPING) {
    timerInterval = setInterval(updateTimerDisplay, 1000);
  }
}

function updateTimerDisplay() {
  lastElapsedMs = recordingElapsedMs(currentState, Date.now(), lastElapsedMs);
  const totalSeconds = Math.floor(lastElapsedMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  timerDisplay.textContent = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function updateLevels(tab, mic) {
  const tabPercent = normalizedLevel(tab);
  const micPercent = normalizedLevel(mic);
  tabLevel.style.width = `${tabPercent}%`;
  micLevel.style.width = `${micPercent}%`;
  tabLevel.parentElement?.setAttribute("aria-valuenow", String(Math.round(tabPercent)));
  micLevel.parentElement?.setAttribute("aria-valuenow", String(Math.round(micPercent)));
}

function normalizedLevel(value) {
  const numericValue = Number(value);
  return Number.isFinite(numericValue)
    ? Math.min(100, Math.max(0, numericValue * 100))
    : 0;
}

function normalizeTimestamp(value) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

function getErrorText(error) {
  if (typeof error === "string") return error;
  return error?.message || "";
}

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.style.display = "block";
}

function hideError() {
  errorMessage.textContent = "";
  errorMessage.style.display = "none";
}
