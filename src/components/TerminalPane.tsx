import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import type { Lane, RemoteTerminal, TerminalSelectionStyle, ThemePalette } from '../types';
import { api } from '../lib/api';
import { terminalLinkMode, terminalLinks } from '../lib/terminalLinks';
import {
  hasTerminalFileData,
  quoteTerminalPaths,
  terminalDropPaths,
} from '../lib/terminalFiles';
import {
  decodeOsc52Clipboard,
  ESCAPE_SEQUENCE,
  SHIFT_ENTER_SEQUENCE,
  terminalShortcut,
} from '../lib/terminalShortcuts';
import { buildXtermTheme } from '../lib/theme';
import { Icon } from './Icon';

export type OutputHandler = (event: {
  id: number;
  generation: string;
  seq: number;
  data: string;
}) => void;

export type DropPathsHandler = (paths: string[]) => void;

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

interface RenderItem {
  type: 'replay' | 'output';
  data: string;
  cols?: number;
  rows?: number;
}

const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export const TerminalPane = React.memo(function TerminalPane({
  lane,
  remote,
  connected,
  collapsed,
  externalDragOver,
  hookTracked,
  fontSize,
  defaultFontSize,
  fontFamily,
  theme,
  selectionStyle,
  cursorBlink,
  reconnectCounter,
  searchTrigger,
  registerOutput,
  registerDrop,
  onOpenLink,
  onRefreshDisplay,
  onFocusChange,
  onAttention,
  onWorkingChange,
  onChangeFontSize,
  onDuplicate,
}: {
  lane: Lane;
  remote?: RemoteTerminal;
  connected: boolean;
  collapsed?: boolean;
  externalDragOver?: boolean;
  hookTracked?: boolean;
  fontSize: number;
  defaultFontSize: number;
  fontFamily: string;
  theme: ThemePalette;
  selectionStyle: TerminalSelectionStyle;
  cursorBlink: boolean;
  reconnectCounter: number;
  searchTrigger: number;
  registerOutput: (id: number, handler: OutputHandler | null, expected?: OutputHandler) => void;
  registerDrop?: (id: number, handler: DropPathsHandler | null, expected?: DropPathsHandler) => void;
  onOpenLink: (target: string, laneId: number, mode: 'preview' | 'external') => void;
  onRefreshDisplay: (laneId: number) => void;
  onFocusChange: (laneId: number, focused: boolean) => void;
  onAttention: (laneId: number) => void;
  onWorkingChange: (laneId: number, working: boolean) => void;
  onChangeFontSize: (laneId: number, size: number | undefined) => void;
  onDuplicate: (lane: Lane) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // In-terminal scrollback search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCase, setSearchCase] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchResults, setSearchResults] = useState<{ index: number; count: number }>({
    index: -1,
    count: 0,
  });

  const running = Boolean(remote?.running && connected);
  const liveRef = useRef(running);
  liveRef.current = running;
  const focusedRef = useRef(false);
  const attachedRef = useRef(false);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const cwdRef = useRef(lane.cwd);
  cwdRef.current = lane.cwd;
  const onOpenLinkRef = useRef(onOpenLink);
  onOpenLinkRef.current = onOpenLink;
  const onFocusRef = useRef(onFocusChange);
  onFocusRef.current = onFocusChange;
  const onAttentionRef = useRef(onAttention);
  onAttentionRef.current = onAttention;
  const onWorkingRef = useRef(onWorkingChange);
  onWorkingRef.current = onWorkingChange;
  const hookTrackedRef = useRef(Boolean(hookTracked));
  hookTrackedRef.current = Boolean(hookTracked);
  const onChangeFontSizeRef = useRef(onChangeFontSize);
  onChangeFontSizeRef.current = onChangeFontSize;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const sessionStateRef = useRef<{ generation: string; seq: number }>({
    generation: '',
    seq: -1,
  });
  const enqueueRef = useRef<((item: RenderItem) => void) | null>(null);
  const flushBgRef = useRef<(() => void) | null>(null);

  const openSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.select());
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchResults({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.focus();
  };

  const searchDecorations = () => ({
    matchBackground: `${themeRef.current.accent}44`,
    matchBorder: `${themeRef.current.accent}88`,
    matchOverviewRuler: themeRef.current.accent,
    activeMatchBackground: themeRef.current.accent,
    activeMatchBorder: themeRef.current.brightFg,
    activeMatchColorOverviewRuler: themeRef.current.brightFg,
  });

  const runSearch = (direction: 'next' | 'prev' = 'next', incremental = false) => {
    const addon = searchAddonRef.current;
    if (!addon) return;
    if (!searchQuery) {
      addon.clearDecorations();
      setSearchResults({ index: -1, count: 0 });
      return;
    }
    const opts = {
      caseSensitive: searchCase,
      regex: searchRegex,
      incremental,
      decorations: searchDecorations(),
    };
    if (direction === 'prev') addon.findPrevious(searchQuery, opts);
    else addon.findNext(searchQuery, opts);
  };

  useEffect(() => {
    if (searchTrigger > 0) openSearch();
  }, [searchTrigger]);

  useEffect(() => {
    if (!searchOpen) return;
    runSearch('next', true);
  }, [searchOpen, searchQuery, searchCase, searchRegex]);

  const requestCopy = () => {
    const sel = terminalRef.current?.getSelection() ?? '';
    void api.terminalCopy(lane.processId, sel, cwdRef.current).catch(() => {});
  };

  const pasteBusyRef = useRef(false);
  const lastPasteAtRef = useRef(0);

  const pastePaths = (paths: string[]) => {
    if (!liveRef.current || !paths.length || !terminalRef.current) return;
    try {
      const quoted = quoteTerminalPaths(paths);
      terminalRef.current.focus();
      terminalRef.current.paste(quoted);
    } catch {
      /* control chars rejected */
    }
  };

  const requestPaste = async () => {
    if (!liveRef.current) return;
    const now = Date.now();
    if (pasteBusyRef.current || now - lastPasteAtRef.current < 80) return;
    pasteBusyRef.current = true;
    lastPasteAtRef.current = now;
    try {
      const payload = await api.clipboardReadPayload().catch(async () => {
        const text = await api.clipboardRead().catch(() => '');
        return text ? ({ kind: 'text', text } as const) : ({ kind: 'empty' } as const);
      });
      if (!liveRef.current || !terminalRef.current) return;
      if (payload.kind === 'files' && payload.paths.length > 0) {
        pastePaths(payload.paths);
      } else if (payload.kind === 'text' && payload.text) {
        terminalRef.current.paste(payload.text);
        terminalRef.current.focus();
      }
    } finally {
      pasteBusyRef.current = false;
      lastPasteAtRef.current = Date.now();
    }
  };

  const zoomStep = (delta: number) => {
    const next = Math.max(9, Math.min(24, fontSizeRef.current + delta));
    onChangeFontSizeRef.current(lane.processId, next === defaultFontSize ? undefined : next);
  };

  useEffect(() => {
    if (!contextMenu) return;
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setContextMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setContextMenu(null);
      terminalRef.current?.focus();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [contextMenu]);

  // Core xterm lifecycle
  useEffect(() => {
    const host = hostRef.current!;
    const term = new Terminal({
      fontSize,
      fontFamily,
      cursorBlink,
      scrollback: 3000,
      allowProposedApi: true,
      minimumContrastRatio: 4.5,
      drawBoldTextInBrightColors: true,
      theme: buildXtermTheme(theme, selectionStyle),
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, uri) => {
          if (!/^(file|https?):/i.test(uri)) return;
          const mode = terminalLinkMode(event);
          if (!mode) return;
          event.preventDefault();
          onOpenLinkRef.current(uri, lane.processId, mode);
        },
        hover: (_, uri) => {
          host.title = `${uri}\nCtrl+click: preview · Ctrl+Shift+click: open externally`;
        },
        leave: () => {
          host.title = '';
        },
      },
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.open(host);
    terminalRef.current = term;
    fitRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    const searchResSub = searchAddon.onDidChangeResults((e) => {
      setSearchResults({ index: e.resultIndex, count: e.resultCount });
    });

    let quietUntil = 0;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let unfocusedVisibleChars = 0;
    let attentionSent = false;
    let workingSent = false;

    const setWorking = (next: boolean) => {
      if (workingSent === next) return;
      workingSent = next;
      onWorkingRef.current(lane.processId, next);
    };

    const resetAttentionQuiet = (ms = 2000) => {
      quietUntil = Math.max(quietUntil, Date.now() + ms);
      unfocusedVisibleChars = 0;
      attentionSent = false;
      setWorking(false);
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
    };

    const bellSub = term.onBell(() => {
      if (attachedRef.current && !focusedRef.current && Date.now() >= quietUntil) {
        onAttentionRef.current(lane.processId);
      }
    });

    // Microtask-coalesce synchronous input bursts into a single IPC write (0ms added delay).
    let pendingInput = '';
    let inputScheduled = false;
    const flushInput = () => {
      inputScheduled = false;
      if (!pendingInput || !liveRef.current) {
        pendingInput = '';
        return;
      }
      const chunk = pendingInput;
      pendingInput = '';
      void api.terminalWrite(lane.processId, chunk).catch(() => {});
    };
    const sendInput = (data: string) => {
      if (!liveRef.current || !data) return;
      pendingInput += data;
      if (!inputScheduled) {
        inputScheduled = true;
        queueMicrotask(flushInput);
      }
    };

    term.attachCustomKeyEventHandler((event) => {
      const action = terminalShortcut(event, /Mac/.test(navigator.platform));
      if (!action) return true;
      // Let window-level handler process Ctrl+Alt pane navigation & maximize without xterm consuming it.
      if (action === 'paneNav') return false;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'keydown') {
        if (action === 'interrupt') {
          sendInput('\x03');
        } else if (action === 'shiftEnter') {
          sendInput(SHIFT_ENTER_SEQUENCE);
        } else if (action === 'escape') {
          sendInput(ESCAPE_SEQUENCE);
        } else if (action === 'copy') {
          requestCopy();
        } else if (action === 'paste') {
          void requestPaste();
        } else if (action === 'zoomIn') {
          zoomStep(1);
        } else if (action === 'zoomOut') {
          zoomStep(-1);
        } else if (action === 'zoomReset') {
          onChangeFontSizeRef.current(lane.processId, undefined);
        } else if (action === 'find') {
          openSearch();
        }
      }
      return false;
    });

    const inputSub = term.onData((data) => {
      sendInput(data);
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      // Resizing causes shells and TUIs to redraw their prompt/status lines; ignore those redraws for Ready badges.
      resetAttentionQuiet(2000);
      if (liveRef.current) {
        void api.terminalResize(lane.processId, cols, rows).catch(() => {});
      }
    });
    const linkSub = term.registerLinkProvider({
      provideLinks(row, callback) {
        callback(
          terminalLinks(term.buffer.active, term.cols, row).map((link) => ({
            ...link,
            activate: (event: MouseEvent) => {
              const mode = terminalLinkMode(event);
              if (!mode) return;
              event.preventDefault();
              onOpenLinkRef.current(link.text, lane.processId, mode);
            },
            hover: () => {
              host.title = `${link.text}\nCtrl+click: preview · Ctrl+Shift+click: open externally`;
            },
            leave: () => {
              host.title = '';
            },
          })),
        );
      },
    });

    const queue: RenderItem[] = [];
    let replaying = false;
    let disposed = false;

    const osc52Sub = term.parser.registerOscHandler(52, (payload) => {
      // Never overwrite the clipboard from historical replay data; only honor live TUI copy writes.
      if (disposed || replaying || !attachedRef.current) return true;
      const text = decodeOsc52Clipboard(payload);
      if (text) {
        void api.terminalCopy(lane.processId, text, cwdRef.current).catch(() => {});
      }
      return true;
    });
    let outputTail = '';
    let bgBuffer = '';
    let bgTimer: ReturnType<typeof setTimeout> | null = null;

    const writeLive = (data: string) => {
      if (term.hasSelection()) {
        const clearedScreen = /\x1b\[(?:[023]?J|\?1049[hl])/.test(outputTail + data);
        outputTail = data.slice(-12);
        term.write(data, () => {
          if (disposed) return;
          if (clearedScreen || (term.hasSelection() && !term.getSelection().trim())) {
            term.clearSelection();
          }
        });
      } else {
        outputTail = data.slice(-12);
        // Fast path: feed directly into xterm's internal FIFO buffer with zero callback overhead.
        term.write(data);
      }
    };

    const flushBackgroundOutput = () => {
      if (bgTimer) {
        clearTimeout(bgTimer);
        bgTimer = null;
      }
      if (!bgBuffer || disposed) {
        bgBuffer = '';
        return;
      }
      const chunk = bgBuffer;
      bgBuffer = '';
      if (!replaying && !queue.length) {
        writeLive(chunk);
      } else {
        queue.push({ type: 'output', data: chunk });
        pump();
      }
    };
    flushBgRef.current = flushBackgroundOutput;

    const pump = () => {
      if (replaying || disposed || !queue.length) return;
      while (queue.length && !disposed) {
        const first = queue.shift()!;
        if (first.type === 'replay') {
          if (bgTimer) {
            clearTimeout(bgTimer);
            bgTimer = null;
          }
          bgBuffer = '';
          replaying = true;
          term.clearSelection();
          term.reset();
          outputTail = '';
          if (first.cols && first.rows) {
            term.resize(first.cols, first.rows);
          }
          term.write(first.data, () => {
            if (disposed) return;
            attachedRef.current = true;
            resetAttentionQuiet(2200);
            fitAddon.fit();
            if (liveRef.current) {
              void api.terminalResize(lane.processId, term.cols, term.rows).catch(() => {});
            }
            replaying = false;
            pump();
          });
          return;
        }
        let data = first.data;
        while (queue.length && queue[0].type === 'output') {
          data += queue.shift()!.data;
        }
        writeLive(data);
      }
    };

    enqueueRef.current = (item) => {
      if (item.type === 'output' && !replaying && !queue.length && !disposed) {
        if (focusedRef.current) {
          if (bgBuffer) flushBackgroundOutput();
          writeLive(item.data);
          return;
        }
        // Coalesce unfocused pane output (e.g. background agent spinners) to ~8 FPS
        // while keeping the focused pane at 0ms latency.
        bgBuffer += item.data;
        if (bgBuffer.length >= 65536) {
          flushBackgroundOutput();
        } else if (!bgTimer) {
          bgTimer = setTimeout(flushBackgroundOutput, 120);
        }
        return;
      }
      if (item.type === 'replay') {
        if (bgTimer) {
          clearTimeout(bgTimer);
          bgTimer = null;
        }
        bgBuffer = '';
      } else if (bgBuffer) {
        queue.push({ type: 'output', data: bgBuffer });
        bgBuffer = '';
        if (bgTimer) {
          clearTimeout(bgTimer);
          bgTimer = null;
        }
      }
      queue.push(item);
      pump();
    };

    const outputHandler: OutputHandler = (ev) => {
      const state = sessionStateRef.current;
      if (!state.generation || ev.generation !== state.generation || ev.seq <= state.seq) return;
      state.seq = ev.seq;
      enqueueRef.current?.({ type: 'output', data: ev.data });

      // Detect live streaming & settled output on unfocused/collapsed panes so headers show
      // Working while output flows and Ready once it settles, with zero regex work after thresholds.
      // When hook-backed ground truth is active for this lane, skip PTY heuristics to prevent false badges.
      if (attachedRef.current && !focusedRef.current && !hookTrackedRef.current && Date.now() >= quietUntil) {
        let sawVisible = workingSent;
        if (!workingSent || (!attentionSent && unfocusedVisibleChars < 48)) {
          const sample = ev.data.length > 512 ? ev.data.slice(0, 512) : ev.data;
          const plain = sample.replace(ANSI_STRIP_RE, '').trim();
          if (plain.length > 0) {
            sawVisible = true;
            if (!attentionSent && unfocusedVisibleChars < 48) {
              unfocusedVisibleChars += plain.length;
            }
          }
        }
        if (sawVisible) {
          setWorking(true);
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            settleTimer = null;
            if (disposed) return;
            setWorking(false);
            if (!focusedRef.current && !attentionSent && unfocusedVisibleChars >= 48) {
              unfocusedVisibleChars = 0;
              attentionSent = true;
              onAttentionRef.current(lane.processId);
            }
          }, 1800);
        }
      } else {
        unfocusedVisibleChars = 0;
        attentionSent = false;
        setWorking(false);
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      }
    };
    registerOutput(lane.processId, outputHandler);

    let resizeTimer: ReturnType<typeof setTimeout>;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (host.clientWidth > 0 && host.clientHeight > 0) {
          fitAddon.fit();
        }
      }, 65);
    });
    observer.observe(host);

    const onWheel = (e: WheelEvent) => {
      if (!e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    host.addEventListener('wheel', onWheel, { passive: false });

    const onPaste = (e: ClipboardEvent) => {
      if (!liveRef.current) return;
      // On macOS, AppKit's Edit -> Paste (Cmd+V) menu fires a DOM paste event directly
      // without keydown, and Finder file copies put only the bare filename in text/plain.
      // Route macOS pastes (and any image/file or non-text pastes on Linux/Windows) through
      // the native clipboard reader so images, Finder files, and text all paste cleanly,
      // while leaving Linux middle-click primary-selection plain-text pastes untouched.
      const dt = e.clipboardData;
      const hasFileOrImage = Boolean(
        dt &&
          (dt.files.length > 0 ||
            Array.from(dt.items).some(
              (item) =>
                item.kind === 'file' ||
                item.type.startsWith('image/') ||
                item.type === 'text/uri-list',
            )),
      );
      const plainText = dt?.getData('text/plain') ?? '';
      if (IS_MAC || hasFileOrImage || !plainText) {
        e.preventDefault();
        e.stopPropagation();
        void requestPaste();
      }
    };
    host.addEventListener('paste', onPaste, true);

    const dropHandler: DropPathsHandler = (paths) => {
      pastePaths(paths);
    };
    registerDrop?.(lane.processId, dropHandler);

    requestAnimationFrame(() => {
      if (!disposed && host.clientWidth > 0 && host.clientHeight > 0) {
        fitAddon.fit();
      }
    });

    return () => {
      disposed = true;
      pendingInput = '';
      bgBuffer = '';
      if (bgTimer) clearTimeout(bgTimer);
      flushBgRef.current = null;
      attachedRef.current = false;
      queue.length = 0;
      enqueueRef.current = null;
      if (settleTimer) clearTimeout(settleTimer);
      setWorking(false);
      registerOutput(lane.processId, null, outputHandler);
      registerDrop?.(lane.processId, null, dropHandler);
      clearTimeout(resizeTimer);
      observer.disconnect();
      host.removeEventListener('wheel', onWheel);
      host.removeEventListener('paste', onPaste, true);
      searchResSub.dispose();
      bellSub.dispose();
      osc52Sub.dispose();
      inputSub.dispose();
      resizeSub.dispose();
      linkSub.dispose();
      searchAddon.dispose();
      term.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      searchAddonRef.current = null;
    };
  }, [lane.processId]);

  const remoteGen = remote?.generation ?? '';
  useEffect(() => {
    if (!connected || !remoteGen) return;
    let cancelled = false;
    attachedRef.current = false;
    void (async () => {
      try {
        const snap = await api.terminalAttach(lane.processId);
        if (cancelled) return;
        sessionStateRef.current = { generation: snap.generation, seq: snap.seq };
        enqueueRef.current?.({
          type: 'replay',
          data: snap.data,
          cols: snap.cols,
          rows: snap.rows,
        });
      } catch {
        // Terminal not started yet in daemon.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lane.processId, connected, remoteGen, reconnectCounter]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    term.options.fontFamily = fontFamily;
    if (hostRef.current && hostRef.current.clientWidth > 0 && hostRef.current.clientHeight > 0) {
      fitRef.current?.fit();
    }
  }, [fontSize, fontFamily]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.theme = buildXtermTheme(theme, selectionStyle);
  }, [theme, selectionStyle]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term) return;
    term.options.cursorBlink = cursorBlink;
  }, [cursorBlink]);

  useEffect(() => {
    if (!collapsed) return;
    // WebKitGTK may not fire onBlur when display:none hides xterm's textarea; blur explicitly
    // so unfocused Working/Ready detection always triggers right after collapsing a pane.
    terminalRef.current?.blur();
    if (focusedRef.current) {
      focusedRef.current = false;
      onFocusRef.current(lane.processId, false);
    }
  }, [collapsed, lane.processId]);

  useEffect(() => {
    if (!running) {
      onWorkingRef.current(lane.processId, false);
    }
  }, [running, lane.processId]);

  const acceptFileDrag = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasTerminalFileData(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = liveRef.current ? 'copy' : 'none';
    if (liveRef.current) setDragOver(true);
  };

  return (
    <>
      <div className={`terminal-wrap${dragOver || externalDragOver ? ' drag-over' : ''}`}>
        {searchOpen && (
          <div className="term-search-bar" onKeyDown={(e) => e.stopPropagation()}>
            <Icon name="search" size={12} />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder="Find in scrollback…"
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeSearch();
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  runSearch(e.shiftKey ? 'prev' : 'next');
                }
              }}
            />
            <span className="term-search-count">
              {searchQuery
                ? searchResults.count > 0
                  ? `${searchResults.index + 1}/${searchResults.count}`
                  : '0'
                : ''}
            </span>
            <button
              className={`mini-toggle${searchCase ? ' active' : ''}`}
              title="Match case"
              onClick={() => setSearchCase((v) => !v)}
            >
              Aa
            </button>
            <button
              className={`mini-toggle${searchRegex ? ' active' : ''}`}
              title="Regex"
              onClick={() => setSearchRegex((v) => !v)}
            >
              .*
            </button>
            <button
              className="icon-btn xs"
              title="Previous match (Shift+Enter)"
              disabled={!searchQuery}
              onClick={() => runSearch('prev')}
            >
              ↑
            </button>
            <button
              className="icon-btn xs"
              title="Next match (Enter)"
              disabled={!searchQuery}
              onClick={() => runSearch('next')}
            >
              ↓
            </button>
            <button className="icon-btn xs" title="Close (Escape)" onClick={closeSearch}>
              <Icon name="close" size={12} />
            </button>
          </div>
        )}
        <div
          className="terminal-fit"
          ref={hostRef}
          onMouseDownCapture={(e) => {
            if (e.button === 2) {
              e.stopPropagation();
              terminalRef.current?.focus();
            }
          }}
          onContextMenuCapture={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setContextMenu({
              x: Math.max(6, Math.min(e.clientX, window.innerWidth - 195)),
              y: Math.max(6, Math.min(e.clientY, window.innerHeight - 240)),
            });
          }}
          onFocus={() => {
            focusedRef.current = true;
            onWorkingRef.current(lane.processId, false);
            flushBgRef.current?.();
            onFocusRef.current(lane.processId, true);
          }}
          onBlur={() => {
            focusedRef.current = false;
            onFocusRef.current(lane.processId, false);
          }}
          onDragEnterCapture={acceptFileDrag}
          onDragOverCapture={acceptFileDrag}
          onDragLeave={() => setDragOver(false)}
          onDropCapture={(e) => {
            setDragOver(false);
            if (!hasTerminalFileData(e.dataTransfer)) return;
            e.preventDefault();
            e.stopPropagation();
            if (!liveRef.current) return;
            const paths = terminalDropPaths(e.dataTransfer);
            if (paths.length) {
              pastePaths(paths);
            }
          }}
        />
      </div>
      {contextMenu &&
        createPortal(
          <div
            ref={menuRef}
            className="context-menu"
            role="menu"
            aria-label="Terminal actions"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <button
              role="menuitem"
              onClick={() => {
                requestCopy();
                setContextMenu(null);
                terminalRef.current?.focus();
              }}
            >
              <span>Copy</span>
              <kbd>{IS_MAC ? '⌘C' : 'Ctrl+Shift+C'}</kbd>
            </button>
            <button
              role="menuitem"
              disabled={!running}
              onClick={() => {
                void requestPaste();
                setContextMenu(null);
              }}
            >
              <span>Paste</span>
              <kbd>{IS_MAC ? '⌘V' : 'Ctrl+Shift+V'}</kbd>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                openSearch();
              }}
            >
              <span>Find in scrollback</span>
              <kbd>Ctrl+Alt+F</kbd>
            </button>
            <div className="context-sep" />
            <button
              role="menuitem"
              onClick={() => {
                zoomStep(1);
                setContextMenu(null);
                terminalRef.current?.focus();
              }}
            >
              <span>Zoom in</span>
              <kbd>{IS_MAC ? '⌘=' : 'Ctrl+='}</kbd>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                zoomStep(-1);
                setContextMenu(null);
                terminalRef.current?.focus();
              }}
            >
              <span>Zoom out</span>
              <kbd>{IS_MAC ? '⌘-' : 'Ctrl+-'}</kbd>
            </button>
            {lane.fontSize !== undefined && (
              <button
                role="menuitem"
                onClick={() => {
                  onChangeFontSizeRef.current(lane.processId, undefined);
                  setContextMenu(null);
                  terminalRef.current?.focus();
                }}
              >
                <span>Reset zoom ({defaultFontSize}px)</span>
                <kbd>{IS_MAC ? '⌘0' : 'Ctrl+0'}</kbd>
              </button>
            )}
            <div className="context-sep" />
            <button
              role="menuitem"
              onClick={() => {
                terminalRef.current?.clearSelection();
                setContextMenu(null);
                terminalRef.current?.focus();
              }}
            >
              <span>Clear selection</span>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                onDuplicate(lane);
              }}
            >
              <span>Duplicate lane</span>
            </button>
            <button
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                onRefreshDisplay(lane.processId);
              }}
            >
              <span>Refresh display</span>
            </button>
            <button
              role="menuitem"
              disabled={!running}
              onClick={() => {
                setContextMenu(null);
                void api.terminalKill(lane.processId).catch(() => {});
              }}
            >
              <span>Stop shell</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
});
