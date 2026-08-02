import { AUDIO_CONFIG } from '../shared/constants.js';
import { RecorderDB } from '../shared/db.js';
import { encodeMp3 } from './mp3.js';
import {
  MessageTarget,
  MessageType,
  normalizeRecordingFormat,
  RecordingFormat,
  RecordingStatus
} from '../shared/protocol.js';

const recorderDB = new RecorderDB();
const sessions = new Map();
const artifacts = new Map();
const BACKGROUND_URL = chrome.runtime.getURL('background/background.js');

let activeSession = null;
let monitoringRequested = false;
let levelInterval = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== MessageTarget.OFFSCREEN) {
    return undefined;
  }
  if (!isBackgroundSender(sender)) {
    sendResponse(failure(new Error('Unauthorized offscreen command'), 'UNAUTHORIZED_SENDER'));
    return false;
  }

  Promise.resolve(handleMessage(message))
    .then((response) => sendResponse(response))
    .catch((error) => {
      console.error('[Offscreen] Message handler failed:', error);
      sendResponse(failure(error));
    });
  return true;
});

async function handleMessage(message) {
  switch (message.type) {
    case MessageType.START_RECORDING:
      return startRecording(
        message.streamId,
        message.recordingId,
        message.includeMicrophone !== false,
        message.format
      );
    case MessageType.STOP_RECORDING:
      return stopRecording(message.recordingId);
    case MessageType.GET_RECORDING_STATUS:
      return getRecordingStatus(message.recordingId);
    case MessageType.PREPARE_DOWNLOAD:
      return prepareDownload(message.recordingId, Boolean(message.refresh));
    case MessageType.RELEASE_RECORDING:
      return releaseRecording(message.recordingId, false);
    case MessageType.DISCARD_RECORDING:
      return releaseRecording(message.recordingId, true);
    case MessageType.SET_LEVEL_MONITORING:
      return setLevelMonitoring(Boolean(message.enabled));
    default:
      return failure(new Error(`Unknown offscreen message: ${message.type}`), 'UNKNOWN_MESSAGE');
  }
}

async function getRecordingStatus(recordingId) {
  if (!isNonEmptyString(recordingId)) {
    return failure(new Error('GET_RECORDING_STATUS requires recordingId'), 'INVALID_RECORDING_ID');
  }

  const session = sessions.get(recordingId);
  if (session?.state === RecordingStatus.STARTING && session.startPromise) {
    await session.startPromise;
  }
  if (
    session &&
    [RecordingStatus.STOPPING, RecordingStatus.FINALIZING].includes(session.state)
  ) {
    await session.stopPromise;
  }

  await recorderDB.open();
  const metadata = await recorderDB.getRecording(recordingId);
  const currentSession = sessions.get(recordingId);
  if (!metadata && !currentSession) {
    return {
      success: true,
      found: false,
      activeRecordingId: activeSession?.id || null
    };
  }

  return {
    success: true,
    found: true,
    recordingId,
    active: activeSession?.id === recordingId,
    activeRecordingId: activeSession?.id || null,
    state: currentSession?.state || metadata.status || RecordingStatus.ERROR,
    startedAt: metadata?.createdAt || currentSession?.createdAt || null,
    filename: metadata?.filename || currentSession?.filename || null,
    format: currentSession?.format || metadata?.format || RecordingFormat.WEBM,
    includeMicrophone: currentSession?.includeMicrophone ?? (metadata?.includeMicrophone !== false),
    error: currentSession?.terminalError?.message || metadata?.error || null,
    recoverable: metadata?.recoverable !== false
  };
}

async function startRecording(streamId, recordingId, includeMicrophone, format) {
  if (!isNonEmptyString(recordingId) || !isNonEmptyString(streamId)) {
    return failure(
      new Error('START_RECORDING requires streamId and recordingId'),
      'INVALID_START_REQUEST'
    );
  }

  if (activeSession) {
    if (activeSession.id !== recordingId) {
      return failure(
        new Error(`Recording ${activeSession.id} is already active`),
        'RECORDING_BUSY'
      );
    }
    const result = await activeSession.startPromise;
    return { ...result, duplicate: true };
  }

  const knownSession = sessions.get(recordingId);
  if (knownSession) {
    const result = knownSession.startPromise
      ? await knownSession.startPromise
      : knownSession.startResult;
    return {
      ...(result || failure(new Error('Recording session already exists'), 'DUPLICATE_RECORDING')),
      duplicate: true,
      state: knownSession.state
    };
  }

  const session = createSession(recordingId, includeMicrophone, normalizeRecordingFormat(format));
  sessions.set(recordingId, session);
  activeSession = session;

  session.startPromise = initializeSession(session, streamId)
    .then((result) => {
      session.startResult = result;
      return result;
    })
    .catch(async (error) => {
      const normalized = normalizeError(error);
      session.state = RecordingStatus.ERROR;
      session.terminalError = normalized;
      await cleanupAudio(session);
      if (session.metadataCreated) {
        // Initialization failures happen before MediaRecorder starts, so there
        // is no useful audio to recover. Remove the empty session instead of
        // trapping the popup in a false recovery flow.
        await recorderDB.deleteRecording(session.id).catch((deleteError) => {
          console.warn('[Offscreen] Could not remove failed empty session:', deleteError);
        });
        session.metadataCreated = false;
      }
      if (activeSession === session) {
        activeSession = null;
      }
      const result = failure(normalized, normalized.code || 'START_FAILED', {
        recordingId: session.id,
        recoverable: false
      });
      session.startResult = result;
      session.stopResult = result;
      session.resolveStop(result);
      void notifyRecordingError(session, normalized);
      return result;
    });

  return session.startPromise;
}

async function initializeSession(session, streamId) {
  await recorderDB.open();
  const existing = await recorderDB.getRecording(session.id);
  if (existing) {
    throw codedError(
      `Recording ${session.id} already exists and will not be overwritten`,
      'DUPLICATE_RECORDING'
    );
  }

  await recorderDB.createRecording({
    id: session.id,
    status: RecordingStatus.STARTING,
    mimeType: null,
    filename: null,
    chunkCount: 0,
    recoverable: true,
    includeMicrophone: session.includeMicrophone,
    format: session.format,
    sourceMimeType: null,
    error: null
  });
  session.metadataCreated = true;

  session.audioContext = new AudioContext({ sampleRate: AUDIO_CONFIG.SAMPLE_RATE });
  if (session.audioContext.state === 'suspended') {
    await session.audioContext.resume();
  }

  session.destination = session.audioContext.createMediaStreamDestination();
  session.compressor = session.audioContext.createDynamicsCompressor();
  session.compressor.threshold.value = -6;
  session.compressor.knee.value = 6;
  session.compressor.ratio.value = 20;
  session.compressor.attack.value = 0.003;
  session.compressor.release.value = 0.25;
  session.compressor.connect(session.destination);

  session.tabStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });
  assertAudioTrack(session.tabStream, 'tab');
  watchStream(session, session.tabStream, 'Tab');
  session.tabChain = createInputChain(session, session.tabStream, 0.8);

  // tabCapture mutes normal tab playback. Keep playback outside the recording
  // gain/compressor path so monitoring remains natural.
  session.tabChain.source.connect(session.audioContext.destination);

  if (session.includeMicrophone) {
    try {
      session.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: AUDIO_CONFIG.SAMPLE_RATE
        },
        video: false
      });
    } catch (error) {
      throw codedError(`Microphone capture failed: ${normalizeError(error).message}`, 'MIC_REQUIRED');
    }
    assertAudioTrack(session.micStream, 'microphone');
    watchStream(session, session.micStream, 'Microphone');
    session.micChain = createInputChain(session, session.micStream, 0.8);
  }

  if (session.terminalError) {
    throw session.terminalError;
  }

  const selectedMimeType = selectMimeType();
  const recorderOptions = {
    audioBitsPerSecond: AUDIO_CONFIG.AUDIO_BITS_PER_SECOND
  };
  if (selectedMimeType) {
    recorderOptions.mimeType = selectedMimeType;
  }

  session.mediaRecorder = new MediaRecorder(session.destination.stream, recorderOptions);
  session.mimeType = session.mediaRecorder.mimeType || selectedMimeType || 'audio/webm';
  session.filename = buildFilename(
    session.createdAt,
    session.format === RecordingFormat.MP3 ? 'audio/mpeg' : session.mimeType
  );

  session.mediaRecorder.ondataavailable = (event) => queueChunk(session, event.data);
  session.mediaRecorder.onerror = (event) => {
    const error = event.error || codedError('MediaRecorder failed', 'MEDIA_RECORDER_ERROR');
    signalRecordingError(session, error);
  };
  session.mediaRecorder.onstop = () => settleFinalization(session);

  await recorderDB.updateRecording(session.id, {
    status: RecordingStatus.RECORDING,
    mimeType: session.mimeType,
    sourceMimeType: session.mimeType,
    format: session.format,
    filename: session.filename
  });

  session.mediaRecorder.start(AUDIO_CONFIG.RECORDING_CHUNK_INTERVAL);
  session.state = RecordingStatus.RECORDING;
  if (monitoringRequested) {
    startLevelMonitoring();
  }

  return {
    success: true,
    recordingId: session.id,
    mimeType: session.mimeType,
    format: session.format,
    includeMicrophone: session.includeMicrophone,
    state: session.state
  };
}

async function stopRecording(recordingId) {
  if (!isNonEmptyString(recordingId)) {
    return failure(new Error('STOP_RECORDING requires recordingId'), 'INVALID_STOP_REQUEST');
  }

  if (activeSession && activeSession.id !== recordingId) {
    return failure(
      new Error(`Active recording is ${activeSession.id}, not ${recordingId}`),
      'RECORDING_MISMATCH'
    );
  }

  let session = sessions.get(recordingId);
  if (!session) {
    await recorderDB.open();
    const stored = await recorderDB.getRecording(recordingId);
    if (stored && [RecordingStatus.FINALIZING, RecordingStatus.DOWNLOADING].includes(stored.status)) {
      return {
        success: true,
        recordingId,
        duplicate: true,
        state: stored.status,
        recoverable: true
      };
    }
    return failure(new Error(`Recording ${recordingId} is not active`), 'RECORDING_NOT_ACTIVE', {
      recordingId,
      recoverable: Boolean(stored)
    });
  }

  if (session.startPromise) {
    const startResult = await session.startPromise;
    if (!startResult.success) {
      return { ...startResult, duplicate: true };
    }
  }

  if ([RecordingStatus.STOPPING, RecordingStatus.FINALIZING].includes(session.state)) {
    return session.stopPromise;
  }
  if ([RecordingStatus.DOWNLOADING, RecordingStatus.ERROR].includes(session.state)) {
    return { ...session.stopResult, duplicate: true };
  }
  if (session.state !== RecordingStatus.RECORDING || !session.mediaRecorder) {
    return failure(new Error('Recorder is not in a stoppable state'), 'INVALID_RECORDER_STATE');
  }

  session.state = RecordingStatus.STOPPING;
  stopLevelMonitoring();
  void safeUpdateRecording(session.id, { status: RecordingStatus.STOPPING });

  try {
    session.mediaRecorder.requestData();
  } catch (error) {
    console.warn('[Offscreen] Could not request the final data chunk:', error);
  }

  try {
    session.mediaRecorder.stop();
  } catch (error) {
    signalRecordingError(session, error);
    settleFinalization(session);
  }

  return session.stopPromise;
}

function queueChunk(session, blob) {
  if (!blob || blob.size === 0) {
    return;
  }
  const sequence = session.nextSequence++;

  session.writeChain = session.writeChain.then(async () => {
    if (session.writeError) {
      return;
    }
    try {
      await recorderDB.addChunk(session.id, sequence, blob);
    } catch (error) {
      session.writeError = normalizeError(error);
      signalRecordingError(session, session.writeError);
    }
  });
}

function settleFinalization(session) {
  finalizeSession(session).then(
    (result) => session.resolveStop(result),
    (error) => session.resolveStop(failure(error, 'FINALIZATION_FAILED', {
      recordingId: session.id,
      recoverable: true
    }))
  );
}

function finalizeSession(session) {
  if (session.finalizationPromise) {
    return session.finalizationPromise;
  }

  session.finalizationPromise = (async () => {
    session.state = RecordingStatus.FINALIZING;
    stopLevelMonitoring();
    await safeUpdateRecording(session.id, { status: RecordingStatus.FINALIZING });

    try {
      await session.writeChain;
      const chunks = await recorderDB.getChunks(session.id);
      if (chunks.length === 0) {
        throw codedError('No audio data was captured; discard this empty recording', 'NO_AUDIO_DATA');
      }
      const sourceBlob = new Blob(chunks, { type: session.mimeType || 'audio/webm' });
      const output = session.format === RecordingFormat.MP3
        ? await encodeMp3(sourceBlob, session.audioContext)
        : sourceBlob;
      const outputMimeType = session.format === RecordingFormat.MP3
        ? 'audio/mpeg'
        : session.mimeType;
      const outputFilename = session.format === RecordingFormat.MP3
        ? buildFilename(session.createdAt, outputMimeType)
        : session.filename;
      const artifact = createArtifact(session.id, output, outputFilename, outputMimeType);

      await cleanupAudio(session);

      if (session.writeError) {
        throw codedError(
          `A recording chunk could not be saved: ${session.writeError.message}`,
          'CHUNK_WRITE_FAILED'
        );
      }
      if (session.terminalError) {
        throw session.terminalError;
      }

      await recorderDB.updateRecording(session.id, {
        status: RecordingStatus.FINALIZING,
        mimeType: artifact.mimeType,
        sourceMimeType: session.mimeType,
        format: session.format,
        filename: artifact.filename,
        chunkCount: session.nextSequence,
        size: output.size,
        error: null,
        recoverable: true
      });

      const response = await chrome.runtime.sendMessage({
        target: MessageTarget.BACKGROUND,
        type: MessageType.RECORDING_COMPLETE,
        recordingId: session.id,
        blobUrl: artifact.blobUrl,
        filename: artifact.filename,
        mimeType: artifact.mimeType,
        format: session.format,
        size: output.size
      });

      if (!response?.success) {
        throw codedError(
          response?.error || 'Background rejected the completed recording',
          'COMPLETION_REJECTED'
        );
      }

      session.state = RecordingStatus.DOWNLOADING;
      session.stopResult = {
        success: true,
        recordingId: session.id,
        state: session.state,
        filename: artifact.filename,
        mimeType: artifact.mimeType,
        format: session.format,
        size: output.size
      };
      await safeUpdateRecording(session.id, { status: RecordingStatus.DOWNLOADING });
      return session.stopResult;
    } catch (error) {
      const normalized = normalizeError(error);
      session.state = RecordingStatus.ERROR;
      session.terminalError ||= normalized;
      await cleanupAudio(session);
      await safeUpdateRecording(session.id, {
        status: RecordingStatus.ERROR,
        error: normalized.message,
        recoverable: true,
        chunkCount: session.nextSequence,
        mimeType: session.mimeType,
        sourceMimeType: session.mimeType,
        format: session.format,
        filename: session.filename
      });
      session.stopResult = failure(normalized, normalized.code || 'FINALIZATION_FAILED', {
        recordingId: session.id,
        state: session.state,
        recoverable: true
      });
      void notifyRecordingError(session, normalized);
      return session.stopResult;
    } finally {
      if (activeSession === session) {
        activeSession = null;
      }
    }
  })();

  return session.finalizationPromise;
}

async function prepareDownload(recordingId, refresh = false) {
  if (!isNonEmptyString(recordingId)) {
    return failure(new Error('PREPARE_DOWNLOAD requires recordingId'), 'INVALID_RECORDING_ID');
  }

  const active = activeSession?.id === recordingId ? activeSession : null;
  if (active && !artifacts.has(recordingId)) {
    return failure(new Error('Recording is not ready for download'), 'RECORDING_NOT_READY');
  }

  let artifact = refresh ? null : artifacts.get(recordingId);
  if (artifact?.size === 0) {
    revokeArtifact(recordingId);
    artifact = null;
  }
  if (!artifact) {
    await recorderDB.open();
    const metadata = await recorderDB.getRecording(recordingId);
    if (!metadata) {
      return failure(new Error(`Recording ${recordingId} was not found`), 'RECORDING_NOT_FOUND');
    }
    const chunks = await recorderDB.getChunks(recordingId);
    if (chunks.length === 0) {
      return failure(
        new Error('No audio data was captured; discard this empty recording'),
        'NO_AUDIO_DATA',
        { recordingId, recoverable: true, retryable: false }
      );
    }
    const format = normalizeRecordingFormat(metadata.format);
    const sourceMimeType = metadata.sourceMimeType || metadata.mimeType || 'audio/webm';
    const sourceBlob = new Blob(chunks, { type: sourceMimeType });
    const output = format === RecordingFormat.MP3
      ? await encodeMp3(sourceBlob)
      : sourceBlob;
    const mimeType = format === RecordingFormat.MP3 ? 'audio/mpeg' : sourceMimeType;
    const filename = metadata.filename || buildFilename(metadata.createdAt, mimeType);
    artifact = createArtifact(recordingId, output, filename, mimeType);
  }

  return {
    success: true,
    recordingId,
    blobUrl: artifact.blobUrl,
    filename: artifact.filename,
    mimeType: artifact.mimeType,
    size: artifact.size
  };
}

async function releaseRecording(recordingId, discarded) {
  if (!isNonEmptyString(recordingId)) {
    return failure(new Error('A recordingId is required'), 'INVALID_RECORDING_ID');
  }
  if (activeSession?.id === recordingId) {
    return failure(new Error('An active recording cannot be released'), 'RECORDING_ACTIVE');
  }

  await recorderDB.deleteRecording(recordingId);
  revokeArtifact(recordingId);
  sessions.delete(recordingId);
  return {
    success: true,
    recordingId,
    released: true,
    discarded
  };
}

function setLevelMonitoring(enabled) {
  monitoringRequested = enabled;
  if (enabled && activeSession?.state === RecordingStatus.RECORDING) {
    startLevelMonitoring();
  } else {
    stopLevelMonitoring();
  }
  return { success: true, enabled };
}

function startLevelMonitoring() {
  if (levelInterval || !monitoringRequested) {
    return;
  }

  levelInterval = setInterval(() => {
    const session = activeSession;
    if (!monitoringRequested || session?.state !== RecordingStatus.RECORDING) {
      stopLevelMonitoring();
      return;
    }

    void chrome.runtime.sendMessage({
      target: MessageTarget.BACKGROUND,
      type: MessageType.LEVEL_UPDATE,
      recordingId: session.id,
      tabLevel: readLevel(session.tabChain?.analyser),
      micLevel: readLevel(session.micChain?.analyser)
    }).catch(() => {});
  }, AUDIO_CONFIG.LEVEL_UPDATE_INTERVAL);
}

function stopLevelMonitoring() {
  if (levelInterval) {
    clearInterval(levelInterval);
    levelInterval = null;
  }
}

function readLevel(analyser) {
  if (!analyser) {
    return 0;
  }
  const samples = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(samples);
  let sumSquares = 0;
  for (const sample of samples) {
    const normalized = (sample - 128) / 128;
    sumSquares += normalized * normalized;
  }
  return Math.min(1, Math.sqrt(sumSquares / samples.length) * 2);
}

function createInputChain(session, stream, gainValue) {
  const source = session.audioContext.createMediaStreamSource(stream);
  const gain = session.audioContext.createGain();
  const analyser = session.audioContext.createAnalyser();
  gain.gain.value = gainValue;
  analyser.fftSize = AUDIO_CONFIG.LEVEL_SAMPLE_COUNT;

  source.connect(analyser);
  source.connect(gain);
  gain.connect(session.compressor);
  return { source, gain, analyser };
}

function watchStream(session, stream, label) {
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (
        !session.intentionalShutdown &&
        [RecordingStatus.STARTING, RecordingStatus.RECORDING].includes(session.state)
      ) {
        signalRecordingError(
          session,
          codedError(`${label} audio track ended unexpectedly`, 'TRACK_ENDED')
        );
      }
    }, { once: true });
  }
}

function signalRecordingError(session, error) {
  if (session.terminalError) {
    return;
  }

  const normalized = normalizeError(error);
  session.terminalError = normalized;
  void safeUpdateRecording(session.id, {
    status: RecordingStatus.ERROR,
    error: normalized.message,
    recoverable: true
  });
  void notifyRecordingError(session, normalized);

  if (session.state === RecordingStatus.RECORDING && session.mediaRecorder) {
    session.state = RecordingStatus.STOPPING;
    stopLevelMonitoring();
    try {
      if (session.mediaRecorder.state !== 'inactive') {
        session.mediaRecorder.stop();
      } else {
        settleFinalization(session);
      }
    } catch (stopError) {
      console.error('[Offscreen] Failed to stop after recording error:', stopError);
      settleFinalization(session);
    }
  }
}

async function notifyRecordingError(session, error) {
  if (session.errorNotified) {
    return;
  }
  session.errorNotified = true;
  try {
    await chrome.runtime.sendMessage({
      target: MessageTarget.BACKGROUND,
      type: MessageType.ERROR,
      source: 'offscreen',
      recordingId: session.id,
      error: error.message,
      code: error.code || 'RECORDING_ERROR',
      recoverable: session.metadataCreated,
      retryable: error.code !== 'NO_AUDIO_DATA'
    });
  } catch (sendError) {
    console.warn('[Offscreen] Could not report recording error:', sendError);
  }
}

async function cleanupAudio(session) {
  session.intentionalShutdown = true;
  if (activeSession === session) {
    stopLevelMonitoring();
  }

  for (const stream of [session.tabStream, session.micStream]) {
    stream?.getTracks().forEach((track) => track.stop());
  }
  session.tabStream = null;
  session.micStream = null;

  for (const chain of [session.tabChain, session.micChain]) {
    for (const node of [chain?.source, chain?.gain, chain?.analyser]) {
      try {
        node?.disconnect();
      } catch (_error) {
        // A disconnected AudioNode is already clean.
      }
    }
  }
  session.tabChain = null;
  session.micChain = null;

  try {
    session.compressor?.disconnect();
  } catch (_error) {
    // A disconnected AudioNode is already clean.
  }
  session.compressor = null;

  if (session.audioContext && session.audioContext.state !== 'closed') {
    try {
      await session.audioContext.close();
    } catch (error) {
      console.warn('[Offscreen] Could not close AudioContext:', error);
    }
  }
  session.audioContext = null;
  session.destination = null;
  if (session.mediaRecorder) {
    session.mediaRecorder.ondataavailable = null;
    session.mediaRecorder.onerror = null;
    session.mediaRecorder.onstop = null;
  }
  session.mediaRecorder = null;
}

async function safeUpdateRecording(recordingId, updates) {
  try {
    await recorderDB.updateRecording(recordingId, updates);
  } catch (error) {
    console.warn('[Offscreen] Could not update recording metadata:', error);
  }
}

function createSession(recordingId, includeMicrophone, format = RecordingFormat.WEBM) {
  let resolveStop;
  const stopPromise = new Promise((resolve) => {
    resolveStop = resolve;
  });
  return {
    id: recordingId,
    includeMicrophone,
    format,
    createdAt: Date.now(),
    state: RecordingStatus.STARTING,
    startPromise: null,
    startResult: null,
    stopPromise,
    resolveStop,
    stopResult: null,
    finalizationPromise: null,
    writeChain: Promise.resolve(),
    writeError: null,
    terminalError: null,
    errorNotified: false,
    metadataCreated: false,
    intentionalShutdown: false,
    nextSequence: 0,
    mimeType: null,
    filename: null,
    audioContext: null,
    destination: null,
    compressor: null,
    tabStream: null,
    micStream: null,
    tabChain: null,
    micChain: null,
    mediaRecorder: null
  };
}

function createArtifact(recordingId, blob, filename, mimeType) {
  revokeArtifact(recordingId);
  const artifact = {
    blobUrl: URL.createObjectURL(blob),
    filename,
    mimeType: mimeType || blob.type || 'audio/webm',
    size: blob.size
  };
  artifacts.set(recordingId, artifact);
  return artifact;
}

function revokeArtifact(recordingId) {
  const artifact = artifacts.get(recordingId);
  if (artifact) {
    URL.revokeObjectURL(artifact.blobUrl);
    artifacts.delete(recordingId);
  }
}

function selectMimeType() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4'
  ];
  if (typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  return candidates.find((mimeType) => MediaRecorder.isTypeSupported(mimeType)) || '';
}

function buildFilename(timestamp, mimeType) {
  const date = new Date(timestamp || Date.now());
  const safeTimestamp = date.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const extension = mimeType?.includes('mpeg')
    ? 'mp3'
    : mimeType?.includes('ogg')
    ? 'ogg'
    : mimeType?.includes('mp4')
      ? 'm4a'
      : 'webm';
  return `recording_${safeTimestamp}.${extension}`;
}

function assertAudioTrack(stream, label) {
  if (!stream?.getAudioTracks().length) {
    throw codedError(`No ${label} audio track is available`, 'AUDIO_TRACK_MISSING');
  }
}

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeError(value) {
  if (value instanceof Error) {
    return value;
  }
  if (value && typeof value === 'object' && typeof value.message === 'string') {
    return codedError(value.message, value.code || 'RECORDING_ERROR');
  }
  return new Error(String(value || 'Unknown recording error'));
}

function failure(error, code = 'RECORDING_ERROR', details = {}) {
  const normalized = normalizeError(error);
  return {
    success: false,
    error: normalized.message,
    code: normalized.code || code,
    ...details
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isBackgroundSender(sender) {
  return sender?.id === chrome.runtime.id &&
    !sender.tab &&
    (sender.url === BACKGROUND_URL || typeof sender.url === 'undefined');
}
