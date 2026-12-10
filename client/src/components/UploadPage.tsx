import { useState, useRef, useEffect } from 'react';
import type { PDFInfo } from '../types';
import {
  getAllSavedSessions,
  deleteSession,
  loadSessionAsync,
  getCategories,
  ensureCategory,
  type SavedSession,
  type SavedSessionSummary,
} from '../utils/storage';
import { arrayBufferToBase64, getPDFPageCountFromBuffer } from '../utils/pdf';
import { track } from '../utils/analytics';
import { FEATURED_PAPERS, SUBJECT_COLORS, type FeaturedPaper } from '../data/featuredPapers';
import AddPaperModal, { type NewPaperPayload } from './AddPaperModal';
import DebugPanel from './DebugPanel';

interface Props {
  onAddPaper: (paper: NewPaperPayload) => void;
  onRestoreSession: (session: SavedSession) => void;
  onImport: (file: File) => void;
}

const UNCATEGORISED = 'Uncategorised';

function bufferToPDFInfo(buffer: ArrayBuffer, filename: string): PDFInfo {
  const blob = new Blob([buffer], { type: 'application/pdf' });
  return {
    id: filename,
    filename,
    url: URL.createObjectURL(blob),
    data: arrayBufferToBase64(buffer),
  };
}

export default function UploadPage({ onAddPaper, onRestoreSession, onImport }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [savedPapers, setSavedPapers] = useState<SavedSessionSummary[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeCategory, setActiveCategory] = useState('all');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [activeSubject, setActiveSubject] = useState<'Biology' | 'Chemistry' | 'Physics' | 'Business'>('Biology');
  const [loadingPaper, setLoadingPaper] = useState<string | null>(null);
  const [showAddPaper, setShowAddPaper] = useState(false);
  const [showDebug, setShowDebug] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);

  // Shift+Alt+D toggles the debug panel on the homescreen. Match on
  // `e.code` as well as `e.key`: with Alt held, macOS Option turns the
  // D key into a special character (e.g. Í), so `e.key` alone misses it.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isD = e.code === 'KeyD' || e.key.toLowerCase() === 'd';
      if (isD && e.shiftKey && e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        setShowDebug(open => !open);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleImportClick = () => importRef.current?.click();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [papers, cats] = await Promise.all([getAllSavedSessions(), getCategories()]);
      if (cancelled) return;
      setSavedPapers(papers);
      setCategories(cats);
    })();
    return () => { cancelled = true; };
  }, []);

  const handleAddCategory = async (name: string) => {
    setCategories(await ensureCategory(name));
  };

  const handleReopen = async (key: string) => {
    setOpening(key);
    setError(null);
    try {
      const session = await loadSessionAsync(key);
      if (session) {
        onRestoreSession(session);
      } else {
        setError('Failed to load saved session');
      }
    } catch {
      setError('Failed to load saved session');
    } finally {
      setOpening(null);
    }
  };

  const handleDelete = async (key: string, filename: string) => {
    if (!confirm(`Delete "${filename}"?`)) return;
    setDeleting(key);
    try {
      await deleteSession(key);
      setSavedPapers(prev => prev.filter(p => p.key !== key));
    } catch {
      setError('Failed to delete');
    } finally {
      setDeleting(null);
    }
  };

  const handleFeaturedPaper = async (paper: FeaturedPaper) => {
    setLoadingPaper(paper.id);
    setError(null);
    track('featured_paper_opened', { paperId: paper.id, subject: paper.subject, year: paper.year, paper: paper.paper, examBoard: paper.examBoard });
    try {
      const [qpRes, msRes] = await Promise.all([
        fetch(`/api/fetch-pdf?url=${encodeURIComponent(paper.questionPaperUrl)}`),
        fetch(`/api/fetch-pdf?url=${encodeURIComponent(paper.markSchemeUrl)}`),
      ]);

      if (!qpRes.ok) {
        const err = await qpRes.json().catch(() => ({ error: 'Failed to fetch question paper' }));
        throw new Error(err.error || `HTTP ${qpRes.status}`);
      }

      const [qpBuffer, msBuffer] = await Promise.all([
        qpRes.arrayBuffer(),
        msRes.ok ? msRes.arrayBuffer() : Promise.resolve(null),
      ]);

      const filename = `${paper.examBoard} ${paper.subject} ${paper.year} ${paper.paper}.pdf`;
      const msFilename = `${paper.examBoard} ${paper.subject} ${paper.year} ${paper.paper} MS.pdf`;

      const [totalPages, markSchemeTotalPages] = await Promise.all([
        getPDFPageCountFromBuffer(qpBuffer),
        msBuffer ? getPDFPageCountFromBuffer(msBuffer) : Promise.resolve(0),
      ]);

      setCategories(await ensureCategory(paper.subject));

      const msInfo = msBuffer
        ? { ...bufferToPDFInfo(msBuffer, msFilename), featuredPaperId: paper.id }
        : null;

      onAddPaper({
        info: bufferToPDFInfo(qpBuffer, filename),
        totalPages,
        markSchemeInfo: msInfo,
        markSchemeTotalPages,
        category: paper.subject,
      });
    } catch (e: any) {
      setError(e.message || 'Failed to load featured paper');
    } finally {
      setLoadingPaper(null);
    }
  };

  const query = search.trim().toLowerCase();
  const availableCategories = (() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const name of [...categories, ...savedPapers.map(paper => paper.category)]) {
      const trimmed = name?.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      list.push(trimmed);
    }
    return list;
  })();
  const visiblePapers = savedPapers.filter(paper => {
    const matchesCategory = activeCategory === 'all' || (paper.category || UNCATEGORISED) === activeCategory;
    const matchesSearch =
      !query ||
      paper.filename.toLowerCase().includes(query) ||
      (paper.category || UNCATEGORISED).toLowerCase().includes(query);
    return matchesCategory && matchesSearch;
  });

  const showGroups = activeCategory === 'all' && !query;
  const categoryOrder = [...availableCategories, UNCATEGORISED];
  const groups = (() => {
    const map = new Map<string, SavedSessionSummary[]>();
    for (const paper of visiblePapers) {
      const group = paper.category || UNCATEGORISED;
      const list = map.get(group) || [];
      list.push(paper);
      map.set(group, list);
    }
    return [...map.entries()].sort((a, b) => {
      const ai = categoryOrder.indexOf(a[0]);
      const bi = categoryOrder.indexOf(b[0]);
      if (ai !== -1 || bi !== -1) {
        return (ai === -1 ? Number.MAX_SAFE_INTEGER : ai) - (bi === -1 ? Number.MAX_SAFE_INTEGER : bi);
      }
      return a[0].localeCompare(b[0]);
    });
  })();

  const hasUncategorised = savedPapers.some(paper => !paper.category);

  const filteredPapers = FEATURED_PAPERS.filter(p => p.subject === activeSubject);

  return (
    <div className="upload-page">
      <div className="featured-papers">
        <h2>Featured Papers</h2>
        <div className="subject-tabs">
          {(['Biology', 'Chemistry', 'Physics', 'Business'] as const).map(subject => (
            <button
              key={subject}
              className={`subject-tab ${activeSubject === subject ? 'active' : ''}`}
              style={activeSubject === subject ? { background: SUBJECT_COLORS[subject].bg, color: SUBJECT_COLORS[subject].text } : undefined}
              onClick={() => setActiveSubject(subject)}
            >
              {subject === 'Biology' && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>}
              {subject === 'Chemistry' && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 3h6v4H9z"/><path d="M10 7v6l-4 8h12l-4-8V7"/><path d="M8 3h8"/></svg>}
              {subject === 'Physics' && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="3"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(0 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(120 12 12)"/></svg>}
              {subject === 'Business' && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>}
              {subject}
            </button>
          ))}
        </div>
        <div className="papers-grid">
          {filteredPapers.map(paper => (
            <button
              key={paper.id}
              className="paper-card"
              onClick={() => handleFeaturedPaper(paper)}
              disabled={loadingPaper !== null}
            >
              <div className="paper-thumb" style={{ background: SUBJECT_COLORS[paper.subject].bg }}>
                {loadingPaper === paper.id ? (
                  <div className="spinner-tiny" />
                ) : (
                  <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke={SUBJECT_COLORS[paper.subject].text} strokeWidth="1.5">
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <polyline points="14 2 14 8 20 8" />
                    <line x1="16" y1="13" x2="8" y2="13" />
                    <line x1="16" y1="17" x2="8" y2="17" />
                    <polyline points="10 9 9 9 8 9" />
                  </svg>
                )}
              </div>
              <div className="paper-info">
                <span className="paper-year">{paper.year}</span>
                <span className="paper-label">{paper.paper}</span>
                <span className="paper-session">{paper.session}</span>
              </div>
            </button>
          ))}
        </div>
        <p className="copyright-notice">Papers are copyright AQA. Sourced from PMT and other public repositories for personal study use only.</p>
      </div>

      <div className="upload-card">
        <div className="upload-brand">
          <img src="/icon.svg" alt="" className="upload-logo" />
          <h1>Examify</h1>
        </div>

        <button className="btn-add-paper" onClick={() => setShowAddPaper(true)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
          Add paper
        </button>

        {error && <p className="error">{error}</p>}

        <div className="saved-papers">
          <div className="saved-papers-header">
            <h2>Saved Papers</h2>
            <div className="saved-papers-actions">
              {savedPapers.length > 0 && (
                <button
                  className={`btn-search-toggle ${searchOpen ? 'active' : ''}`}
                  onClick={() => {
                    setSearchOpen(open => {
                      if (open) setSearch('');
                      return !open;
                    });
                  }}
                  aria-label={searchOpen ? 'Close search' : 'Search saved papers'}
                  aria-expanded={searchOpen}
                  title="Search saved papers"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                </button>
              )}
              <button className="btn-import" onClick={handleImportClick}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
                Import .examify
              </button>
            </div>
          </div>
          <input
            ref={importRef}
            type="file"
            accept=".examify,application/json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onImport(file);
              e.target.value = '';
            }}
          />

          {savedPapers.length > 0 && (
            <>
              {searchOpen && (
                <div className="saved-search">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                  <input
                    type="text"
                    autoFocus
                    placeholder="Search saved papers..."
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      if (e.target.value && activeCategory !== 'all') setActiveCategory('all');
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setSearch('');
                        setSearchOpen(false);
                      }
                    }}
                  />
                  {search && (
                    <button className="saved-search-clear" onClick={() => setSearch('')} aria-label="Clear search">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  )}
                </div>
              )}

              <div className="saved-category-tabs">
                <button
                  className={`saved-category-tab ${activeCategory === 'all' ? 'active' : ''}`}
                  onClick={() => setActiveCategory('all')}
                >
                  All
                </button>
                {availableCategories.map(category => (
                  <button
                    key={category}
                    className={`saved-category-tab ${activeCategory === category ? 'active' : ''}`}
                    onClick={() => setActiveCategory(category)}
                  >
                    {category}
                  </button>
                ))}
                {hasUncategorised && (
                  <button
                    className={`saved-category-tab ${activeCategory === UNCATEGORISED ? 'active' : ''}`}
                    onClick={() => setActiveCategory(UNCATEGORISED)}
                  >
                    {UNCATEGORISED}
                  </button>
                )}
              </div>
            </>
          )}

          <div className="saved-list-scroll">
            {savedPapers.length === 0 ? (
              <p className="saved-empty">No saved papers yet. Add one to get started.</p>
            ) : visiblePapers.length === 0 ? (
              <p className="saved-empty">No papers match your search.</p>
            ) : showGroups ? (
              groups.map(([group, papers]) => (
                <div key={group} className="saved-group">
                  <h3 className="saved-group-title">
                    {group}
                    <span className="saved-group-count">{papers.length}</span>
                  </h3>
                  <ul className="saved-list">
                    {papers.map(paper => (
                      <li key={paper.key} className="saved-item">
                        <button
                          className="saved-name"
                          onClick={() => handleReopen(paper.key)}
                          disabled={opening === paper.key || deleting === paper.key}
                          title="Open this paper"
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                            <polyline points="14 2 14 8 20 8" />
                          </svg>
                          <span className="saved-name-text">{opening === paper.key ? 'Loading...' : paper.filename}</span>
                        </button>
                        <button
                          className="saved-delete"
                          onClick={() => handleDelete(paper.key, paper.filename)}
                          disabled={opening === paper.key || deleting === paper.key}
                          title="Delete this paper"
                        >
                          {deleting === paper.key ? (
                            <div className="spinner-tiny" />
                          ) : (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            ) : (
              <ul className="saved-list">
                {visiblePapers.map(paper => (
                  <li key={paper.key} className="saved-item">
                    <button
                      className="saved-name"
                      onClick={() => handleReopen(paper.key)}
                      disabled={opening === paper.key || deleting === paper.key}
                      title="Open this paper"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                      </svg>
                      <span className="saved-name-text">{opening === paper.key ? 'Loading...' : paper.filename}</span>
                    </button>
                    <span className="saved-item-category">{paper.category || UNCATEGORISED}</span>
                    <button
                      className="saved-delete"
                      onClick={() => handleDelete(paper.key, paper.filename)}
                      disabled={opening === paper.key || deleting === paper.key}
                      title="Delete this paper"
                    >
                      {deleting === paper.key ? (
                        <div className="spinner-tiny" />
                      ) : (
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        </svg>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {showDebug && <DebugPanel onClose={() => setShowDebug(false)} />}

      {showAddPaper && (
        <AddPaperModal
          categories={availableCategories}
          onAddCategory={handleAddCategory}
          onComplete={(paper) => {
            setShowAddPaper(false);
            onAddPaper(paper);
          }}
          onClose={() => setShowAddPaper(false)}
        />
      )}
    </div>
  );
}
