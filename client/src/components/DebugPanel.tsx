import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getDebugStorageStats,
  loadSettings,
  type AppSettings,
  type DebugStorageStats,
} from '../utils/storage';
import { FEATURED_PAPERS } from '../data/featuredPapers';

interface Props {
  onClose: () => void;
}

interface QuotaInfo {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}

const PROVIDER_LABELS: Record<'free' | 'hackclub', string> = {
  free: 'Free (server: Gemini → Kilo fallback)',
  hackclub: 'Hack Club AI',
};

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i];
  }
  return `${value.toFixed(value >= 100 ? 0 : 2)} ${unit}`;
}

function formatPercent(part: number, whole: number | null | undefined): string {
  if (!whole) return '—';
  const pct = (part / whole) * 100;
  return `${pct < 0.1 && pct > 0 ? '<0.1' : pct.toFixed(1)}%`;
}

function formatAgo(epochMs: number | null): string {
  if (epochMs == null) return 'never';
  const seconds = Math.max(0, Math.floor((Date.now() - epochMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function formatClock(epochMs: number): string {
  return new Date(epochMs).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

interface PerformanceMemoryLike {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

function jsHeapLabel(): string | null {
  const mem = (performance as Performance & { memory?: PerformanceMemoryLike }).memory;
  if (!mem) return null;
  return `${formatBytes(mem.usedJSHeapSize)} used / ${formatBytes(mem.totalJSHeapSize)} allocated (limit ${formatBytes(mem.jsHeapSizeLimit)})`;
}

export default function DebugPanel({ onClose }: Props) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [stats, setStats] = useState<DebugStorageStats | null>(null);
  const [quota, setQuota] = useState<QuotaInfo>({ usage: null, quota: null, persisted: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const openedAtRef = useRef(Date.now());
  const copyTimerRef = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [loadedSettings, loadedStats, estimate, persisted] = await Promise.all([
        loadSettings(),
        getDebugStorageStats(),
        navigator.storage?.estimate().catch(() => null) ?? Promise.resolve(null),
        navigator.storage?.persisted().catch(() => null) ?? Promise.resolve(null),
      ]);
      setSettings(loadedSettings);
      setStats(loadedStats);
      setQuota({
        usage: estimate?.usage ?? null,
        quota: estimate?.quota ?? null,
        persisted,
      });
    } catch (e: any) {
      setError(e?.message || 'Failed to load debug info');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Tick every second so "x ago" / uptime stay live while the panel is open.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const usagePct =
    quota.quota && quota.usage != null ? Math.min(100, (quota.usage / quota.quota) * 100) : null;

  const rows = useMemo<{ label: string; value: string }[]>(() => {
    if (!settings || !stats) return [];
    const lastUsed = settings.lastAiUsedAt;
    const provider = settings.lastAiProvider ?? settings.aiProvider;
    const nav = navigator as Navigator & {
      connection?: { effectiveType?: string; downlink?: number; saveData?: boolean };
      userAgentData?: { platform?: string };
    };
    const conn = nav.connection;
    const list: Array<[string, string]> = [
      ['Last used AI provider', settings.lastAiProvider ? PROVIDER_LABELS[settings.lastAiProvider] : '— (no job run yet)'],
      ['Last AI job', settings.lastAiJobKind && lastUsed ? `${settings.lastAiJobKind} · ${formatAgo(lastUsed)} (${formatClock(lastUsed)})` : '—'],
      ['Selected provider (settings)', PROVIDER_LABELS[settings.aiProvider]],
      ['Marking model', settings.markingModel.trim() || 'server default'],
      ['Parsing model', settings.parsingModel.trim() || 'server default'],
      ['Reasoning enabled', settings.enableReasoning ? 'yes' : 'no'],
      ['Hack Club API key', settings.hackClubApiKey ? 'set' : 'not set'],
      ['Theme', settings.darkMode ?? 'system'],
      ['Saved papers', `${stats.paperCount} (${stats.totalPages} pages, ${stats.totalMarks} marks)`],
      ['Categories', stats.categoryCount > 0 ? `${stats.categoryCount}: ${stats.categories.join(', ')}` : '0'],
      ['Last session pointer', stats.hasLastSession ? 'set' : 'not set'],
      ['Featured papers available', `${FEATURED_PAPERS.length}`],
      ['Origin storage used', formatBytes(quota.usage)],
      ['Origin storage quota', formatBytes(quota.quota)],
      ['Origin storage % used', quota.quota && quota.usage != null ? formatPercent(quota.usage, quota.quota) : '—'],
      ['Examify data in IndexedDB', formatBytes(stats.totalBytes)],
      ['  ↳ question-paper PDFs', formatBytes(stats.pdfBytes)],
      ['  ↳ mark-scheme PDFs', formatBytes(stats.markSchemeBytes)],
      ['  ↳ session data (annotations, marks, parsed schemes)', formatBytes(stats.metaBytes)],
      ['  ↳ settings & other', formatBytes(stats.otherBytes)],
    ];
    if (stats.orphanedEntries > 0) {
      list.push([
        '  ↳ orphaned PDF entries (no paper)',
        `${formatBytes(stats.orphanedBytes)} across ${stats.orphanedEntries} entr${stats.orphanedEntries === 1 ? 'y' : 'ies'}`,
      ]);
    }
    list.push(
      ['Storage persisted (protected from eviction)', quota.persisted == null ? 'unknown' : quota.persisted ? 'yes' : 'no'],
      ['Online', navigator.onLine ? 'yes' : 'no'],
      ['App mode', import.meta.env.DEV ? 'dev (Vite)' : 'production build'],
      ['Route / origin', `${window.location.pathname} · ${window.location.origin}`],
      ['Viewport', `${window.innerWidth}×${window.innerHeight} @${window.devicePixelRatio}x DPR`],
      ['Panel open for', formatDuration(now - openedAtRef.current)],
      ['Language', navigator.language],
      ['Platform', nav.userAgentData?.platform || navigator.platform],
    );
    if (conn?.effectiveType) {
      list.push([
        'Connection',
        `${conn.effectiveType}${conn.downlink != null ? ` · ~${conn.downlink} Mb/s downlink` : ''}${conn.saveData ? ' · data saver' : ''}`,
      ]);
    }
    const heap = jsHeapLabel();
    if (heap) list.push(['JS heap', heap]);
    list.push(['User agent', navigator.userAgent]);
    return list.map(([label, value]) => ({ label, value }));
    // `now` re-renders the relative times each second.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, stats, quota, now]);

  const handleCopy = useCallback(async () => {
    if (rows.length === 0) return;
    const paperLines = (stats?.papers ?? [])
      .map(
        p =>
          `  - ${p.filename} [${p.category || 'uncategorised'}] · PDF ${formatBytes(p.pdfBytes)}` +
          ` · mark scheme ${formatBytes(p.markSchemeBytes)} · data ${formatBytes(p.metaBytes)}` +
          ` · ${p.totalPages}p · ${p.marksCount} marks${p.hasParsedMarkScheme ? ' · parsed MS' : ''}`,
      )
      .join('\n');
    const text = [
      'Examify debug info',
      `Captured: ${new Date().toISOString()}`,
      ...rows.map(r => `${r.label}: ${r.value}`),
      ...(paperLines ? ['', 'Saved papers (largest first):', paperLines] : []),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (permissions/insecure context) — panel still shows everything.
    }
  }, [rows, stats]);

  return (
    <div className="debug-backdrop" onClick={onClose} role="presentation">
      <div
        className="debug-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Debug information"
        onClick={e => e.stopPropagation()}
      >
        <div className="debug-header">
          <h2>
            Debug <span className="debug-header-hint">Shift+Alt+D to toggle · Esc to close</span>
          </h2>
          <div className="debug-header-actions">
            <button type="button" className="btn-secondary debug-btn" onClick={() => void refresh()} disabled={loading}>
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
            <button type="button" className="btn-secondary debug-btn" onClick={handleCopy} disabled={rows.length === 0}>
              {copied ? 'Copied!' : 'Copy'}
            </button>
            <button type="button" className="debug-close" onClick={onClose} aria-label="Close debug panel">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>

        <div className="debug-body">
          {error && <p className="error">{error}</p>}
          {loading && !settings && !stats ? (
            <div className="debug-loading">
              <div className="spinner" />
              <span>Loading debug info…</span>
            </div>
          ) : (
            <>
              {quota.quota != null && quota.usage != null && (
                <div className="debug-quota">
                  <div className="debug-quota-bar" aria-hidden="true">
                    <div className="debug-quota-fill" style={{ width: `${usagePct ?? 0}%` }} />
                  </div>
                  <span>
                    {formatBytes(quota.usage)} of {formatBytes(quota.quota)} origin storage used (
                    {formatPercent(quota.usage, quota.quota)})
                  </span>
                </div>
              )}

              <dl className="debug-rows">
                {rows.map(row => (
                  <div className="debug-row" key={row.label}>
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>

              {stats && stats.papers.length > 0 && (
                <div className="debug-papers">
                  <h3>Saved papers ({stats.paperCount}, largest first)</h3>
                  <table className="debug-table">
                    <thead>
                      <tr>
                        <th>Paper</th>
                        <th>PDF</th>
                        <th>Mark scheme</th>
                        <th>Data</th>
                        <th>Total</th>
                        <th>Pages / marks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stats.papers.map(paper => (
                        <tr key={paper.key}>
                          <td title={paper.filename}>
                            {paper.filename}
                            <span className="debug-paper-category">
                              {paper.category || 'Uncategorised'}
                              {paper.hasParsedMarkScheme ? ' · MS parsed' : ''}
                            </span>
                          </td>
                          <td>{formatBytes(paper.pdfBytes)}</td>
                          <td>{paper.markSchemeBytes ? formatBytes(paper.markSchemeBytes) : '—'}</td>
                          <td>{formatBytes(paper.metaBytes)}</td>
                          <td>{formatBytes(paper.pdfBytes + paper.markSchemeBytes + paper.metaBytes)}</td>
                          <td>
                            {paper.totalPages}p / {paper.marksCount}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
