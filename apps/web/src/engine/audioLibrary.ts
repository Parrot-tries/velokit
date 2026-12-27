/**
 * Local audio cache backed by IndexedDB. Charts keep pointing at
 * audio.mode = "local"; the decoded-capable bytes live here on this machine so
 * Studio imports survive reloads and Play can preload them without asking for
 * the file again. Nothing leaves the browser.
 */
export interface StoredChartAudio {
  id: string;
  name: string;
  type: string;
  size: number;
  savedAt: number;
  blob: Blob;
}

export const AUDIO_DB_NAME = "velokit-audio";
export const AUDIO_STORE_NAME = "chart-audio";
export const AUDIO_DB_VERSION = 1;
export const MAX_PERSISTED_AUDIO_BYTES = 160 * 1024 * 1024;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== "undefined";
}

function openAudioDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(AUDIO_DB_NAME, AUDIO_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(AUDIO_STORE_NAME)) {
        db.createObjectStore(AUDIO_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** Stores audio bytes for a chart id. Returns false when storage is unavailable or the blob is too large. */
export async function saveChartAudio(
  chartId: string,
  blob: Blob,
  meta?: { name?: string },
): Promise<boolean> {
  if (!chartId || !blob || blob.size === 0) return false;
  if (blob.size > MAX_PERSISTED_AUDIO_BYTES) return false;
  const db = await openAudioDb();
  if (!db) return false;
  try {
    const tx = db.transaction(AUDIO_STORE_NAME, "readwrite");
    const record: StoredChartAudio = {
      id: chartId,
      name: meta?.name?.trim() || "Chart audio",
      type: blob.type || "application/octet-stream",
      size: blob.size,
      savedAt: Date.now(),
      blob,
    };
    tx.objectStore(AUDIO_STORE_NAME).put(record);
    await transactionDone(tx);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export async function loadChartAudio(chartId: string): Promise<StoredChartAudio | null> {
  if (!chartId) return null;
  const db = await openAudioDb();
  if (!db) return null;
  try {
    const tx = db.transaction(AUDIO_STORE_NAME, "readonly");
    const result = await requestToPromise<StoredChartAudio | undefined>(
      tx.objectStore(AUDIO_STORE_NAME).get(chartId),
    );
    if (!result || !(result.blob instanceof Blob) || result.blob.size === 0) return null;
    return result;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function deleteChartAudio(chartId: string): Promise<void> {
  if (!chartId) return;
  const db = await openAudioDb();
  if (!db) return;
  try {
    const tx = db.transaction(AUDIO_STORE_NAME, "readwrite");
    tx.objectStore(AUDIO_STORE_NAME).delete(chartId);
    await transactionDone(tx);
  } catch {
    // Cache cleanup is best-effort.
  } finally {
    db.close();
  }
}
