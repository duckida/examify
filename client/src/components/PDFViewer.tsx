import { useState, useEffect, useRef, useCallback } from 'react';
import type { PDFInfo, PageAnnotations, MarkResult, MarkRecord, DrawingPath, TextBoxData } from '../types';
import DrawingCanvas from './DrawingCanvas';
import TextBoxes from './TextBoxes';
import MarkPanel, { type MarkPanelHandle } from './MarkPanel';
import MarkSchemeModal from './MarkSchemeModal';

const pdfjsWorker = (async () => {
  const { GlobalWorkerOptions } = await import('pdfjs-dist');
  GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
})();

interface Props {
  pdfInfo: PDFInfo;
  markSchemeInfo: PDFInfo | null;
  onMarkSchemeUpload: (info: PDFInfo, totalPages: number) => void;
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  annotations: PageAnnotations;
  onAnnotationsChange: (ann: PageAnnotations) => void;
  onMark: (imageBase64: string, questionContext?: string, pageText?: string, textBoxesText?: string) => void;
  onReset: () => void;
  onExport: () => void;
  onRename: (filename: string) => void;
  marking: boolean;
  markError: string | null;
  markResult: MarkResult | null;
  marks: MarkRecord[];
  aiProvider: 'free' | 'hackclub';
  hackClubApiKey: string;
  onAiProviderChange: (provider: 'free' | 'hackclub') => void;
  onHackClubApiKeyChange: (key: string) => void;
  markingModel: string;
  parsingModel: string;
  onMarkingModelChange: (model: string) => void;
  onParsingModelChange: (model: string) => void;
  parsedMarkSchemeText: string | null;
  parsingMarkScheme: boolean;
  parseError: string | null;
  onRetryParse: () => void;
  enableReasoning: boolean;
  onEnableReasoningChange: (enabled: boolean) => void;
  darkMode: 'light' | 'dark';
  onDarkModeChange: (mode: 'light' | 'dark') => void;
  saveWarning: string | null;
}

type ToolMode = 'draw' | 'text' | 'select' | 'erase';

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3.0;

export default function PDFViewer({
  pdfInfo, markSchemeInfo, onMarkSchemeUpload,
  currentPage, totalPages, onPageChange,
  annotations, onAnnotationsChange,
  onMark, onReset, onExport, onRename, marking, markError, markResult, marks,
  aiProvider, hackClubApiKey, onAiProviderChange, onHackClubApiKeyChange,
  markingModel, parsingModel, onMarkingModelChange, onParsingModelChange,
  parsedMarkSchemeText, parsingMarkScheme, parseError, onRetryParse,
  enableReasoning, onEnableReasoningChange,
  darkMode, onDarkModeChange, saveWarning,
}: Props) {
  const [pageImage, setPageImage] = useState<string | null>(null);
  const [pageDimensions, setPageDimensions] = useState({ width: 0, height: 0 });
  const [pageText, setPageText] = useState('');
  const [toolMode, setToolMode] = useState<ToolMode>('draw');
  const [drawColor, setDrawColor] = useState('#000000');
  const [drawWidth, setDrawWidth] = useState(2);
  const [showPenOptions, setShowPenOptions] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [showSettings, setShowSettings] = useState(false);
  const [showMsModal, setShowMsModal] = useState(false);
  const [markPanelTab, setMarkPanelTab] = useState<'mark' | 'scheme'>('mark');
  const [showMarkScheme, setShowMarkScheme] = useState(false);
  const [pdfDocVersion, setPdfDocVersion] = useState(0);
  const pageContainerRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<any>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const penOptionsRef = useRef<HTMLDivElement>(null);
  const markPanelRef = useRef<MarkPanelHandle>(null);

  const handleRenameClick = useCallback(() => {
    const next = window.prompt('Rename session / PDF', pdfInfo.filename);
    if (next === null) return;
    const trimmed = next.trim();
    if (!trimmed || trimmed === pdfInfo.filename) return;
    onRename(trimmed);
  }, [pdfInfo.filename, onRename]);

  const zoomIn = () => setZoom(z => Math.min(z + ZOOM_STEP, ZOOM_MAX));
  const zoomOut = () => setZoom(z => Math.max(z - ZOOM_STEP, ZOOM_MIN));

  const handleUndo = useCallback(() => {
    if (annotations.drawings.length === 0) return;
    onAnnotationsChange({ ...annotations, drawings: annotations.drawings.slice(0, -1) });
  }, [annotations, onAnnotationsChange]);

  // Load PDF document when URL changes
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await pdfjsWorker;
        const pdfjsLib = await import('pdfjs-dist');
        const res = await fetch(pdfInfo.url);
        const buffer = await res.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
        if (cancelled) {
          pdf.destroy();
          return;
        }

        if (pdfDocRef.current) pdfDocRef.current.destroy();
        pdfDocRef.current = pdf;
        setPdfDocVersion(v => v + 1);
      } catch (err) {
        console.error('Failed to load PDF:', err);
      }
    })();
    return () => {
      cancelled = true;
      if (pdfDocRef.current) {
        pdfDocRef.current.destroy();
        pdfDocRef.current = null;
      }
    };
  }, [pdfInfo.url]);

  // Render the current PDF page to a canvas image and extract text
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const pdf = pdfDocRef.current;
      if (!pdf) return;

      try {
        const page = await pdf.getPage(currentPage);

        const container = pageContainerRef.current;
        const maxWidth = container ? container.clientWidth - 48 : 800;
        const scale = maxWidth / page.getViewport({ scale: 1 }).width;
        const viewport = page.getViewport({ scale });

        if (cancelled) return;

        const canvas = document.createElement('canvas');
        canvas.width = viewport.width * 2;
        canvas.height = viewport.height * 2;
        const ctx = canvas.getContext('2d')!;
        ctx.scale(2, 2);
        await page.render({ canvasContext: ctx, viewport }).promise;

        // Extract text content from the page
        let extractedText = '';
        try {
          const textContent = await page.getTextContent();
          extractedText = textContent.items.map((item: any) => item.str).join(' ');
        } catch (textErr) {
          console.error('Failed to extract page text:', textErr);
        }

        if (!cancelled) {
          setPageImage(canvas.toDataURL());
          setPageDimensions({ width: viewport.width, height: viewport.height });
          setPageText(extractedText);
        }
      } catch (err) {
        console.error('Failed to render PDF page:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [currentPage, pdfDocVersion]);

  // Close pen options on outside click
  useEffect(() => {
    if (!showPenOptions) return;
    const handler = (e: MouseEvent) => {
      if (penOptionsRef.current && !penOptionsRef.current.contains(e.target as Node)) {
        setShowPenOptions(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showPenOptions]);

  // Close settings dropdown on outside click
  useEffect(() => {
    if (!showSettings) return;
    const handler = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setShowSettings(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showSettings]);

  // Scroll page container to top when changing pages
  useEffect(() => {
    if (pageContainerRef.current) {
      pageContainerRef.current.scrollTop = 0;
    }
  }, [currentPage]);

  // Global keyboard shortcuts. Form fields are excluded so normal text-editing
  // (including the browser's own undo inside a text box) still works.
  useEffect(() => {
    const isFormField = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowMsModal(false);
        setShowSettings(false);
        setShowPenOptions(false);
        return;
      }
      if (showMsModal || isFormField(e.target)) return;

      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      if (mod && key === 'z' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (mod && !e.shiftKey && !e.altKey) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          setZoom(z => Math.min(z + ZOOM_STEP, ZOOM_MAX));
        } else if (e.key === '-') {
          e.preventDefault();
          setZoom(z => Math.max(z - ZOOM_STEP, ZOOM_MIN));
        } else if (e.key === '0') {
          e.preventDefault();
          setZoom(1);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          markPanelRef.current?.mark();
        }
        return;
      }
      if (e.altKey) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (currentPage > 1) onPageChange(currentPage - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (currentPage < totalPages) onPageChange(currentPage + 1);
      } else if (key === 'm') {
        e.preventDefault();
        setMarkPanelTab('scheme');
        setShowMarkScheme(true);
      } else if (key === 'p' || key === 'd') {
        setToolMode('draw');
        setShowPenOptions(false);
      } else if (key === 'e') {
        setToolMode('erase');
        setShowPenOptions(false);
      } else if (key === 't') {
        setToolMode('text');
        setShowPenOptions(false);
      } else if (key === 'v') {
        setToolMode('select');
        setShowPenOptions(false);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showMsModal, currentPage, totalPages, onPageChange, handleUndo]);

  const handleDrawingChange = useCallback((drawings: DrawingPath[]) => {
    onAnnotationsChange({ ...annotations, drawings });
  }, [annotations, onAnnotationsChange]);

  const handleTextBoxesChange = useCallback((textBoxes: TextBoxData[]) => {
    onAnnotationsChange({ ...annotations, textBoxes });
  }, [annotations, onAnnotationsChange]);

  const handleMsModalUpload = useCallback((info: PDFInfo, totalPages: number) => {
    onMarkSchemeUpload(info, totalPages);
    setShowMsModal(false);
  }, [onMarkSchemeUpload]);

  return (
    <div className="pdf-viewer-layout">
      {saveWarning && (
        <div className="storage-warning" role="alert">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <span>{saveWarning}</span>
        </div>
      )}
      <div className="toolbar">
        <div className="toolbar-left">
          <button className="btn-icon" onClick={onReset} title="Home">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 9.5L12 3l9 6.5V20a2 2 0 0 1-2 2h-4v-7h-6v7H5a2 2 0 0 1-2-2V9.5z" />
            </svg>
          </button>
          <span className="file-name clickable" onClick={handleRenameClick} title="Click to rename">{pdfInfo.filename}</span>
          <button className="btn-icon" onClick={onExport} title="Download .examify file">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
          </button>

          <div className="toolbar-divider" />

          <div className="zoom-controls">
            <button className="btn-zoom" onClick={zoomOut} title="Zoom out (Ctrl/Cmd+-)" disabled={zoom <= ZOOM_MIN}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
            <button className="btn-zoom" onClick={zoomIn} title="Zoom in (Ctrl/Cmd+=)" disabled={zoom >= ZOOM_MAX}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
            </button>
          </div>
        </div>

        <div className="toolbar-center">
          <button
            className={`btn-page ${currentPage <= 1 ? 'disabled' : ''}`}
            onClick={() => onPageChange(currentPage - 1)}
            disabled={currentPage <= 1}
            title="Previous page (←)"
          >
            ←
          </button>
          <span className="page-indicator">
            {currentPage}/{totalPages}
          </span>
          <button
            className={`btn-page ${currentPage >= totalPages ? 'disabled' : ''}`}
            onClick={() => onPageChange(currentPage + 1)}
            disabled={currentPage >= totalPages}
            title="Next page (→)"
          >
            →
          </button>
        </div>

        <div className="toolbar-right">
          <div className="pen-control" ref={penOptionsRef}>
            <div className="tool-group">
              <button
                className={`btn-tool ${toolMode === 'draw' ? 'active' : ''}`}
                onClick={() => {
                  setToolMode('draw');
                  setShowPenOptions(v => (toolMode === 'draw' ? !v : true));
                }}
                title="Pen (P or D)"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M12 19l7-7 3 3-7 7-3-3z" />
                  <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
                  <path d="M2 2l7.586 7.586" />
                  <circle cx="11" cy="11" r="2" />
                </svg>
              </button>
              <button
                className={`btn-tool ${toolMode === 'erase' ? 'active' : ''}`}
                onClick={() => { setToolMode('erase'); setShowPenOptions(false); }}
                title="Erase drawing (E)"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M20 20H7L3 16c-.8-.8-.8-2 0-2.8l9.6-9.6a2 2 0 0 1 2.8 0l5.6 5.6a2 2 0 0 1 0 2.8L13 18" />
                  <path d="M6.5 13.5l4 4" />
                </svg>
              </button>
              <button
                className={`btn-tool ${toolMode === 'text' ? 'active' : ''}`}
                onClick={() => { setToolMode('text'); setShowPenOptions(false); }}
                title="Add text box (T)"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polyline points="4 7 4 4 20 4 20 7" />
                  <line x1="9" y1="20" x2="15" y2="20" />
                  <line x1="12" y1="4" x2="12" y2="20" />
                </svg>
              </button>
              <button
                className={`btn-tool ${toolMode === 'select' ? 'active' : ''}`}
                onClick={() => { setToolMode('select'); setShowPenOptions(false); }}
                title="Select / move (V)"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M3 3l7.07 16.97 2.51-7.39 7.39-2.51L3 3z" />
                  <path d="M13 13l6 6" />
                </svg>
              </button>
            </div>

            {toolMode === 'draw' && showPenOptions && (
              <div className="pen-options-popover">
                <div className="pen-options">
                  <input
                    type="color"
                    value={drawColor}
                    onChange={(e) => setDrawColor(e.target.value)}
                    title="Pen color"
                    className="pen-color-input"
                  />
                  <input
                    type="range"
                    min={1}
                    max={10}
                    value={drawWidth}
                    onChange={(e) => setDrawWidth(Number(e.target.value))}
                    title="Pen thickness"
                    className="pen-thickness-slider"
                  />
                  <span className="pen-thickness-label">{drawWidth}px</span>
                </div>
              </div>
            )}
          </div>

          <button
            className="btn-undo"
            onClick={handleUndo}
            disabled={annotations.drawings.length === 0}
            title="Undo last stroke (Ctrl/Cmd+Z)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="1 4 1 10 7 10" />
              <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
            </svg>
          </button>

          <div className="toolbar-divider" />

          <button
            className={`btn-ms-upload ${markSchemeInfo ? 'active' : ''}`}
            onClick={() => setShowMsModal(true)}
            title={
              markSchemeInfo
                ? parsedMarkSchemeText
                  ? 'Using mark scheme — click to replace'
                  : 'Replace mark scheme'
                : 'Upload mark scheme'
            }
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="12" y1="18" x2="12" y2="12" />
              <line x1="9" y1="15" x2="12" y2="12" />
              <line x1="15" y1="15" x2="12" y2="12" />
            </svg>
            {markSchemeInfo ? (parsedMarkSchemeText ? 'Using' : 'Added') : 'Add Mark Scheme'}
          </button>

          <div className="settings-container" ref={settingsRef}>
            <button
              className={`btn-settings ${showSettings ? 'active' : ''}`}
              onClick={() => setShowSettings(!showSettings)}
              title="AI Provider settings"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
            {showSettings && (
              <div className="settings-dropdown">
                <div className="settings-header">AI Provider</div>
                <label className={`settings-option ${aiProvider === 'free' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="aiProvider"
                    value="free"
                    checked={aiProvider === 'free'}
                    onChange={() => onAiProviderChange('free')}
                  />
                  <span className="settings-option-label">Free endpoint</span>
                  <span className="settings-option-desc">Uses server-configured AI</span>
                </label>
                <label className={`settings-option ${aiProvider === 'hackclub' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="aiProvider"
                    value="hackclub"
                    checked={aiProvider === 'hackclub'}
                    onChange={() => onAiProviderChange('hackclub')}
                  />
                  <span className="settings-option-label">Hack Club AI</span>
                  <span className="settings-option-desc">Bring your own Hack Club AI API key</span>
                </label>
                {aiProvider === 'hackclub' && (
                  <div className="settings-api-key">
                    <input
                      type="password"
                      className="settings-key-input"
                      placeholder="Enter your Hack Club AI API key"
                      value={hackClubApiKey}
                      onChange={(e) => onHackClubApiKeyChange(e.target.value)}
                    />
                  </div>
                )}

                <div className="settings-divider" />

                <div className="settings-header">Appearance</div>
                <label className={`settings-option ${darkMode === 'light' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="darkMode"
                    value="light"
                    checked={darkMode === 'light'}
                    onChange={() => onDarkModeChange('light')}
                  />
                  <span className="settings-option-label">Light mode</span>
                </label>
                <label className={`settings-option ${darkMode === 'dark' ? 'selected' : ''}`}>
                  <input
                    type="radio"
                    name="darkMode"
                    value="dark"
                    checked={darkMode === 'dark'}
                    onChange={() => onDarkModeChange('dark')}
                  />
                  <span className="settings-option-label">Dark mode</span>
                </label>

                <div className="settings-divider" />

                {aiProvider === 'hackclub' && (
                  <>
                    <div className="settings-header">Models</div>
                    <div className="settings-field">
                      <label className="settings-field-label">Marking model</label>
                      <input
                        type="text"
                        className="settings-key-input"
                        placeholder="deepseek/deepseek-v4.1-flash"
                        value={markingModel}
                        onChange={(e) => onMarkingModelChange(e.target.value)}
                      />
                      <span className="settings-field-desc">Model used for marking answers</span>
                    </div>
                    <div className="settings-field">
                      <label className="settings-field-label">Parsing model</label>
                      <input
                        type="text"
                        className="settings-key-input"
                        placeholder="google/gemini-3.5-flash-lite"
                        value={parsingModel}
                        onChange={(e) => onParsingModelChange(e.target.value)}
                      />
                      <span className="settings-field-desc">Model used for extracting mark scheme text</span>
                    </div>
                    <div className="settings-divider" />
                    <div className="settings-field">
                      <label className="settings-field-label">
                        <input
                          type="checkbox"
                          className="settings-toggle"
                          checked={enableReasoning}
                          onChange={(e) => onEnableReasoningChange(e.target.checked)}
                        />
                        <span>Thinking</span>
                      </label>
                      <span className="settings-field-desc">Enable model reasoning for deeper analysis</span>
                    </div>
                  </>
                )}

                <div className="settings-divider" />

                <div className="settings-header">Keyboard shortcuts</div>
                <div className="shortcuts-list">
                  <div><span>Undo last stroke</span><span><kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>Z</kbd></span></div>
                  <div><span>Previous / next page</span><span><kbd>←</kbd> / <kbd>→</kbd></span></div>
                  <div><span>Zoom in / out</span><span><kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>=</kbd> / <kbd>-</kbd></span></div>
                  <div><span>Reset zoom</span><span><kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>0</kbd></span></div>
                  <div><span>Pen / Erase / Text / Select</span><span><kbd>P</kbd> / <kbd>E</kbd> / <kbd>T</kbd> / <kbd>V</kbd></span></div>
                  <div><span>Mark this page</span><span><kbd>Ctrl</kbd>/<kbd>⌘</kbd> + <kbd>Enter</kbd></span></div>
                  <div><span>Show mark scheme</span><span><kbd>M</kbd></span></div>
                  <div><span>Close popups</span><span><kbd>Esc</kbd></span></div>
                </div>
              </div>
            )}
          </div>
        </div>

      </div>

      <div className="pdf-content">
        <div className="page-container" ref={pageContainerRef}>
          {pageImage && (
            <div
              style={{
                width: pageDimensions.width * zoom,
                height: pageDimensions.height * zoom,
                overflow: 'hidden',
                flexShrink: 0,
              }}
            >
              <div
                className="page-wrapper"
                style={{
                  width: pageDimensions.width,
                  height: pageDimensions.height,
                  position: 'relative',
                  transform: `scale(${zoom})`,
                  transformOrigin: 'top left',
                }}
              >
                <img
                  src={pageImage}
                  alt={`Page ${currentPage}`}
                  style={{ width: '100%', height: '100%', display: 'block', pointerEvents: 'none' }}
                />
                <DrawingCanvas
                  width={pageDimensions.width}
                  height={pageDimensions.height}
                  drawings={annotations.drawings}
                  onDrawingsChange={handleDrawingChange}
                  enabled={toolMode === 'draw' || toolMode === 'erase'}
                  color={drawColor}
                  strokeWidth={drawWidth}
                  erasing={toolMode === 'erase'}
                />
                <TextBoxes
                  width={pageDimensions.width}
                  height={pageDimensions.height}
                  textBoxes={annotations.textBoxes}
                  onTextBoxesChange={handleTextBoxesChange}
                  enabled={toolMode === 'text' || toolMode === 'select'}
                  addMode={toolMode === 'text'}
                  drawMode={toolMode === 'draw' || toolMode === 'erase'}
                />
              </div>
            </div>
          )}
        </div>

        <MarkPanel
          ref={markPanelRef}
          activeTab={markPanelTab}
          onTabChange={setMarkPanelTab}
          showMarkScheme={showMarkScheme}
          onShowMarkSchemeChange={setShowMarkScheme}
          onMark={(imageBase64, context) => {
            const textBoxesText = annotations.textBoxes
              .map(b => b.text)
              .filter(t => t.trim())
              .join('\n\n');
            onMark(imageBase64, context, pageText, textBoxesText || undefined);
          }}
          marking={marking}
          markError={markError}
          markResult={markResult}
          marks={marks}
          currentPage={currentPage}
          hasAnnotations={annotations.drawings.length > 0 || annotations.textBoxes.length > 0}
          markSchemeInfo={markSchemeInfo}
          parsedMarkSchemeText={parsedMarkSchemeText}
          parsingMarkScheme={parsingMarkScheme}
          parseError={parseError}
          onRetryParse={onRetryParse}
          onAddMarkScheme={() => setShowMsModal(true)}
          pdfData={pdfInfo.data}
          pageDimensions={pageDimensions}
          drawings={annotations.drawings}
          textBoxes={annotations.textBoxes}
        />
      </div>

      {showMsModal && (
        <MarkSchemeModal
          onUpload={handleMsModalUpload}
          onClose={() => setShowMsModal(false)}
        />
      )}
    </div>
  );
}
