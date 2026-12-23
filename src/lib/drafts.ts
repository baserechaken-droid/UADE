export interface LocalDraft {
  key: string; // `${projectId}:${filePath}`
  projectId: string;
  filePath: string;
  content: string;
  baseMtime?: string;
  updatedAt: number;
}

const DB_NAME = 'uade_drafts_db';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';
const FALLBACK_KEY = 'uade_drafts_fallback_v1';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDraftDb(): Promise<IDBDatabase> | null {
  if (typeof indexedDB === 'undefined') return null;
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function readFallbackMap(): Record<string, LocalDraft> {
  try {
    const raw = localStorage.getItem(FALLBACK_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeFallbackMap(map: Record<string, LocalDraft>): void {
  try {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(map));
  } catch {
    // ignore quota error
  }
}

export function draftKey(projectId: string, filePath: string): string {
  return `${projectId}:${filePath}`;
}

export async function saveLocalDraft(
  projectId: string,
  filePath: string,
  content: string,
  baseMtime?: string
): Promise<void> {
  const entry: LocalDraft = {
    key: draftKey(projectId, filePath),
    projectId,
    filePath,
    content: content.slice(0, 500_000),
    baseMtime,
    updatedAt: Date.now(),
  };
  const dbp = openDraftDb();
  if (!dbp) {
    const map = readFallbackMap();
    map[entry.key] = entry;
    writeFallbackMap(map);
    return;
  }
  try {
    const db = await dbp;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    const map = readFallbackMap();
    map[entry.key] = entry;
    writeFallbackMap(map);
  }
}

export async function getLocalDraft(projectId: string, filePath: string): Promise<LocalDraft | null> {
  const key = draftKey(projectId, filePath);
  const dbp = openDraftDb();
  if (!dbp) {
    return readFallbackMap()[key] || null;
  }
  try {
    const db = await dbp;
    return await new Promise<LocalDraft | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as LocalDraft | undefined) || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return readFallbackMap()[key] || null;
  }
}

export async function deleteLocalDraft(projectId: string, filePath: string): Promise<void> {
  const key = draftKey(projectId, filePath);
  const map = readFallbackMap();
  if (key in map) {
    delete map[key];
    writeFallbackMap(map);
  }
  const dbp = openDraftDb();
  if (!dbp) return;
  try {
    const db = await dbp;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup error
  }
}
