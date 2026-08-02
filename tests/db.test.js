import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';

import { RecorderDB } from '../shared/db.js';

function databaseName(label) {
  return `RecorderDBTest-${label}-${crypto.randomUUID()}`;
}

async function deleteDatabase(name) {
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error);
  });
}

test('stores metadata and ordered chunks for one recording', async () => {
  const name = databaseName('ordered');
  const db = new RecorderDB(name);
  const recordingId = 'recording-ordered';

  try {
    await db.createRecording({ id: recordingId, status: 'STARTING' });
    await db.addChunk(recordingId, 1, new Blob(['second']));
    await db.addChunk(recordingId, 0, new Blob(['first']));
    await db.updateRecording(recordingId, { status: 'RECORDING' });

    const metadata = await db.getRecording(recordingId);
    const chunks = await db.getChunks(recordingId);

    assert.equal(metadata.status, 'RECORDING');
    assert.equal(chunks.length, 2);
    assert.equal(await chunks[0].text(), 'first');
    assert.equal(await chunks[1].text(), 'second');
  } finally {
    db.close();
    await deleteDatabase(name);
  }
});

test('deleting one recording never clears another session', async () => {
  const name = databaseName('isolation');
  const db = new RecorderDB(name);

  try {
    await db.createRecording({ id: 'recording-a', status: 'ERROR' });
    await db.createRecording({ id: 'recording-b', status: 'DOWNLOADING' });
    await db.addChunk('recording-a', 0, new Blob(['a']));
    await db.addChunk('recording-b', 0, new Blob(['b']));

    await db.deleteRecording('recording-a');

    assert.equal(await db.getRecording('recording-a'), undefined);
    assert.deepEqual(await db.getChunks('recording-a'), []);
    assert.equal((await db.getRecording('recording-b')).status, 'DOWNLOADING');
    assert.equal(await (await db.getChunks('recording-b'))[0].text(), 'b');
  } finally {
    db.close();
    await deleteDatabase(name);
  }
});

test('open is idempotent and recordings remain discoverable after reconnect', async () => {
  const name = databaseName('reconnect');
  const first = new RecorderDB(name);

  try {
    assert.equal(await first.open(), await first.open());
    await first.createRecording({ id: 'recoverable-recording', status: 'ERROR' });
    first.close();

    const second = new RecorderDB(name);
    const recordings = await second.listRecordings();
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].id, 'recoverable-recording');
    second.close();
  } finally {
    first.close();
    await deleteDatabase(name);
  }
});

test('v1 orphaned chunks migrate into a recoverable recording', async () => {
  const name = databaseName('legacy');
  const legacy = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('chunks', { autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  const write = legacy.transaction('chunks', 'readwrite');
  write.objectStore('chunks').add(new Blob(['legacy-a'], { type: 'audio/webm' }));
  write.objectStore('chunks').add(new Blob(['legacy-b'], { type: 'audio/webm' }));
  await new Promise((resolve, reject) => {
    write.oncomplete = resolve;
    write.onerror = () => reject(write.error);
    write.onabort = () => reject(write.error);
  });
  legacy.close();

  const migrated = new RecorderDB(name);
  try {
    const recordings = await migrated.listRecordings();
    assert.equal(recordings.length, 1);
    assert.equal(recordings[0].recoverable, true);
    assert.equal(recordings[0].chunkCount, 2);

    const chunks = await migrated.getChunks(recordings[0].id);
    assert.equal(await chunks[0].text(), 'legacy-a');
    assert.equal(await chunks[1].text(), 'legacy-b');
  } finally {
    migrated.close();
    await deleteDatabase(name);
  }
});
