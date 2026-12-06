import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PDFInfo } from '../types';
import { arrayBufferToBase64, getPDFPageCountFromBuffer } from '../utils/pdf';

export interface NewPaperPayload {
  info: PDFInfo;
  totalPages: number;
  markSchemeInfo: PDFInfo | null;
  markSchemeTotalPages: number;
  category: string;
}

interface Props {
  categories: string[];
  onAddCategory: (name: string) => void;
  onComplete: (paper: NewPaperPayload) => void;
  onClose: () => void;
}

interface LoadedFile {
  buffer: ArrayBuffer;
  filename: string;
}

function filenameFromUrl(url: string, fallback: string): string {
  try {
    const path = new URL(url).pathname;
    const name = decodeURIComponent(path.split('/').pop() || '');
    return (name || fallback).replace(/%20/gi, ' ');
  } catch {
    return (url.split('/').pop()?.split('?')[0] || fallback).replace(/%20/gi, ' ');
  }
}

function displayName(filename: string): string {
  return filename.replace(/%20/gi, ' ').replace(/\.pdf$/i, '') || filename;
}

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

async function fetchPdfBuffer(url: string): Promise<ArrayBuffer> {
  const res = await fetch(`/api/fetch-pdf?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch PDF' }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.arrayBuffer();
}

function toPDFInfo(file: LoadedFile, filename = file.filename): PDFInfo {
  const blob = new Blob([file.buffer], { type: 'application/pdf' });
  return {
    id: filename,
    filename,
    url: URL.createObjectURL(blob),
    data: arrayBufferToBase64(file.buffer),
  };
}

interface SourcePanelProps {
  selectedName: string | null;
  url: string;
  onUrlChange: (value: string) => void;
  onFile: (file: File) => void;
  placeholder: string;
  onEnter?: () => void;
}

function SourcePanel({ selectedName, url, onUrlChange, onFile, placeholder, onEnter }: SourcePanelProps) {
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="add-paper-source">
      <div
        className={`add-paper-file ${dragOver ? 'drag-over' : ''} ${selectedName ? 'has-file' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const file = e.dataTransfer.files[0];
          if (file) onFile(file);
        }}
      >
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          {selectedName ? (
            <path d="M8 15l2.5 2.5L16 12" />
          ) : (
            <>
              <line x1="12" y1="18" x2="12" y2="12" />
              <line x1="9" y1="15" x2="12" y2="12" />
              <line x1="15" y1="15" x2="12" y2="12" />
            </>
          )}
        </svg>
        <span className="add-paper-file-label">
          {selectedName ? selectedName : 'Select file'}
        </span>
        <span className="add-paper-file-hint">
          {selectedName ? 'Click to choose a different file' : 'Drop a PDF here or click to browse'}
        </span>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />

      <div className="add-paper-url-panel">
        <div className="add-paper-or">or use a URL</div>

        <div className="url-input-row add-paper-url">
          <div className="url-input-wrapper">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
              <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
            </svg>
            <input
              type="text"
              value={url}
              placeholder={placeholder}
              onChange={(e) => onUrlChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onEnter?.();
                }
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export default function AddPaperModal({ categories, onAddCategory, onComplete, onClose }: Props) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [paperFile, setPaperFile] = useState<LoadedFile | null>(null);
  const [paperName, setPaperName] = useState('');
  const nameTouched = useRef(false);
  const [paperUrl, setPaperUrl] = useState('');
  const [markSchemeFile, setMarkSchemeFile] = useState<LoadedFile | null>(null);
  const [markSchemeUrl, setMarkSchemeUrl] = useState('');
  const [category, setCategory] = useState('');
  const [newCategory, setNewCategory] = useState('');
  const [addingCategory, setAddingCategory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const addCategoryRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (addingCategory) addCategoryRef.current?.focus();
  }, [addingCategory]);

  useEffect(() => {
    if (step === 3 && categories.length === 0) setAddingCategory(true);
  }, [step, categories.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const readFile = async (file: File, target: 'paper' | 'markScheme') => {
    if (!isPdfFile(file)) {
      setError('Please choose a PDF file');
      return;
    }
    setError(null);
    setBusy('Reading PDF...');
    try {
      const buffer = await file.arrayBuffer();
      const loaded = { buffer, filename: file.name.replace(/%20/gi, ' ') };
      if (target === 'paper') {
        setPaperFile(loaded);
        if (!nameTouched.current) setPaperName(displayName(loaded.filename));
      } else {
        setMarkSchemeFile(loaded);
      }
    } catch (e: any) {
      setError(e.message || 'Failed to read PDF');
    } finally {
      setBusy(null);
    }
  };

  const nextFromPaper = async () => {
    setError(null);
    if (paperFile) {
      setStep(2);
      return;
    }
    const url = paperUrl.trim();
    if (!url) {
      setError('Select a file or paste a PDF URL to continue');
      return;
    }
    setBusy('Downloading paper...');
    try {
      const buffer = await fetchPdfBuffer(url);
      const filename = filenameFromUrl(url, 'question-paper.pdf');
      setPaperFile({ buffer, filename });
      if (!nameTouched.current) setPaperName(displayName(filename));
      setStep(2);
    } catch (e: any) {
      setError(e.message || 'Failed to load PDF from URL');
    } finally {
      setBusy(null);
    }
  };

  const nextFromMarkScheme = async (skip = false) => {
    setError(null);
    if (skip) {
      setMarkSchemeFile(null);
      setMarkSchemeUrl('');
      setStep(3);
      return;
    }
    if (markSchemeFile || !markSchemeUrl.trim()) {
      setStep(3);
      return;
    }
    const url = markSchemeUrl.trim();
    setBusy('Downloading mark scheme...');
    try {
      const buffer = await fetchPdfBuffer(url);
      setMarkSchemeFile({ buffer, filename: filenameFromUrl(url, 'mark-scheme.pdf') });
      setStep(3);
    } catch (e: any) {
      setError(e.message || 'Failed to load mark scheme from URL');
    } finally {
      setBusy(null);
    }
  };

  const addNewCategory = (e?: FormEvent) => {
    e?.preventDefault();
    const name = newCategory.trim();
    if (!name) {
      setAddingCategory(false);
      return;
    }
    if (categories.some(c => c.toLowerCase() === name.toLowerCase())) {
      setCategory(categories.find(c => c.toLowerCase() === name.toLowerCase()) || name);
      setNewCategory('');
      setAddingCategory(false);
      return;
    }
    onAddCategory(name);
    setCategory(name);
    setNewCategory('');
    setAddingCategory(false);
    setError(null);
  };

  const startPaper = async () => {
    setError(null);
    if (!paperFile) {
      setStep(1);
      setError('Select a paper first');
      return;
    }
    if (!category) {
      setError('Select a category to start the paper');
      return;
    }

    setBusy('Preparing your paper...');
    try {
      const [totalPages, markSchemeTotalPages] = await Promise.all([
        getPDFPageCountFromBuffer(paperFile.buffer),
        markSchemeFile ? getPDFPageCountFromBuffer(markSchemeFile.buffer) : Promise.resolve(0),
      ]);
      const filename = paperName.trim() || displayName(paperFile.filename);
      const info = toPDFInfo(paperFile, filename);
      const markSchemeInfo = markSchemeFile ? toPDFInfo(markSchemeFile) : null;
      onComplete({
        info,
        totalPages,
        markSchemeInfo,
        markSchemeTotalPages,
        category,
      });
    } catch (e: any) {
      setError(e.message || 'Failed to prepare paper');
      setBusy(null);
    }
  };

  const tone = step === 1 ? 'Add paper' : step === 2 ? 'Add mark scheme (optional)' : 'Select category';

  return (
    <div className="modal-backdrop" onClick={() => { if (!busy) onClose(); }}>
      <div className="modal-card add-paper-modal" onClick={(e) => e.stopPropagation()}>
        <button className="modal-close" onClick={onClose} disabled={!!busy} aria-label="Close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>

        <div className="add-paper-steps" aria-hidden="true">
          {[1, 2, 3].map(n => (
            <span key={n} className={`add-paper-dot ${step === n ? 'active' : ''} ${step > n ? 'done' : ''}`} />
          ))}
        </div>

        <h2>{tone}</h2>

        {step === 1 && (
          <>
            <label className="add-paper-name">
              <span>Paper name (optional)</span>
              <input
                type="text"
                value={paperName}
                placeholder="Leave blank to use the file name"
                maxLength={120}
                onChange={(e) => {
                  setPaperName(e.target.value);
                  nameTouched.current = e.target.value.trim().length > 0;
                }}
              />
            </label>
            <SourcePanel
              selectedName={paperFile?.filename ?? null}
              url={paperUrl}
              onUrlChange={setPaperUrl}
              onFile={(file) => readFile(file, 'paper')}
              placeholder="https://.../question-paper.pdf"
              onEnter={nextFromPaper}
            />
          </>
        )}

        {step === 2 && (
          <>
            <SourcePanel
              selectedName={markSchemeFile?.filename ?? null}
              url={markSchemeUrl}
              onUrlChange={setMarkSchemeUrl}
              onFile={(file) => readFile(file, 'markScheme')}
              placeholder="https://.../mark-scheme.pdf"
              onEnter={() => nextFromMarkScheme()}
            />
            <button
              type="button"
              className="add-paper-skip"
              onClick={() => nextFromMarkScheme(true)}
              disabled={!!busy}
            >
              Skip — this paper has no mark scheme
            </button>
          </>
        )}

        {step === 3 && (
          <div className="add-paper-categories">
            <div className="category-chips">
              {categories.map(c => (
                <button
                  key={c}
                  type="button"
                  className={`category-chip ${category === c ? 'active' : ''}`}
                  onClick={() => { setCategory(c); setError(null); }}
                >
                  {c}
                </button>
              ))}
              {!addingCategory && (
                <button
                  type="button"
                  className="category-chip category-chip-add"
                  onClick={() => setAddingCategory(true)}
                >
                  + add new...
                </button>
              )}
            </div>
            {addingCategory && (
              <form className="add-category-form" onSubmit={addNewCategory}>
                <input
                  ref={addCategoryRef}
                  type="text"
                  value={newCategory}
                  placeholder="New category name"
                  maxLength={32}
                  onChange={(e) => setNewCategory(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setAddingCategory(false);
                      setNewCategory('');
                    }
                  }}
                />
                <button type="submit" className="btn-add-category" disabled={!newCategory.trim()}>
                  Add
                </button>
                <button
                  type="button"
                  className="btn-cancel-category"
                  onClick={() => { setAddingCategory(false); setNewCategory(''); }}
                >
                  Cancel
                </button>
              </form>
            )}
          </div>
        )}

        {busy && (
          <div className="add-paper-busy">
            <div className="spinner" />
            <span>{busy}</span>
          </div>
        )}

        {error && <p className="error">{error}</p>}

        <div className="add-paper-actions">
          {step > 1 && (
            <button
              type="button"
              className="btn-secondary add-paper-back"
              onClick={() => { setError(null); setStep(step === 3 ? 2 : 1); }}
              disabled={!!busy}
            >
              Back
            </button>
          )}
          {step === 1 && (
            <button type="button" className="btn-primary add-paper-next" onClick={nextFromPaper} disabled={!!busy}>
              Next
            </button>
          )}
          {step === 2 && (
            <button type="button" className="btn-primary add-paper-next" onClick={() => nextFromMarkScheme()} disabled={!!busy}>
              Next
            </button>
          )}
          {step === 3 && (
            <button
              type="button"
              className="btn-primary add-paper-next"
              onClick={startPaper}
              disabled={!!busy || !category}
            >
              Start paper
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
