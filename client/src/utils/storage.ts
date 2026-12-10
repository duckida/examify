import type { PDFInfo, PageAnnotations, MarkRecord } from '../types';

const PREFIX = 'examify_';
const DB_NAME = 'examify';
const DB_VERSION = 1;
const DB_STORE = 'pdfs';
const CATEGORIES_KEY = PREFIX + 'categories';
const LAST_KEY = PREFIX + 'lastKey';
const MIGRATION_FLAG = PREFIX + 'idbMigrated';
const SETTING_PREFIX = 'setting:';
// Categories that older builds silently created for every user.
const LEGACY_DEFAULT_CATEGORIES = ['maths', 'physics'];
// Settings that older builds kept in localStorage. These are migrated into
// IndexedDB on first load and namespaced under SETTING_PREFIX.
const LEGACY_SETTING_KEYS = [
  'aiProvider',
  'hackClubApiKey',
  'markingModel',
  'parsingModel',
  'enableReasoning',
  'darkMode',
] as const;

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

export interface AppSettings {
  aiProvider: 'free' | 'hackclub';
  hackClubApiKey: string;
  markingModel: string;
  parsingModel: string;
  enableReasoning: boolean;
  /** null when the user has never chosen a theme explicitly. */
  darkMode: 'light' | 'dark' | null;
  /**
   * The provider a real AI job (mark/parse) was last sent to, which may
   * differ from the currently selected `aiProvider` if the user changed the
   * setting afterwards without running anything. Null until a job runs.
   */
  lastAiProvider: 'free' | 'hackclub' | null;
  /** Epoch ms of the last AI job attempt, or null if none has run yet. */
  lastAiUsedAt: number | null;
  lastAiJobKind: 'mark' | 'parse' | null;
}

const DEFAULT_SETTINGS: AppSettings = {
  aiProvider: 'free',
  hackClubApiKey: '',
  markingModel: '',
  parsingModel: '',
  enableReasoning: true,
  darkMode: null,
  lastAiProvider: null,
  lastAiUsedAt: null,
  lastAiJobKind: null,
};

// --- IndexedDB plumbing ---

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

// Low-level helpers: these deliberately skip the migration gate so the
// migration itself can use them without recursing.
async function idbSetRaw(key: string, value: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    // Quota failures can surface as an abort without an error event. Without
    // this the promise would never settle and save failures would go unnoticed.
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB write aborted'));
    };
  });
}

async function idbGetRaw(key: string): Promise<string | undefined> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => { db.close(); resolve(req.result); };
    req.onerror = () => { db.close(); reject(req.error); };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB read aborted'));
    };
  });
}

async function idbDeleteRaw(key: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB delete aborted'));
    };
  });
}

async function idbKeysRaw(): Promise<string[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).getAllKeys();
    req.onsuccess = () => { db.close(); resolve(req.result as string[]); };
    req.onerror = () => { db.close(); reject(req.error); };
    tx.onabort = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB key listing aborted'));
    };
  });
}

// --- Legacy localStorage migration ---

async function migrateLegacyStorage(): Promise<void> {
  try {
    if (await idbGetRaw(MIGRATION_FLAG)) return;
  } catch {
    // IndexedDB is unavailable — nothing we can migrate to.
    return;
  }

  try {
    const legacySettings = new Set<string>(LEGACY_SETTING_KEYS);
    const writes: Array<[string, string]> = [];
    const removals: string[] = [];

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (!key.startsWith(PREFIX) && !legacySettings.has(key)) continue;

      const value = localStorage.getItem(key);
      if (value != null) {
        const target = legacySettings.has(key) ? SETTING_PREFIX + key : key;
        writes.push([target, value]);
      }
      removals.push(key);
    }

    for (const [key, value] of writes) {
      await idbSetRaw(key, value);
    }
    await idbSetRaw(MIGRATION_FLAG, '1');
    for (const key of removals) localStorage.removeItem(key);
  } catch (e) {
    console.warn('Failed to migrate legacy storage to IndexedDB:', e);
  }
}

let readyPromise: Promise<void> | null = null;

function ready(): Promise<void> {
  if (!readyPromise) readyPromise = migrateLegacyStorage();
  return readyPromise;
}

async function idbSet(key: string, value: string): Promise<void> {
  await ready();
  return idbSetRaw(key, value);
}

async function idbGet(key: string): Promise<string | undefined> {
  await ready();
  return idbGetRaw(key);
}

async function idbDelete(key: string): Promise<void> {
  await ready();
  return idbDeleteRaw(key);
}

async function idbKeys(): Promise<string[]> {
  await ready();
  return idbKeysRaw();
}

// --- Categories ---

export async function getCategories(): Promise<string[]> {
  try {
    const raw = await idbGet(CATEGORIES_KEY);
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
      await idbSet(CATEGORIES_KEY, JSON.stringify(categories));
    }

    return categories;
  } catch {
    return [];
  }
}

export async function ensureCategory(name: string): Promise<string[]> {
  const trimmed = name.trim();
  const categories = await getCategories();
  if (trimmed && !categories.some(c => c.toLowerCase() === trimmed.toLowerCase())) {
    categories.push(trimmed);
    await idbSet(CATEGORIES_KEY, JSON.stringify(categories)).catch(() => {});
  }
  return categories;
}

// --- Settings ---

export async function loadSettings(): Promise<AppSettings> {
  const settings: AppSettings = { ...DEFAULT_SETTINGS };
  try {
    const [provider, apiKey, marking, parsing, reasoning, dark, lastProvider, lastUsedAt, lastKind] =
      await Promise.all([
        idbGet(SETTING_PREFIX + 'aiProvider'),
        idbGet(SETTING_PREFIX + 'hackClubApiKey'),
        idbGet(SETTING_PREFIX + 'markingModel'),
        idbGet(SETTING_PREFIX + 'parsingModel'),
        idbGet(SETTING_PREFIX + 'enableReasoning'),
        idbGet(SETTING_PREFIX + 'darkMode'),
        idbGet(SETTING_PREFIX + 'lastAiProvider'),
        idbGet(SETTING_PREFIX + 'lastAiUsedAt'),
        idbGet(SETTING_PREFIX + 'lastAiJobKind'),
      ]);

    if (provider === 'hackclub' || provider === 'free') settings.aiProvider = provider;
    if (apiKey != null) settings.hackClubApiKey = apiKey;
    if (marking != null) settings.markingModel = marking;
    if (parsing != null) settings.parsingModel = parsing;
    if (reasoning != null) settings.enableReasoning = reasoning !== 'false';
    if (dark === 'light' || dark === 'dark') settings.darkMode = dark;
    if (lastProvider === 'hackclub' || lastProvider === 'free') {
      settings.lastAiProvider = lastProvider;
    }
    const lastUsed = lastUsedAt != null ? Number(lastUsedAt) : NaN;
    if (Number.isFinite(lastUsed) && lastUsed > 0) settings.lastAiUsedAt = lastUsed;
    if (lastKind === 'mark' || lastKind === 'parse') settings.lastAiJobKind = lastKind;
  } catch {
    // Fall back to defaults when IndexedDB is unavailable.
  }
  return settings;
}

export async function saveSetting<K extends keyof AppSettings>(
  key: K,
  value: AppSettings[K],
): Promise<void> {
  try {
    await idbSet(SETTING_PREFIX + key, value == null ? '' : String(value));
  } catch (e) {
    console.warn(`Failed to save setting "${key}":`, e);
  }
}

/**
 * Records that an AI job is being sent to `provider` right now, so the
 * debug panel can report the last provider actually used (as opposed to
 * the one merely selected in settings). Best-effort: never throws.
 */
export async function recordAiUsage(
  provider: 'free' | 'hackclub',
  kind: 'mark' | 'parse',
): Promise<void> {
  await Promise.all([
    saveSetting('lastAiProvider', provider),
    saveSetting('lastAiUsedAt', Date.now()),
    saveSetting('lastAiJobKind', kind),
  ]);
}

// --- Session keys ---

function getStorageKey(pdfInfo: PDFInfo): string {
  if (pdfInfo.id) {
    return PREFIX + pdfInfo.id;
  }
  if (pdfInfo.data) {
    return PREFIX + 'pdf_' + btoa(pdfInfo.data.slice(0, 64)).replace(/[/+=]/g, '_');
  }
  return PREFIX + 'unknown';
}

// --- Save session ---

export type SaveSessionResult =
  | { ok: true }
  | { ok: false; reason: 'quota' | 'unavailable'; message: string };

const STORAGE_FULL_MESSAGE =
  "Your device storage is full, so this paper won't be saved automatically. Export it or delete saved papers to free up space.";
const STORAGE_UNAVAILABLE_MESSAGE =
  "This paper can't be saved automatically because local storage is unavailable. Export it to keep your work.";

function isQuotaError(error: unknown): boolean {
  if (!error) return false;
  const err = error as { name?: string; code?: number; message?: string };
  return (
    err.name === 'QuotaExceededError' ||
    err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    err.code === 22 ||
    err.code === 1014 ||
    /quota/i.test(err.message ?? '')
  );
}

// Remember what has already been written to IndexedDB so typing or drawing
// doesn't rewrite the whole PDF on every state change.
const writtenPdfData = new Map<string, string>();

async function writeSession(session: SavedSession): Promise<SaveSessionResult> {
  const key = getStorageKey(session.pdfInfo);

  try {
    // Write the PDF data first. If this fails we must not leave metadata that
    // points at a paper which can't be opened again.
    if (session.pdfInfo.data) {
      const dataKey = key + ':pdfData';
      if (writtenPdfData.get(dataKey) !== session.pdfInfo.data) {
        await idbSet(dataKey, session.pdfInfo.data);
        writtenPdfData.set(dataKey, session.pdfInfo.data);
      }
    }
    if (session.markSchemeInfo?.data) {
      const dataKey = key + ':msData';
      if (writtenPdfData.get(dataKey) !== session.markSchemeInfo.data) {
        await idbSet(dataKey, session.markSchemeInfo.data);
        writtenPdfData.set(dataKey, session.markSchemeInfo.data);
      }
    }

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
    await idbSet(key, payload);
    await idbSet(LAST_KEY, key);
    return { ok: true };
  } catch (e) {
    console.warn('Failed to save session:', e);
    const quota = isQuotaError(e);
    return {
      ok: false,
      reason: quota ? 'quota' : 'unavailable',
      message: quota ? STORAGE_FULL_MESSAGE : STORAGE_UNAVAILABLE_MESSAGE,
    };
  }
}

// Saves are serialised so a slow IndexedDB write can't overwrite newer
// metadata with an older snapshot.
let saveQueue: Promise<SaveSessionResult> = Promise.resolve({ ok: true });

export function saveSession(session: SavedSession): Promise<SaveSessionResult> {
  const next = saveQueue.then(() => writeSession(session), () => writeSession(session));
  saveQueue = next.catch(() => ({ ok: true }) as SaveSessionResult);
  return next;
}

// --- Load session metadata from IndexedDB ---

interface SessionMeta {
  key: string;
  pdfInfo: { id: string; filename: string; data?: string };
  totalPages: number;
  currentPage: number;
  annotations: Record<number, PageAnnotations>;
  marks: MarkRecord[];
  markSchemeInfo: { id: string; filename: string; featuredPaperId?: string; data?: string } | null;
  markSchemeTotalPages: number;
  parsedMarkSchemeText: string | null;
  category?: string;
}

async function loadSessionMeta(key: string): Promise<SessionMeta | null> {
  try {
    const raw = await idbGet(key);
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
  const storageKey = key || (await idbGet(LAST_KEY).catch(() => undefined));
  if (!storageKey) return null;

  const meta = await loadSessionMeta(storageKey);
  if (!meta) return null;

  try {
    const [storedPdfData, storedMsData] = await Promise.all([
      idbGet(storageKey + ':pdfData'),
      meta.markSchemeInfo ? idbGet(storageKey + ':msData') : Promise.resolve(undefined),
    ]);
    // Sessions saved by very old builds kept the PDF data inline; migrate those
    // into the dedicated IndexedDB entries.
    const pdfData = storedPdfData ?? meta.pdfInfo.data;
    const msData = storedMsData ?? meta.markSchemeInfo?.data;

    if (!pdfData) return null;
    if (!storedPdfData) {
      await idbSet(storageKey + ':pdfData', pdfData)
        .then(() => writtenPdfData.set(storageKey + ':pdfData', pdfData))
        .catch(() => {});
    } else {
      writtenPdfData.set(storageKey + ':pdfData', storedPdfData);
    }
    if (msData) {
      if (storedMsData) {
        writtenPdfData.set(storageKey + ':msData', storedMsData);
      } else {
        await idbSet(storageKey + ':msData', msData)
          .then(() => writtenPdfData.set(storageKey + ':msData', msData))
          .catch(() => {});
      }
    }

    // Rebuild PDFInfo with blob URLs
    const pdfInfo: PDFInfo = {
      id: meta.pdfInfo.id,
      filename: normalisePdfFilename(meta.pdfInfo.filename),
      url: '',
      data: pdfData,
    };
    {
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

// --- List all saved sessions ---

function isSessionMetaKey(key: string): boolean {
  return (
    key.startsWith(PREFIX) &&
    key !== LAST_KEY &&
    key !== CATEGORIES_KEY &&
    key !== MIGRATION_FLAG &&
    !key.endsWith(':pdfData') &&
    !key.endsWith(':msData')
  );
}

export async function getAllSavedSessions(): Promise<SavedSessionSummary[]> {
  try {
    const keys = (await idbKeys()).filter(isSessionMetaKey);
    const sessions = await Promise.all(
      keys.map(async (key): Promise<SavedSessionSummary | null> => {
        try {
          const raw = await idbGet(key);
          if (!raw) return null;
          const data = JSON.parse(raw);
          if (!data.pdfInfo?.filename) return null;
          return {
            key,
            filename: normalisePdfFilename(data.pdfInfo.filename),
            category: typeof data.category === 'string' ? data.category : '',
          };
        } catch {
          // skip corrupt entries
          return null;
        }
      }),
    );
    return sessions.filter((s): s is SavedSessionSummary => s !== null);
  } catch {
    return [];
  }
}

export async function deleteSession(key: string): Promise<void> {
  writtenPdfData.delete(key + ':pdfData');
  writtenPdfData.delete(key + ':msData');
  await idbDelete(key).catch(() => {});
  await idbDelete(key + ':pdfData').catch(() => {});
  await idbDelete(key + ':msData').catch(() => {});
}

export async function clearLastSessionKey(): Promise<void> {
  await idbDelete(LAST_KEY).catch(() => {});
}

// --- Debug storage stats (Shift+Alt+D panel) ---

export interface DebugPaperStat {
  key: string;
  filename: string;
  category: string;
  /** Decoded size of the question-paper PDF held in IndexedDB. */
  pdfBytes: number;
  /** Decoded size of the mark-scheme PDF, 0 when the paper has none. */
  markSchemeBytes: number;
  /** Size of the metadata entry (annotations, marks, parsed mark scheme…). */
  metaBytes: number;
  totalPages: number;
  marksCount: number;
  hasParsedMarkScheme: boolean;
}

export interface DebugStorageStats {
  /** Per-paper breakdown, largest first. */
  papers: DebugPaperStat[];
  paperCount: number;
  totalPages: number;
  totalMarks: number;
  categoryCount: number;
  categories: string[];
  pdfBytes: number;
  markSchemeBytes: number;
  metaBytes: number;
  /** Settings, category list, last-session pointer and any other keys. */
  otherBytes: number;
  /** pdfBytes + markSchemeBytes + metaBytes + otherBytes (approximate). */
  totalBytes: number;
  /** `:pdfData`/`:msData` entries whose session metadata is gone. */
  orphanedEntries: number;
  orphanedBytes: number;
  hasLastSession: boolean;
}

/** Decoded byte size of a base64 string, without actually decoding it. */
function base64DecodedBytes(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Walks every key in the Examify IndexedDB store and totals up where the
 * bytes go. Sizes are approximate: PDFs report their decoded size (what
 * the file actually weighs), text entries their UTF-8 length. IndexedDB's
 * own on-disk overhead is not included — use `navigator.storage.estimate()`
 * for the origin quota side.
 */
export async function getDebugStorageStats(): Promise<DebugStorageStats> {
  const keys = await idbKeys();
  const values = new Map<string, string>();
  await Promise.all(
    keys.map(async key => {
      const value = await idbGet(key).catch(() => undefined);
      if (typeof value === 'string') values.set(key, value);
    }),
  );

  const papers: DebugPaperStat[] = [];
  let otherBytes = 0;
  let orphanedEntries = 0;
  let orphanedBytes = 0;

  for (const key of keys) {
    const value = values.get(key);
    if (value == null) continue;

    if (key.endsWith(':pdfData') || key.endsWith(':msData')) {
      // Counted under their paper below; anything left over at the end is
      // an orphan (its metadata entry was deleted but the PDF was not).
      continue;
    }

    if (isSessionMetaKey(key)) {
      let filename = '(unreadable)';
      let category = '';
      let totalPages = 0;
      let marksCount = 0;
      let hasParsedMarkScheme = false;
      try {
        const data = JSON.parse(value);
        if (typeof data?.pdfInfo?.filename === 'string') {
          filename = normalisePdfFilename(data.pdfInfo.filename);
        }
        if (typeof data?.category === 'string') category = data.category;
        if (typeof data?.totalPages === 'number') totalPages = data.totalPages;
        if (Array.isArray(data?.marks)) marksCount = data.marks.length;
        hasParsedMarkScheme =
          typeof data?.parsedMarkSchemeText === 'string' && data.parsedMarkSchemeText.length > 0;
      } catch {
        // Keep the defaults; metaBytes below still reflects the raw entry.
      }
      const pdfData = values.get(key + ':pdfData');
      const msData = values.get(key + ':msData');
      papers.push({
        key,
        filename,
        category,
        pdfBytes: pdfData != null ? base64DecodedBytes(pdfData) : 0,
        markSchemeBytes: msData != null ? base64DecodedBytes(msData) : 0,
        metaBytes: utf8Bytes(value),
        totalPages,
        marksCount,
        hasParsedMarkScheme,
      });
      continue;
    }

    otherBytes += utf8Bytes(value);
  }

  const paperKeys = new Set(papers.map(p => p.key));
  for (const key of keys) {
    if (!key.endsWith(':pdfData') && !key.endsWith(':msData')) continue;
    const baseKey = key.replace(/:(pdfData|msData)$/, '');
    if (paperKeys.has(baseKey)) continue;
    const value = values.get(key);
    orphanedEntries += 1;
    orphanedBytes += value != null ? base64DecodedBytes(value) : 0;
  }

  const categories = await getCategories().catch(() => [] as string[]);
  const pdfBytes = papers.reduce((sum, p) => sum + p.pdfBytes, 0);
  const markSchemeBytes = papers.reduce((sum, p) => sum + p.markSchemeBytes, 0);
  const metaBytes = papers.reduce((sum, p) => sum + p.metaBytes, 0);

  papers.sort(
    (a, b) =>
      b.pdfBytes + b.markSchemeBytes + b.metaBytes -
      (a.pdfBytes + a.markSchemeBytes + a.metaBytes),
  );

  return {
    papers,
    paperCount: papers.length,
    totalPages: papers.reduce((sum, p) => sum + p.totalPages, 0),
    totalMarks: papers.reduce((sum, p) => sum + p.marksCount, 0),
    categoryCount: categories.length,
    categories,
    pdfBytes,
    markSchemeBytes,
    metaBytes,
    otherBytes,
    totalBytes: pdfBytes + markSchemeBytes + metaBytes + otherBytes + orphanedBytes,
    orphanedEntries,
    orphanedBytes,
    hasLastSession: values.has(LAST_KEY),
  };
}
