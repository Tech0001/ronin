import { describe, expect, it } from 'vitest';
import type { IBuffer } from '@xterm/xterm';
import {
  applyUpwardGravity,
  arrangeTerminalPanels,
  autoFitPanels,
  COLLAPSED_PANE_HEIGHT,
  dropTerminalPanel,
  snapMovePanel,
  snapResizePanel,
  swapCollapsedInColumn,
  toggleCollapseWithGravity,
} from './terminalLayout';
import { terminalLinkMode, terminalLinks } from './terminalLinks';
import {
  dragDropClientPoint,
  matchLaneHookStatus,
  quoteTerminalPaths,
  shortenHome,
  terminalDropPaths,
  TERMINAL_PATHS_MIME,
} from './terminalFiles';
import { decodeOsc52Clipboard, terminalShortcut } from './terminalShortcuts';
import { formatIdleAge, getCacheFreshness } from './cacheFreshness';
import { renderMarkdownDocument, tokenizeCodeLine } from './highlight';

function mockBuffer(rows: { text: string; wrapped?: boolean }[], cols: number): IBuffer {
  return {
    length: rows.length,
    getLine(y: number) {
      const row = rows[y];
      if (!row) return undefined;
      return {
        isWrapped: Boolean(row.wrapped),
        length: cols,
        getCell(x: number) {
          const ch = row.text[x] ?? '';
          return {
            getChars: () => ch,
            getWidth: () => 1,
          };
        },
      } as ReturnType<IBuffer['getLine']>;
    },
  } as unknown as IBuffer;
}

describe('terminalLayout', () => {
  it('autoFits panels into columns inside viewport', () => {
    const panels = [
      { processId: 1, x: 0, y: 0, width: 300, height: 220 },
      { processId: 2, x: 0, y: 0, width: 300, height: 220 },
      { processId: 3, x: 0, y: 0, width: 300, height: 220 },
      { processId: 4, x: 0, y: 0, width: 300, height: 220 },
    ];
    const fitted = autoFitPanels(panels, 1200, 800, 2);
    expect(fitted[0].x).toBe(10);
    expect(fitted[1].x).toBeGreaterThan(fitted[0].x + fitted[0].width);
    expect(fitted[2].y).toBeGreaterThan(fitted[0].y + fitted[0].height);
    expect(fitted[0].width).toBe(fitted[1].width);
  });

  it('tucks collapsed panels into a bottom header strip and expands remaining panels', () => {
    const panels = [
      { processId: 1, x: 0, y: 0, width: 300, height: 300, collapsed: false },
      { processId: 2, x: 0, y: 0, width: 300, height: 300, collapsed: true },
      { processId: 3, x: 0, y: 0, width: 300, height: 300, collapsed: false },
    ];
    const fitted = autoFitPanels(panels, 1200, 800, 2);
    const p1 = fitted.find((p) => p.processId === 1)!;
    const p2 = fitted.find((p) => p.processId === 2)!;
    const p3 = fitted.find((p) => p.processId === 3)!;
    // Expanded panels grow to use full height minus the single collapsed header strip.
    expect(p1.height).toBeGreaterThan(600);
    expect(p3.height).toBe(p1.height);
    // Collapsed panel sits cleanly below expanded panels and preserves its stored height.
    expect(p2.y).toBeGreaterThanOrEqual(p1.y + p1.height);
    expect(p2.y + COLLAPSED_PANE_HEIGHT).toBeLessThanOrEqual(800);
    expect(p2.height).toBe(300);
  });

  it('reorders panels when dropped substantially onto another pane', () => {
    const before = [
      { processId: 1, x: 10, y: 10, width: 400, height: 300 },
      { processId: 2, x: 418, y: 10, width: 400, height: 300 },
    ];
    const dropped = { ...before[0], x: 410, y: 12 };
    const after = dropTerminalPanel(before, dropped);
    expect(after.map((p) => p.processId)).toEqual([2, 1]);
    expect(after[0].x).toBe(10);
    expect(after[1].x).toBe(418);
  });

  it('packs rows with arrangeTerminalPanels', () => {
    const panels = [
      { processId: 1, x: 500, y: 300, width: 400, height: 250 },
      { processId: 2, x: 100, y: 600, width: 400, height: 250 },
    ];
    const arranged = arrangeTerminalPanels(panels, 1000, 2);
    expect(arranged[0].x).toBe(10);
    expect(arranged[1].x).toBe(418);
    expect(arranged[0].y).toBe(10);
    expect(arranged[1].y).toBe(10);
  });

  it('applies top-gravity on collapse without forcing mismatched widths', () => {
    // Mirrors Capella (500), Deneb (300), Ledger (700) over Cygnus (500), Altair (450), Nova (550).
    const layout = [
      { processId: 1, x: 10, y: 10, width: 500, height: 480, collapsed: false }, // Capella
      { processId: 2, x: 518, y: 10, width: 300, height: 480, collapsed: false }, // Deneb
      { processId: 3, x: 826, y: 10, width: 700, height: 480, collapsed: false }, // Ledger
      { processId: 4, x: 10, y: 498, width: 500, height: 480, collapsed: false }, // Cygnus
      { processId: 5, x: 518, y: 498, width: 450, height: 480, collapsed: false }, // Altair (overlaps Ledger by 150px)
      { processId: 6, x: 976, y: 498, width: 550, height: 480, collapsed: false }, // Nova (narrower, purely under Ledger)
    ];

    // Collapse Deneb: Altair intentionally spans under Ledger, so Altair stays put & keeps its 450px width.
    const collapseDeneb = toggleCollapseWithGravity(layout, 2, true);
    const altairAfterDeneb = collapseDeneb.find((p) => p.processId === 5)!;
    expect(altairAfterDeneb.y).toBe(498);
    expect(altairAfterDeneb.width).toBe(450);

    // Collapse Capella: Cygnus slides straight up under Capella's 34px header.
    const collapseCapella = toggleCollapseWithGravity(layout, 1, true);
    const cygnusAfterCapella = collapseCapella.find((p) => p.processId === 4)!;
    expect(cygnusAfterCapella.y).toBe(10 + COLLAPSED_PANE_HEIGHT + 8);
    expect(cygnusAfterCapella.width).toBe(500);
    expect(collapseCapella.find((p) => p.processId === 5)!.y).toBe(498);

    // Collapse Ledger: Nova slides up keeping its own width; Altair stays below Deneb.
    const collapseLedger = toggleCollapseWithGravity(layout, 3, true);
    const novaAfterLedger = collapseLedger.find((p) => p.processId === 6)!;
    expect(novaAfterLedger.y).toBe(10 + COLLAPSED_PANE_HEIGHT + 8);
    expect(novaAfterLedger.x).toBe(976);
    expect(novaAfterLedger.width).toBe(550);
    expect(collapseLedger.find((p) => p.processId === 5)!.y).toBe(498);

    // Collapse BOTH Deneb and Ledger: now Altair and Nova both rise cleanly.
    const collapseBoth = toggleCollapseWithGravity(collapseLedger, 2, true);
    expect(collapseBoth.find((p) => p.processId === 5)!.y).toBe(10 + COLLAPSED_PANE_HEIGHT + 8);
    expect(collapseBoth.find((p) => p.processId === 6)!.y).toBe(10 + COLLAPSED_PANE_HEIGHT + 8);

    // Expand Capella back open: Cygnus pushes cleanly back down to y = 498.
    const expandCapella = toggleCollapseWithGravity(collapseCapella, 1, false);
    expect(expandCapella.find((p) => p.processId === 4)!.y).toBe(498);
  });

  it('uses small horizontal grace (<=24px) to pull slightly oversized panes up between neighbors', () => {
    // Middle pane (id 4) is 12px too wide to fit between left (1) and right (3) when top-middle (2) collapses.
    const layout = [
      { processId: 1, x: 10, y: 10, width: 400, height: 480, collapsed: false },
      { processId: 2, x: 418, y: 10, width: 400, height: 480, collapsed: false },
      { processId: 3, x: 826, y: 10, width: 400, height: 480, collapsed: false },
      { processId: 4, x: 412, y: 498, width: 412, height: 480, collapsed: false }, // overhangs left by 6px, right by 6px
    ];
    const after = toggleCollapseWithGravity(layout, 2, true);
    const middle = after.find((p) => p.processId === 4)!;
    expect(middle.y).toBe(10 + COLLAPSED_PANE_HEIGHT + 8);
    expect(middle.x).toBe(418);
    expect(middle.width).toBe(400);

    // Overhang larger than grace (>24px) must NOT be shrunk or pulled up.
    const tooWide = layout.map((p) =>
      p.processId === 4 ? { ...p, x: 418, width: 440 } : p,
    );
    const blocked = toggleCollapseWithGravity(tooWide, 2, true);
    const stayed = blocked.find((p) => p.processId === 4)!;
    expect(stayed.y).toBe(498);
    expect(stayed.width).toBe(440);
  });

  it('cascades multiple collapsed headers and rows cleanly for dense workspaces', () => {
    const column = [
      { processId: 1, x: 10, y: 10, width: 500, height: 400, collapsed: false },
      { processId: 2, x: 10, y: 418, width: 500, height: 400, collapsed: false },
      { processId: 3, x: 10, y: 826, width: 500, height: 400, collapsed: false },
    ];
    const step1 = toggleCollapseWithGravity(column, 1, true);
    expect(step1.find((p) => p.processId === 2)!.y).toBe(52);
    expect(step1.find((p) => p.processId === 3)!.y).toBe(460);

    const step2 = toggleCollapseWithGravity(step1, 2, true);
    expect(step2.find((p) => p.processId === 2)!.y).toBe(52);
    expect(step2.find((p) => p.processId === 3)!.y).toBe(94);

    // Removing top panel pulls remaining ones up to PADDING.
    const afterRemove = applyUpwardGravity(step2.filter((p) => p.processId !== 1));
    expect(afterRemove.find((p) => p.processId === 2)!.y).toBe(10);
    expect(afterRemove.find((p) => p.processId === 3)!.y).toBe(52);
  });

  it('snaps pane edges magnetically during resize and move unless Alt disables snap', () => {
    const capella = { processId: 1, x: 10, y: 10, width: 500, height: 480 };
    const deneb = { processId: 2, x: 518, y: 10, width: 300, height: 480 };
    const cygnus = { processId: 4, x: 10, y: 498, width: 460, height: 440 };

    // Resizing Cygnus to 506px (6px past Capella's right edge of 510) snaps cleanly to 500px.
    const snapped = snapResizePanel(cygnus, 506, 440, [capella, deneb]);
    expect(snapped.panel.width).toBe(500);
    expect(snapped.guides.x).toBe(510);

    // Disabling snap (Alt held) keeps the raw width.
    const unsnapped = snapResizePanel(cygnus, 506, 440, [capella, deneb], { snap: false });
    expect(unsnapped.panel.width).toBe(506);
    expect(unsnapped.guides.x).toBeNull();

    // Moving a pane near Capella's left edge and bottom+GAP snaps both axes.
    const moved = snapMovePanel(cygnus, 16, 493, [capella, deneb]);
    expect(moved.panel.x).toBe(10);
    expect(moved.panel.y).toBe(498);
    expect(moved.guides.x).toBe(10);
    expect(moved.guides.y).toBe(490);
  });

  it('swaps a collapsed pane with the open pane in its column without touching neighbors', () => {
    // Capella collapsed above open Cygnus; Ledger collapsed above open Nova while Altair spans Deneb+Ledger.
    const layout = [
      { processId: 1, x: 10, y: 10, width: 500, height: 480, collapsed: true }, // Capella
      { processId: 2, x: 518, y: 10, width: 300, height: 480, collapsed: false }, // Deneb
      { processId: 3, x: 826, y: 10, width: 700, height: 480, collapsed: true }, // Ledger
      { processId: 4, x: 10, y: 52, width: 500, height: 480, collapsed: false }, // Cygnus (slid up under Capella)
      { processId: 5, x: 518, y: 498, width: 450, height: 480, collapsed: false }, // Altair (only 150px under Ledger)
      { processId: 6, x: 976, y: 52, width: 550, height: 480, collapsed: false }, // Nova (550px under Ledger)
    ];

    // Alt+click Capella: expands Capella, collapses Cygnus below it, leaves other columns untouched.
    const swapCapella = swapCollapsedInColumn(layout, 1);
    expect(swapCapella.find((p) => p.processId === 1)!.collapsed).toBe(false);
    expect(swapCapella.find((p) => p.processId === 4)!.collapsed).toBe(true);
    expect(swapCapella.find((p) => p.processId === 4)!.y).toBe(498);

    // Alt+click Cygnus (now collapsed below open Capella): collapses Capella and pulls Cygnus back up!
    const swapBack = swapCollapsedInColumn(swapCapella, 4);
    expect(swapBack.find((p) => p.processId === 1)!.collapsed).toBe(true);
    expect(swapBack.find((p) => p.processId === 4)!.collapsed).toBe(false);
    expect(swapBack.find((p) => p.processId === 4)!.y).toBe(52);

    // Alt+click Ledger: swaps with Nova (its column peer) and leaves Altair open.
    const swapLedger = swapCollapsedInColumn(layout, 3);
    expect(swapLedger.find((p) => p.processId === 3)!.collapsed).toBe(false);
    expect(swapLedger.find((p) => p.processId === 6)!.collapsed).toBe(true);
    expect(swapLedger.find((p) => p.processId === 6)!.y).toBe(498);
    expect(swapLedger.find((p) => p.processId === 5)!.collapsed).toBe(false);
  });
});

describe('terminalLinks', () => {
  it('requires Ctrl+click for preview and Ctrl+Shift+click for external', () => {
    expect(
      terminalLinkMode({ button: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }),
    ).toBeUndefined();
    expect(
      terminalLinkMode({ button: 0, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }),
    ).toBe('preview');
    expect(
      terminalLinkMode({ button: 0, ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }),
    ).toBe('external');
  });

  it('detects bare indented wrapped paths across two rows (RUNBOOK.md case)', () => {
    const line1 = '  ~/Documents/GitHub/agent-Mizar/specs/orrery/cutover/RUNBO';
    const line2 = '  OK.md';
    const cols = line1.length;
    const buf = mockBuffer([{ text: line1 }, { text: line2 }], cols);
    const links1 = terminalLinks(buf, cols, 1);
    const links2 = terminalLinks(buf, cols, 2);
    expect(links1[0]?.text).toBe('~/Documents/GitHub/agent-Mizar/specs/orrery/cutover/RUNBOOK.md');
    expect(links2[0]?.text).toBe('~/Documents/GitHub/agent-Mizar/specs/orrery/cutover/RUNBOOK.md');
  });
});

describe('terminalFiles & shortcuts', () => {
  it('quotes shell paths safely, leaves clean paths unquoted, and rejects control chars', () => {
    expect(quoteTerminalPaths(['/tmp/ronin-clipboard/paste-1.png'])).toBe(
      '/tmp/ronin-clipboard/paste-1.png ',
    );
    expect(quoteTerminalPaths(["/tmp/it's ok.txt"])).toBe("'/tmp/it'\\''s ok.txt' ");
    expect(quoteTerminalPaths(['/Users/pc/Desktop/Screenshot 2026.png'])).toBe(
      "'/Users/pc/Desktop/Screenshot 2026.png' ",
    );
    expect(() => quoteTerminalPaths(['/tmp/bad\nfile'])).toThrow();
  });

  it('converts native Tauri drag-drop coordinates accurately across macOS, Linux, and Windows', () => {
    // macOS Retina (dpr=2): Wry reports AppKit points (already logical CSS pixels).
    expect(dragDropClientPoint({ x: 640, y: 420 }, 2, 1440, 900, false)).toEqual({
      x: 640,
      y: 420,
    });
    // Windows HiDPI (dpr=1.5): Wry reports Win32 physical pixels and must divide by dpr.
    expect(dragDropClientPoint({ x: 900, y: 600 }, 1.5, 1280, 720, true)).toEqual({
      x: 600,
      y: 400,
    });
    // Physical fallback if a non-Windows runtime ever emits out-of-viewport physical coordinates.
    expect(dragDropClientPoint({ x: 2000, y: 1200 }, 2, 1440, 900, false)).toEqual({
      x: 1000,
      y: 600,
    });
  });

  it('maps macOS Cmd+V/Cmd+C to clipboard actions while passing Ctrl+V through to the PTY', () => {
    expect(
      terminalShortcut(
        { key: 'v', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false },
        true,
      ),
    ).toBe('paste');
    expect(
      terminalShortcut(
        { key: 'c', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false },
        true,
      ),
    ).toBe('copy');
    expect(
      terminalShortcut(
        { key: 'v', shiftKey: false, ctrlKey: true, metaKey: false, altKey: false },
        true,
      ),
    ).toBeNull();
  });

  it('reads dropped paths from custom MIME or uri-list', () => {
    const paths = terminalDropPaths({
      types: [TERMINAL_PATHS_MIME],
      getData: (t) => (t === TERMINAL_PATHS_MIME ? JSON.stringify(['/a/b.rs']) : ''),
    });
    expect(paths).toEqual(['/a/b.rs']);
    expect(shortenHome('/home/pc/Documents/GitHub/ronin', '/home/pc')).toBe(
      '~/Documents/GitHub/ronin',
    );
  });

  it('maps terminal shortcuts without capturing Alt combinations', () => {
    expect(
      terminalShortcut(
        { key: 'Enter', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('shiftEnter');
    expect(
      terminalShortcut(
        { key: 'c', shiftKey: true, ctrlKey: true, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('copy');
    expect(
      terminalShortcut(
        { key: 'Escape', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('escape');
    expect(
      terminalShortcut(
        { key: '=', shiftKey: false, ctrlKey: true, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('zoomIn');
    expect(
      terminalShortcut(
        { key: '-', shiftKey: false, ctrlKey: true, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('zoomOut');
    expect(
      terminalShortcut(
        { key: '0', shiftKey: false, ctrlKey: true, metaKey: false, altKey: false },
        false,
      ),
    ).toBe('zoomReset');
    expect(
      terminalShortcut(
        { key: 'f', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('find');
    expect(
      terminalShortcut(
        { key: 'ArrowRight', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('paneNav');
    expect(
      terminalShortcut(
        { key: 'm', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('paneNav');
    expect(
      terminalShortcut(
        { key: '3', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('paneNav');
    expect(
      terminalShortcut(
        { key: 'c', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('paneNav');
    expect(
      terminalShortcut(
        { key: 'r', shiftKey: false, ctrlKey: true, metaKey: false, altKey: true },
        false,
      ),
    ).toBe('paneNav');
  });

  it('decodes write-only OSC 52 clipboard payloads and ignores read queries', () => {
    expect(decodeOsc52Clipboard('c;aGVsbG8gd29ybGQ=')).toBe('hello world');
    expect(decodeOsc52Clipboard('c;5rWq')).toBe('浪');
    expect(decodeOsc52Clipboard('c;?')).toBeNull();
    expect(decodeOsc52Clipboard('c;')).toBeNull();
    expect(decodeOsc52Clipboard('invalid')).toBeNull();
  });

  it('matches lanes to hook-backed agent statuses by cwd, name, or agent- folder prefix', () => {
    const statuses = [
      { agent: 'Vega', cwd: '/home/pc/Documents/GitHub/agent-Vega' },
      { agent: 'Nova', cwd: '/home/pc/Documents/GitHub/other-dir' },
    ];
    expect(
      matchLaneHookStatus({ name: 'Renamed', cwd: '/home/pc/Documents/GitHub/agent-Vega/' }, statuses)?.agent,
    ).toBe('Vega');
    expect(
      matchLaneHookStatus({ name: 'nova', cwd: '/tmp/elsewhere' }, statuses)?.agent,
    ).toBe('Nova');
    expect(
      matchLaneHookStatus({ name: 'Custom', cwd: '/home/pc/Documents/GitHub/agent-Nova' }, statuses)?.agent,
    ).toBe('Nova');
    expect(matchLaneHookStatus({ name: 'Unmatched', cwd: '/tmp/foo' }, statuses)).toBeUndefined();
  });

  it('tokenizes rust keywords and comments', () => {
    const tokens = tokenizeCodeLine('pub fn main() // hi', 'rs');
    expect(tokens.some((t) => t.type === 'keyword' && t.text === 'pub')).toBe(true);
    expect(tokens.some((t) => t.type === 'comment' && t.text === '// hi')).toBe(true);
  });

  it('renders tricky markdown lines without hanging', () => {
    const sample = [
      '***bold italic***',
      '  ## Indented heading',
      '--- not a rule',
      '___also not a rule___',
      '---',
      'Regular paragraph',
    ].join('\n');
    expect(renderMarkdownDocument(sample, () => {})).toBeTruthy();
  });

  it('formats idle age and classifies per-tool cache warmth', () => {
    expect(formatIdleAge(25)).toBe('<1m');
    expect(formatIdleAge(14 * 60)).toBe('14m');
    expect(formatIdleAge(62 * 60)).toBe('1h');
    expect(formatIdleAge(85 * 60)).toBe('1h25m');
    expect(formatIdleAge(7 * 3600 + 20 * 60)).toBe('7h');
    expect(formatIdleAge(26 * 3600)).toBe('1d');

    const base = {
      agent: 'Vega',
      tool: 'claude',
      state: 'done' as const,
      event: 'Stop',
      detail: '',
      pid: 123,
      pidStart: '1',
      cwd: '/tmp/agent-Vega',
      sessionId: 's1',
      updatedAt: 10_000,
      stateSince: 10_000,
    };

    // Only done panes show an idle timer (off/working/waiting/fresh-idle return null)
    expect(getCacheFreshness(undefined, 11_000)).toBeNull();
    expect(getCacheFreshness({ ...base, state: 'working' }, 11_000)).toBeNull();
    expect(getCacheFreshness({ ...base, state: 'waiting' }, 11_000)).toBeNull();
    expect(getCacheFreshness({ ...base, state: 'idle' }, 11_000)).toBeNull();

    // Claude: <45m hot, 45-59m warm, >=60m cold
    expect(getCacheFreshness(base, 10_000 + 20 * 60)?.tier).toBe('hot');
    expect(getCacheFreshness(base, 10_000 + 50 * 60)?.tier).toBe('warm');
    expect(getCacheFreshness(base, 10_000 + 61 * 60)?.tier).toBe('cold');

    // Codex: <60m hot, 1-6h warm, >=6h cold
    const codex = { ...base, tool: 'codex' };
    expect(getCacheFreshness(codex, 10_000 + 40 * 60)?.tier).toBe('hot');
    expect(getCacheFreshness(codex, 10_000 + 2 * 3600)?.tier).toBe('warm');
    expect(getCacheFreshness(codex, 10_000 + 6 * 3600)?.tier).toBe('cold');

    // agy: <45m hot, 45m-2h warm, >=2h cold
    const agy = { ...base, tool: 'agy' };
    expect(getCacheFreshness(agy, 10_000 + 30 * 60)?.tier).toBe('hot');
    expect(getCacheFreshness(agy, 10_000 + 90 * 60)?.tier).toBe('warm');
    expect(getCacheFreshness(agy, 10_000 + 125 * 60)?.tier).toBe('cold');
  });
});
