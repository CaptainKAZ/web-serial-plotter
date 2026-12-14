import type { StoredElfMeta } from '../types';

const META_STORAGE_KEY = 'wsp.v2.elf_history_meta';
const ACTIVE_ELF_ID_KEY = 'wsp.v2.active_elf_id';
const IDB_NAME = 'wsp_v2_elf_store';
const IDB_STORE = 'elf_binaries';
const IDB_VERSION = 1;
const MAX_STORED_ELFS = 10;

// In-memory fallback when IndexedDB is unavailable
const memoryBlobFallback = new Map<string, Uint8Array>();

function openElfDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(id: string, bytes: Uint8Array): Promise<void> {
  const copy = new Uint8Array(bytes);
  memoryBlobFallback.set(id, copy);
  const db = await openElfDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(copy, id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}

async function idbGet(id: string): Promise<Uint8Array | null> {
  const db = await openElfDb();
  if (db) {
    const result = await new Promise<Uint8Array | null>((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => {
        db.close();
        const val = req.result;
        if (val instanceof Uint8Array) resolve(val);
        else if (val instanceof ArrayBuffer) resolve(new Uint8Array(val));
        else resolve(null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    });
    if (result) return result;
  }
  return memoryBlobFallback.get(id) ?? null;
}

async function idbDelete(id: string): Promise<void> {
  memoryBlobFallback.delete(id);
  const db = await openElfDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(id);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      resolve();
    };
  });
}

export async function computeShortHash(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    // Ensure plain ArrayBuffer for WebCrypto compatibility
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer;
    const digest = await crypto.subtle.digest('SHA-256', ab);
    return Array.from(new Uint8Array(digest).slice(0, 6))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fast FNV-1a fallback
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function listStoredElfMeta(): StoredElfMeta[] {
  try {
    const raw = localStorage.getItem(META_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.sort((a: StoredElfMeta, b: StoredElfMeta) => b.uploadedAt - a.uploadedAt);
  } catch {
    return [];
  }
}

function writeStoredElfMeta(list: StoredElfMeta[]): void {
  try {
    localStorage.setItem(META_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota warnings on metadata
  }
}

export function getActiveStoredElfId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_ELF_ID_KEY);
  } catch {
    return null;
  }
}

export function setActiveStoredElfId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_ELF_ID_KEY, id);
    else localStorage.removeItem(ACTIVE_ELF_ID_KEY);
  } catch {
    // Ignore
  }
}

/**
 * Saves an uploaded ELF binary + metadata (including exact upload timestamp for disambiguation).
 */
export async function saveUploadedElf(params: {
  fileName: string;
  bytes: Uint8Array;
  symbolCount: number;
  rttSymbolAddress: number | null;
  uploadedAt?: number;
}): Promise<StoredElfMeta> {
  const uploadedAt = params.uploadedAt ?? Date.now();
  const sha256Short = await computeShortHash(params.bytes);
  const id = `elf_${uploadedAt}_${sha256Short}`;

  const meta: StoredElfMeta = {
    id,
    fileName: params.fileName,
    uploadedAt,
    sizeBytes: params.bytes.byteLength,
    sha256Short,
    symbolCount: params.symbolCount,
    rttSymbolAddress: params.rttSymbolAddress,
  };

  await idbPut(id, params.bytes);

  const current = listStoredElfMeta();
  const next = [meta, ...current];
  while (next.length > MAX_STORED_ELFS) {
    const evicted = next.pop();
    if (evicted) {
      await idbDelete(evicted.id);
    }
  }

  writeStoredElfMeta(next);
  setActiveStoredElfId(id);
  return meta;
}

export async function loadStoredElfBytes(id: string): Promise<Uint8Array | null> {
  return idbGet(id);
}

export async function removeStoredElf(id: string): Promise<StoredElfMeta[]> {
  await idbDelete(id);
  const next = listStoredElfMeta().filter((m) => m.id !== id);
  writeStoredElfMeta(next);
  if (getActiveStoredElfId() === id) {
    setActiveStoredElfId(next[0]?.id ?? null);
  }
  return next;
}

export function formatElfTimestamp(uploadedAt: number, locale: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  const d = new Date(uploadedAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return locale === 'zh-CN' ? datePart : datePart;
}
