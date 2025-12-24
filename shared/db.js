/**
 * Simple IndexedDB wrapper for storing recording chunks.
 * This helps avoid OOM errors by storing chunks on disk (via IDB) 
 * instead of keeping them all in a JS array in memory.
 */
export class RecorderDB {
  constructor(dbName = 'AudioRecorderDB', storeName = 'chunks') {
    this.dbName = dbName;
    this.storeName = storeName;
    this.db = null;
  }

  async open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);

      request.onerror = (event) => {
        console.error('[RecorderDB] Database error:', event.target.error);
        reject(event.target.error);
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve();
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        // Create an object store with autoIncrement key to maintain order
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { autoIncrement: true });
        }
      };
    });
  }

  async addChunk(blob) {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not open'));

      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      const request = store.add(blob);

      request.onsuccess = () => resolve();
      request.onerror = (event) => reject(event.target.error);
    });
  }

  async getAllChunks() {
    return new Promise((resolve, reject) => {
      if (!this.db) return reject(new Error('Database not open'));

      const transaction = this.db.transaction([this.storeName], 'readonly');
      const store = transaction.objectStore(this.storeName);
      const request = store.getAll();

      request.onsuccess = (event) => {
        // Result is an array of values (blobs) sorted by key (insertion order)
        resolve(event.target.result);
      };
      request.onerror = (event) => reject(event.target.error);
    });
  }

  async clear() {
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve(); // Treat as success if already closed/null

      const transaction = this.db.transaction([this.storeName], 'readwrite');
      const store = transaction.objectStore(this.storeName);
      const request = store.clear();

      request.onsuccess = () => resolve();
      request.onerror = (event) => reject(event.target.error);
    });
  }
}
