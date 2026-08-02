const DB_NAME = 'AudioRecorderDB';
const DB_VERSION = 2;
const LEGACY_CHUNK_STORE = 'chunks';
const RECORDING_STORE = 'recordings';
const CHUNK_STORE = 'recordingChunks';
const RECORDING_INDEX = 'recordingId';

/**
 * IndexedDB storage for recoverable recording sessions.
 *
 * Version 1 stored every chunk in one auto-incrementing `chunks` store. That
 * store is kept during the v2 migration. Any orphaned v1 chunks are moved into
 * a recoverable v2 session; new writes are scoped by recording id so starting
 * a recording can never erase another one.
 */
export class RecorderDB {
  constructor(dbName = DB_NAME) {
    this.dbName = dbName;
    this.db = null;
    this.openPromise = null;
  }

  async open() {
    if (this.db) {
      return this.db;
    }
    if (this.openPromise) {
      return this.openPromise;
    }

    this.openPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);
      let settled = false;

      const fail = (error) => {
        if (!settled) {
          settled = true;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };

      request.onupgradeneeded = (event) => {
        const database = event.target.result;

        // Preserve the original v1 store, including all of its data.
        if (!database.objectStoreNames.contains(LEGACY_CHUNK_STORE)) {
          database.createObjectStore(LEGACY_CHUNK_STORE, { autoIncrement: true });
        }
        if (!database.objectStoreNames.contains(RECORDING_STORE)) {
          database.createObjectStore(RECORDING_STORE, { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains(CHUNK_STORE)) {
          const chunkStore = database.createObjectStore(CHUNK_STORE, {
            keyPath: ['recordingId', 'sequence']
          });
          chunkStore.createIndex(RECORDING_INDEX, 'recordingId', { unique: false });
        }

        if (event.oldVersion === 1) {
          this.#migrateLegacyChunks(event.target.transaction);
        }
      };

      request.onerror = () => fail(request.error || new Error('Could not open recording database'));
      request.onblocked = () => fail(new Error('Recording database upgrade is blocked'));
      request.onsuccess = () => {
        const database = request.result;
        if (settled) {
          database.close();
          return;
        }

        settled = true;
        this.db = database;
        database.onversionchange = () => {
          database.close();
          if (this.db === database) {
            this.db = null;
          }
        };
        database.onclose = () => {
          if (this.db === database) {
            this.db = null;
          }
        };
        resolve(database);
      };
    });

    try {
      return await this.openPromise;
    } finally {
      this.openPromise = null;
    }
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.openPromise = null;
  }

  async createRecording(recording) {
    this.#assertRecordingId(recording?.id);
    const database = await this.open();
    const transaction = database.transaction(RECORDING_STORE, 'readwrite');
    const completed = this.#transactionComplete(transaction);
    const now = Date.now();

    transaction.objectStore(RECORDING_STORE).add({
      ...recording,
      createdAt: recording.createdAt || now,
      updatedAt: now
    });
    await completed;
  }

  async updateRecording(recordingId, updates) {
    this.#assertRecordingId(recordingId);
    const database = await this.open();
    const transaction = database.transaction(RECORDING_STORE, 'readwrite');
    const completed = this.#transactionComplete(transaction);
    const store = transaction.objectStore(RECORDING_STORE);
    let current;
    try {
      current = await this.#requestResult(store.get(recordingId));
    } catch (error) {
      await completed.catch(() => {});
      throw error;
    }

    if (!current) {
      transaction.abort();
      await completed.catch(() => {});
      throw new Error(`Recording ${recordingId} does not exist`);
    }

    store.put({
      ...current,
      ...updates,
      id: recordingId,
      updatedAt: Date.now()
    });
    await completed;
  }

  async getRecording(recordingId) {
    this.#assertRecordingId(recordingId);
    const database = await this.open();
    const transaction = database.transaction(RECORDING_STORE, 'readonly');
    const completed = this.#transactionComplete(transaction);
    let result;
    try {
      result = await this.#requestResult(
        transaction.objectStore(RECORDING_STORE).get(recordingId)
      );
    } catch (error) {
      await completed.catch(() => {});
      throw error;
    }
    await completed;
    return result;
  }

  async listRecordings() {
    const database = await this.open();
    const transaction = database.transaction(RECORDING_STORE, 'readonly');
    const completed = this.#transactionComplete(transaction);
    let results;
    try {
      results = await this.#requestResult(
        transaction.objectStore(RECORDING_STORE).getAll()
      );
    } catch (error) {
      await completed.catch(() => {});
      throw error;
    }
    await completed;
    return results;
  }

  async addChunk(recordingId, sequence, blob) {
    this.#assertRecordingId(recordingId);
    if (!Number.isSafeInteger(sequence) || sequence < 0) {
      throw new TypeError('Chunk sequence must be a non-negative safe integer');
    }
    if (!(blob instanceof Blob)) {
      throw new TypeError('Recording chunk must be a Blob');
    }

    const database = await this.open();
    const transaction = database.transaction(CHUNK_STORE, 'readwrite');
    const completed = this.#transactionComplete(transaction);
    transaction.objectStore(CHUNK_STORE).add({ recordingId, sequence, blob });
    await completed;
  }

  async getChunks(recordingId) {
    this.#assertRecordingId(recordingId);
    const database = await this.open();
    const transaction = database.transaction(CHUNK_STORE, 'readonly');
    const completed = this.#transactionComplete(transaction);
    const range = IDBKeyRange.bound(
      [recordingId, 0],
      [recordingId, Number.MAX_SAFE_INTEGER]
    );
    let records;
    try {
      records = await this.#requestResult(
        transaction.objectStore(CHUNK_STORE).getAll(range)
      );
    } catch (error) {
      await completed.catch(() => {});
      throw error;
    }
    await completed;
    return records.map((record) => record.blob);
  }

  async deleteRecording(recordingId) {
    this.#assertRecordingId(recordingId);
    const database = await this.open();
    const transaction = database.transaction(
      [RECORDING_STORE, CHUNK_STORE],
      'readwrite'
    );
    const completed = this.#transactionComplete(transaction);
    const chunkStore = transaction.objectStore(CHUNK_STORE);
    const index = chunkStore.index(RECORDING_INDEX);
    const cursorRequest = index.openKeyCursor(IDBKeyRange.only(recordingId));

    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        return;
      }
      chunkStore.delete(cursor.primaryKey);
      cursor.continue();
    };
    transaction.objectStore(RECORDING_STORE).delete(recordingId);
    await completed;
  }

  #migrateLegacyChunks(transaction) {
    const legacyStore = transaction.objectStore(LEGACY_CHUNK_STORE);
    const recordingStore = transaction.objectStore(RECORDING_STORE);
    const chunkStore = transaction.objectStore(CHUNK_STORE);
    const recordingId = `legacy-${Date.now()}-${crypto.randomUUID()}`;
    const createdAt = Date.now();
    let metadata = null;
    let sequence = 0;
    const cursorRequest = legacyStore.openCursor();

    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) {
        if (metadata) {
          recordingStore.put({
            ...metadata,
            chunkCount: sequence,
            updatedAt: Date.now()
          });
        }
        return;
      }

      if (cursor.value instanceof Blob) {
        if (!metadata) {
          const mimeType = cursor.value.type || 'audio/webm';
          metadata = {
            id: recordingId,
            status: 'ERROR',
            mimeType,
            filename: `recording_recovered_${new Date(createdAt).toISOString().replace(/[:.]/g, '-').slice(0, 19)}.webm`,
            chunkCount: 0,
            recoverable: true,
            error: 'Recovered from the previous storage format',
            createdAt,
            updatedAt: createdAt
          };
          recordingStore.add(metadata);
        }
        chunkStore.add({ recordingId, sequence, blob: cursor.value });
        sequence += 1;
        cursor.delete();
      }
      cursor.continue();
    };
  }

  #assertRecordingId(recordingId) {
    if (typeof recordingId !== 'string' || !recordingId.trim()) {
      throw new TypeError('A non-empty recording id is required');
    }
  }

  #requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
    });
  }

  #transactionComplete(transaction) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = () => {
        if (!settled) {
          settled = true;
          reject(transaction.error || new Error('IndexedDB transaction failed'));
        }
      };

      transaction.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      transaction.onerror = fail;
      transaction.onabort = fail;
    });
  }
}
