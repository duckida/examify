import type { PDFInfo, PageAnnotations, MarkRecord } from '../types';

const PREFIX = 'examify_';
const DB_NAME = 'examify';
const DB_VERSION = 1;
const DB_STORE = 'pdfs';
const CATEGORIES_KEY = PREFIX + 'categories';
// Categories that older builds silently created for every user.
const LEGACY_DEFAULT_CATEGORIES = ['maths', 'physics'];

function normalisePdfFilename(name: string): string {
  return name.replace(/%20/gi, ' ');
}

export interface SavedSession {
  pdfInfo: PDFInfo;
  totalPages: number;
  currentPage: number;
  annotations: Record<number, PageAnnotations>;
  marks: MarkRecord[];
  markSchemeInfo: PDFInfo | null;
  markSchemeTotalPages: number;
  parsedMarkSchemeText: string | null;
  category?: string;
}

export interface SavedSessionSummary {
  key: string;
  filename: string;
  category: string;
}

// --- Categories ---

export function getCategories(): string[] {
  try {
    const raw = localStorage.getItem(CATEGORIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    let categories = parsed
      .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      .map(c => c.trim())
      .filter(c => {
        const lower = c.toLowerCase();
        if (seen.has(lower)) return false;
        seen.add(lower);
        return true;
      });

    // Older versions pre-seeded "Maths" and "Physics". Drop them unless the
    // user explicitly re-adds them later.
    const seededLegacyDefaults =
      categories.length >= 2 &&
      categories[0].toLowerCase() === LEGACY_DEFAULT_CATEGORIES[0] &&
      categories[1].toLowerCase() === LEGACY_DEFAULT_CATEGORIES[1];
    if (seededLegacyDefaults) {
      categories = categories.slice(2);
      localStorage.setItem(CATEGORIES_KEY, JSON.stringify(categories));
    }

    return categories;
  } catch {
    return [];
  }
}

export function ensureCategory(name: string): string[] {
  const trimmed = name.trim();
  const categories = getCategories();
  if (trimmed && !categories.some(c => c.toLowerCase() === trimmed.toLowerCase())) {
    categories.push(trimmed);
    localStorage.setItem(CATEGORIES_KEY, JSON.stringify(categories));
  }
  return categories;
}

function getStorageKey(pdfInfo: PDFInfo): string {
  if (pdfInfo.id) {
    return PREFIX + pdfInfo.id;
  }
  if (pdfInfo.data) {
    return PREFIX + 'pdf_' + btoa(pdfInfo.data.slice(0, 64)).replace(/[/+=]/g, '_');
  }
  return PREFIX + 'unknown';
}

// --- IndexedDB helpers for large PDF data ---

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key: string, value: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

async function idbGet(key: string): Promise<string | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => { db.close(); resolve(req.result); };
    req.onerror = () => { db.close(); reject(req.error); };
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

// --- Save session ---

export function saveSession(session: SavedSession): boolean {
  try {
    const key = getStorageKey(session.pdfInfo);

    // Store large base64 data in IndexedDB (async, fire-and-forget)
    if (session.pdfInfo.data) {
      idbSet(key + ':pdfData', session.pdfInfo.data).catch(() => {});
    }
    if (session.markSchemeInfo?.data) {
      idbSet(key + ':msData', session.markSchemeInfo.data).catch(() => {});
    }

    // Store metadata in localStorage (sync)
    const msMeta = session.markSchemeInfo
      ? {
          id: session.markSchemeInfo.id,
          filename: normalisePdfFilename(session.markSchemeInfo.filename),
          featuredPaperId: session.markSchemeInfo.featuredPaperId,
        }
      : null;
    const pdfMeta = {
      id: session.pdfInfo.id,
      filename: normalisePdfFilename(session.pdfInfo.filename),
    };

    const payload = JSON.stringify({
      pdfInfo: pdfMeta,
      totalPages: session.totalPages,
      currentPage: session.currentPage,
      annotations: session.annotations,
      marks: session.marks,
      markSchemeInfo: msMeta,
      markSchemeTotalPages: session.markSchemeTotalPages,
      parsedMarkSchemeText: session.parsedMarkSchemeText,
      category: session.category ?? '',
    });
    localStorage.setItem(key, payload);
    localStorage.setItem(PREFIX + 'lastKey', key);
    return true;
  } catch (e) {
    console.warn('Failed to save session:', e);
    return false;
  }
}

// --- Load session metadata from localStorage (sync) ---

interface SessionMeta {
  key: string;
  pdfInfo: { id: string; filename: string };
  totalPages: number;
  currentPage: number;
  annotations: Record<number, PageAnnotations>;
  marks: MarkRecord[];
  markSchemeInfo: { id: string; filename: string; featuredPaperId?: string } | null;
  markSchemeTotalPages: number;
  parsedMarkSchemeText: string | null;
  category?: string;
}

function loadSessionMeta(key: string): SessionMeta | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data.pdfInfo) return null;
    return data as SessionMeta;
  } catch {
    return null;
  }
}

// --- Load full session (async, rebuilds PDF from IndexedDB) ---

export async function loadSessionAsync(key?: string): Promise<SavedSession | null> {
  const storageKey = key || localStorage.getItem(PREFIX + 'lastKey');
  if (!storageKey) return null;

  const meta = loadSessionMeta(storageKey);
  if (!meta) return null;

  try {
    // Load base64 data from IndexedDB
    const [pdfData, msData] = await Promise.all([
      idbGet(storageKey + ':pdfData'),
      meta.markSchemeInfo ? idbGet(storageKey + ':msData') : Promise.resolve(undefined),
    ]);

    // Rebuild PDFInfo with blob URLs
    const pdfInfo: PDFInfo = {
      id: meta.pdfInfo.id,
      filename: normalisePdfFilename(meta.pdfInfo.filename),
      url: '', // will be set below
      data: pdfData,
    };
    if (pdfData) {
      const blob = new Blob([Uint8Array.from(atob(pdfData), c => c.charCodeAt(0))], { type: 'application/pdf' });
      pdfInfo.url = URL.createObjectURL(blob);
    }

    let markSchemeInfo: PDFInfo | null = null;
    if (meta.markSchemeInfo) {
      markSchemeInfo = {
        id: meta.markSchemeInfo.id,
        filename: normalisePdfFilename(meta.markSchemeInfo.filename),
        url: '',
        data: msData,
        featuredPaperId: meta.markSchemeInfo.featuredPaperId,
      };
      if (msData) {
        const blob = new Blob([Uint8Array.from(atob(msData), c => c.charCodeAt(0))], { type: 'application/pdf' });
        markSchemeInfo.url = URL.createObjectURL(blob);
      }
    }

    return {
      pdfInfo,
      totalPages: meta.totalPages,
      currentPage: meta.currentPage,
      annotations: meta.annotations,
      marks: meta.marks,
      markSchemeInfo,
      markSchemeTotalPages: meta.markSchemeTotalPages,
      parsedMarkSchemeText: meta.parsedMarkSchemeText,
      category: meta.category ?? '',
    };
  } catch {
    return null;
  }
}

// --- Legacy sync loader (for initial React state) ---

export function loadLastSessionMeta(): SessionMeta | null {
  const key = localStorage.getItem(PREFIX + 'lastKey');
  if (!key) return null;
  return loadSessionMeta(key);
}

// --- List all saved sessions ---

export function getAllSavedSessions(): SavedSessionSummary[] {
  const sessions: SavedSessionSummary[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (
      k &&
      k.startsWith(PREFIX) &&
      k !== PREFIX + 'lastKey' &&
      k !== CATEGORIES_KEY
    ) {
      try {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const data = JSON.parse(raw);
        if (data.pdfInfo?.filename) {
          sessions.push({
            key: k,
            filename: normalisePdfFilename(data.pdfInfo.filename),
            category: typeof data.category === 'string' ? data.category : '',
          });
        }
      } catch {
        // skip corrupt entries
      }
    }
  }
  return sessions;
}

export async function deleteSession(key: string): Promise<void> {
  localStorage.removeItem(key);
  await idbDelete(key + ':pdfData').catch(() => {});
  await idbDelete(key + ':msData').catch(() => {});
}

export function clearLastSessionKey(): void {
  localStorage.removeItem(PREFIX + 'lastKey');
}
