import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { FilePreviewResult, PreviewRequest } from '../types';
import { api } from '../lib/api';
import { baseName, shortenHome } from '../lib/terminalFiles';
import { renderMarkdownDocument, tokenizeCodeLine } from '../lib/highlight';
import { Icon } from './Icon';
import { ImagePreview } from './ImagePreview';

function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw !== null ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* ignore storage errors */
  }
}

export function FilePreviewModal({
  request,
  data,
  homeDir,
  onClose,
  onOpenExternal,
  onOpenRelated,
  onSaved,
}: {
  request: PreviewRequest;
  data?: FilePreviewResult;
  homeDir: string;
  onClose: () => void;
  onOpenExternal: (target: string, cwd?: string) => void;
  onOpenRelated: (path: string, cwd?: string) => void;
  onSaved: (path: string, nextContent: string) => void;
}) {
  const modalRef = useRef<HTMLElement>(null);
  const selectedLineRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const [imageError, setImageError] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>('rendered');
  const [maximized, setMaximized] = useState<boolean>(() =>
    readPref('ronin.preview.maximized', false),
  );
  const [wide, setWide] = useState<boolean>(() => readPref('ronin.preview.wide', false));
  const [fontSize, setFontSize] = useState<number | null>(() =>
    readPref<number | null>('ronin.preview.fontSize', null),
  );
  const [customSize, setCustomSize] = useState<{ width: number; height: number } | null>(() =>
    readPref<{ width: number; height: number } | null>('ronin.preview.size', null),
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const isRich = data?.kind === 'html' || data?.kind === 'markdown';
  const canEdit = Boolean(data?.editable && data.content !== undefined);
  const isDirty = editing && draft !== (data?.content ?? '');
  const defaultFontSize = data?.kind === 'markdown' && viewMode === 'rendered' ? 14 : 13;
  const activeFontSize = fontSize ?? defaultFontSize;

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const toggleMaximized = () => {
    setMaximized((prev) => {
      const next = !prev;
      writePref('ronin.preview.maximized', next);
      return next;
    });
  };

  const toggleWide = () => {
    setWide((prev) => {
      const next = !prev;
      writePref('ronin.preview.wide', next);
      return next;
    });
  };

  const stepFontSize = (delta: number) => {
    setFontSize((prev) => {
      const base = prev ?? defaultFontSize;
      const next = Math.max(11, Math.min(22, base + delta));
      const stored = next === defaultFontSize ? null : next;
      writePref('ronin.preview.fontSize', stored);
      return stored;
    });
  };

  const resetFontSize = () => {
    setFontSize(null);
    writePref('ronin.preview.fontSize', null);
  };

  const startResize = (e: React.PointerEvent) => {
    if (maximized || e.button !== 0 || !modalRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    resizeCleanupRef.current?.();
    const rect = modalRef.current.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = rect.width;
    const startH = rect.height;
    let latest = { width: Math.round(startW), height: Math.round(startH) };

    const onMove = (ev: PointerEvent) => {
      // Centered flex modal expands symmetrically, so double cursor delta tracks the corner smoothly.
      const maxW = Math.max(600, window.innerWidth - 24);
      const maxH = Math.max(420, window.innerHeight - 24);
      latest = {
        width: Math.round(Math.max(560, Math.min(maxW, startW + (ev.clientX - startX) * 2))),
        height: Math.round(Math.max(400, Math.min(maxH, startH + (ev.clientY - startY) * 2))),
      };
      setCustomSize(latest);
    };

    const cleanup = () => {
      writePref('ronin.preview.size', latest);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      resizeCleanupRef.current = null;
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
    resizeCleanupRef.current = cleanup;
  };

  useEffect(() => {
    setImageError(false);
    setFindQuery('');
    setActiveMatchIdx(0);
    setEditing(false);
    setSaveError(null);
    if (data?.kind === 'html' || data?.kind === 'markdown') {
      setViewMode(data.line ? 'source' : 'rendered');
    } else {
      setViewMode('source');
    }
  }, [request.requestId, data?.kind, data?.line]);

  const handleSave = async () => {
    if (!data?.path || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api.writeFile(data.path, draft);
      onSaved(data.path, draft);
      setEditing(false);
    } catch (err) {
      setSaveError(String(err));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!editing && viewMode === 'source' && selectedLineRef.current) {
      selectedLineRef.current.scrollIntoView({ block: 'center' });
    }
  }, [data, viewMode, editing]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (findOpen) {
          setFindOpen(false);
          setFindQuery('');
        } else if (editing) {
          setEditing(false);
          setSaveError(null);
        } else {
          onClose();
        }
        return;
      }
      if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        e.stopPropagation();
        toggleMaximized();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && data?.content !== undefined) {
        if (e.key === '=' || e.key === '+') {
          e.preventDefault();
          e.stopPropagation();
          stepFontSize(1);
          return;
        }
        if (e.key === '-' && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          stepFontSize(-1);
          return;
        }
        if (e.key === '0' && !e.shiftKey) {
          e.preventDefault();
          e.stopPropagation();
          resetFontSize();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && editing) {
        e.preventDefault();
        e.stopPropagation();
        void handleSave();
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'f' &&
        data?.content !== undefined &&
        !editing
      ) {
        e.preventDefault();
        e.stopPropagation();
        setViewMode('source');
        setFindOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.select());
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [findOpen, editing, draft, saving, onClose, data?.content, data?.path, defaultFontSize]);

  const lines = useMemo(
    () => (data?.content !== undefined ? data.content.split(/\r?\n/) : []),
    [data?.content],
  );

  const tokenizedLines = useMemo(
    () => lines.map((lineText) => tokenizeCodeLine(lineText, data?.ext)),
    [lines, data?.ext],
  );

  const matchLineIndices = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const indices: number[] = [];
    lines.forEach((line, idx) => {
      if (line.toLowerCase().includes(q)) indices.push(idx);
    });
    return indices;
  }, [lines, findQuery]);

  const matchLineSet = useMemo(() => new Set(matchLineIndices), [matchLineIndices]);

  const highlightedMatchLine =
    matchLineIndices.length > 0
      ? matchLineIndices[activeMatchIdx % matchLineIndices.length]
      : undefined;

  useEffect(() => {
    if (highlightedMatchLine === undefined) return;
    const el = document.querySelector(`[data-preview-line-idx="${highlightedMatchLine}"]`);
    el?.scrollIntoView({ block: 'center' });
  }, [highlightedMatchLine, activeMatchIdx]);

  const displayPath = data?.path ?? request.path;
  const title = baseName(displayPath);
  const parentDir = displayPath.includes('/')
    ? displayPath.slice(0, displayPath.lastIndexOf('/'))
    : undefined;

  const copyPath = async () => {
    const full = data?.line ? `${displayPath}:${data.line}` : displayPath;
    await api.clipboardWrite(full).catch(() => {});
    setCopiedPath(true);
    setTimeout(() => setCopiedPath(false), 1400);
  };

  const handleMarkdownLink = (href: string) => {
    if (/^https?:\/\//i.test(href)) {
      onOpenExternal(href);
    } else {
      onOpenRelated(href, parentDir);
    }
  };

  const renderedMarkdown = useMemo(() => {
    if (data?.kind !== 'markdown' || data.content === undefined) return null;
    return renderMarkdownDocument(data.content, handleMarkdownLink);
  }, [data?.kind, data?.content, parentDir]);

  const modalStyle =
    !maximized && customSize
      ? {
          width: Math.min(customSize.width, window.innerWidth - 24),
          height: Math.min(customSize.height, window.innerHeight - 24),
        }
      : undefined;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={modalRef}
        className={`preview-modal${maximized ? ' maximized' : ''}`}
        style={modalStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-preview-title"
        onKeyDown={(e) => e.stopPropagation()}
      >
        <header
          className="preview-header"
          onDoubleClick={(e) => {
            if ((e.target as Element).closest('button')) return;
            toggleMaximized();
          }}
        >
          <div className="preview-heading">
            <div className="preview-title-row">
              <Icon name="file" size={14} />
              <strong id="file-preview-title">{title}</strong>
              {data?.ext && <span className="pill subtle">{data.ext.toUpperCase()}</span>}
              {data?.line && (
                <span className="pill accent-soft">
                  L{data.line}
                  {data.column ? `:${data.column}` : ''}
                </span>
              )}
            </div>
            <span className="preview-path" title={displayPath}>
              {shortenHome(displayPath, homeDir)}
            </span>
          </div>

          <div className="preview-actions">
            {editing ? (
              <>
                <button
                  className="btn-accent"
                  disabled={saving || !isDirty}
                  onClick={() => void handleSave()}
                  title="Save file (Ctrl+S)"
                >
                  <Icon name="save" size={13} />
                  {saving ? 'Saving…' : 'Save'}
                </button>
                <button
                  onClick={() => {
                    setEditing(false);
                    setSaveError(null);
                  }}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                {isRich && (
                  <div className="segmented" role="group" aria-label="View mode">
                    <button
                      className={viewMode === 'rendered' ? 'active' : ''}
                      onClick={() => setViewMode('rendered')}
                      title="Rendered preview"
                    >
                      <Icon name="eye" size={13} />
                      Preview
                    </button>
                    <button
                      className={viewMode === 'source' ? 'active' : ''}
                      onClick={() => setViewMode('source')}
                      title="View source with line numbers"
                    >
                      <Icon name="code" size={13} />
                      Source
                    </button>
                  </div>
                )}
                {data?.kind === 'markdown' && viewMode === 'rendered' && (
                  <button
                    className={wide ? 'active-chip-btn' : ''}
                    aria-pressed={wide}
                    onClick={toggleWide}
                    title={wide ? 'Switch to comfortable reading width' : 'Expand Markdown to full width'}
                  >
                    {wide ? 'Prose width' : 'Full width'}
                  </button>
                )}
                {data?.content !== undefined && data.kind !== 'html' && (
                  <div className="preview-font-ctrl" role="group" aria-label="Text size">
                    <button
                      className="icon-btn sm"
                      title="Smaller text (Ctrl+-)"
                      aria-label="Decrease preview text size"
                      disabled={activeFontSize <= 11}
                      onClick={() => stepFontSize(-1)}
                    >
                      A−
                    </button>
                    <button
                      className="preview-font-val"
                      title="Reset text size (Ctrl+0)"
                      onClick={resetFontSize}
                    >
                      {activeFontSize}px
                    </button>
                    <button
                      className="icon-btn sm"
                      title="Larger text (Ctrl+=)"
                      aria-label="Increase preview text size"
                      disabled={activeFontSize >= 22}
                      onClick={() => stepFontSize(1)}
                    >
                      A+
                    </button>
                  </div>
                )}
                {canEdit && (
                  <button
                    onClick={() => {
                      setDraft(data?.content ?? '');
                      setFindOpen(false);
                      setEditing(true);
                      requestAnimationFrame(() => editorRef.current?.focus());
                    }}
                    title="Quick-edit this file (Ctrl+S to save)"
                  >
                    <Icon name="edit" size={13} />
                    Edit
                  </button>
                )}
                {data?.content !== undefined && (
                  <button
                    className={`icon-btn${findOpen ? ' active' : ''}`}
                    title="Find in file (Ctrl+F)"
                    aria-label="Find in file"
                    onClick={() => {
                      setViewMode('source');
                      setFindOpen((v) => !v);
                      requestAnimationFrame(() => searchInputRef.current?.focus());
                    }}
                  >
                    <Icon name="search" size={14} />
                  </button>
                )}
                <button onClick={copyPath} title="Copy file path">
                  <Icon name="copy" size={13} />
                  {copiedPath ? 'Copied' : 'Copy path'}
                </button>
                <button
                  onClick={() => onOpenExternal(displayPath, request.cwd)}
                  title={
                    data?.kind === 'html'
                      ? 'Open in default browser'
                      : 'Open with default external application'
                  }
                >
                  <Icon name="external" size={13} />
                  {data?.kind === 'html' ? 'Open in Browser' : 'Open externally'}
                </button>
              </>
            )}
            <button
              className="icon-btn"
              aria-label={maximized ? 'Restore preview size' : 'Maximize preview'}
              title={maximized ? 'Restore size (Ctrl+Alt+M)' : 'Full window (Ctrl+Alt+M)'}
              onClick={toggleMaximized}
            >
              <Icon name={maximized ? 'restore' : 'maximize'} size={14} />
            </button>
            <button
              autoFocus
              className="icon-btn"
              aria-label="Close preview"
              title="Close (Escape)"
              onClick={onClose}
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        </header>

        {saveError && (
          <div className="preview-banner error" role="alert">
            {saveError}
          </div>
        )}

        {findOpen && data?.content !== undefined && (
          <div className="preview-findbar">
            <Icon name="search" size={13} />
            <input
              ref={searchInputRef}
              value={findQuery}
              placeholder="Find in file…"
              onChange={(e) => {
                setFindQuery(e.target.value);
                setActiveMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && matchLineIndices.length) {
                  e.preventDefault();
                  setActiveMatchIdx((idx) =>
                    e.shiftKey
                      ? (idx - 1 + matchLineIndices.length) % matchLineIndices.length
                      : (idx + 1) % matchLineIndices.length,
                  );
                }
              }}
            />
            <span className="preview-find-count">
              {findQuery.trim()
                ? matchLineIndices.length
                  ? `${(activeMatchIdx % matchLineIndices.length) + 1}/${matchLineIndices.length}`
                  : '0 matches'
                : ''}
            </span>
            <button
              disabled={!matchLineIndices.length}
              onClick={() =>
                setActiveMatchIdx(
                  (idx) => (idx - 1 + matchLineIndices.length) % matchLineIndices.length,
                )
              }
            >
              Prev
            </button>
            <button
              disabled={!matchLineIndices.length}
              onClick={() => setActiveMatchIdx((idx) => (idx + 1) % matchLineIndices.length)}
            >
              Next
            </button>
            <button
              className="icon-btn"
              onClick={() => {
                setFindOpen(false);
                setFindQuery('');
              }}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}

        {!data && (
          <div className="preview-message" role="status">
            Loading file…
          </div>
        )}
        {data?.error && (
          <div className="preview-message error" role="alert">
            {data.error}
          </div>
        )}
        {data?.note && <div className="preview-banner">{data.note}</div>}

        {data?.kind === 'image' &&
          data.image &&
          (imageError ? (
            <div className="preview-message error" role="alert">
              This image could not be displayed. Use Open externally to inspect it.
            </div>
          ) : (
            <ImagePreview
              image={data.image}
              path={displayPath}
              onError={() => setImageError(true)}
            />
          ))}

        {editing && (
          <div className="preview-editor-wrap">
            <div className="preview-subbar">
              <span className="preview-help">
                {isDirty ? 'Unsaved changes · ' : ''}Ctrl+S to save · Escape to cancel
              </span>
            </div>
            <textarea
              ref={editorRef}
              className="preview-editor"
              spellCheck={false}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Tab') {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const next = draft.slice(0, start) + '  ' + draft.slice(end);
                  setDraft(next);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2;
                  });
                }
              }}
            />
          </div>
        )}

        {!editing && data?.kind === 'html' && data.content !== undefined && viewMode === 'rendered' && (
          <div className="preview-html-wrap">
            <div className="preview-subbar">
              <span className="preview-help">
                Sandboxed HTML preview (scripts disabled) — click Open in Browser for full
                interactive pages.
              </span>
            </div>
            <iframe
              className="preview-html-frame"
              title={title}
              sandbox=""
              srcDoc={data.content}
            />
          </div>
        )}

        {!editing && data?.kind === 'markdown' && data.content !== undefined && viewMode === 'rendered' && (
          <div
            className={`preview-markdown${wide ? ' wide' : ''}`}
            style={{ fontSize: `${activeFontSize}px` }}
            tabIndex={0}
          >
            {renderedMarkdown}
          </div>
        )}

        {!editing && data?.content !== undefined && (!isRich || viewMode === 'source') && (
          <div
            className="preview-code"
            style={{ fontSize: `${activeFontSize}px` }}
            tabIndex={0}
            aria-label="File contents"
          >
            {lines.map((lineText, idx) => {
              const lineNum = (data.startLine ?? 1) + idx;
              const isTarget = lineNum === data.line;
              const isMatch = matchLineSet.has(idx);
              const isActiveMatch = idx === highlightedMatchLine;
              const tokens = tokenizedLines[idx];
              return (
                <div
                  key={lineNum}
                  data-preview-line-idx={idx}
                  ref={isTarget ? selectedLineRef : undefined}
                  className={`code-line${isTarget ? ' selected' : ''}${
                    isActiveMatch ? ' find-active' : isMatch ? ' find-hit' : ''
                  }`}
                >
                  <span className="code-gutter" aria-hidden="true">
                    {lineNum}
                  </span>
                  <span className="code-text">
                    {tokens.length
                      ? tokens.map((tok, tIdx) =>
                          tok.type === 'plain' ? (
                            <React.Fragment key={tIdx}>{tok.text}</React.Fragment>
                          ) : (
                            <span key={tIdx} className={`tok-${tok.type}`}>
                              {tok.text}
                            </span>
                          ),
                        )
                      : '\u00a0'}
                    {lineText === '' ? '\u00a0' : null}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {!maximized && (
          <div
            className="preview-resize"
            title="Drag to resize preview"
            onPointerDown={startResize}
          />
        )}
      </section>
    </div>
  );
}
