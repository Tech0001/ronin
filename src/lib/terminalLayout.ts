export interface TerminalPanel {
  processId: number;
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed?: boolean;
}

export const COLLAPSED_PANE_HEIGHT = 34;

const GAP = 8;
const PADDING = 10;

function effectiveHeight(panel: TerminalPanel): number {
  return panel.collapsed ? COLLAPSED_PANE_HEIGHT : panel.height;
}

/** Fit all panels cleanly inside the visible viewport. Collapsed panes tuck into a compact header strip. */
export function autoFitPanels<T extends TerminalPanel>(
  panels: T[],
  width: number,
  height: number,
  columns = 0,
): T[] {
  if (!panels.length) return panels;

  const expanded = panels.filter((p) => !p.collapsed);
  const collapsed = panels.filter((p) => p.collapsed);
  const placed = new Map<number, T>();

  const cCols = collapsed.length
    ? Math.min(
        collapsed.length,
        columns || Math.max(1, Math.floor((width - PADDING * 2 + GAP) / 320)),
      )
    : 0;
  const cRows = cCols ? Math.ceil(collapsed.length / cCols) : 0;
  const collapsedBlockH = cRows ? cRows * COLLAPSED_PANE_HEIGHT + (cRows - 1) * GAP : 0;

  let collapsedStartY = PADDING;

  if (expanded.length) {
    const availH = collapsed.length ? Math.max(220 + PADDING * 2, height - collapsedBlockH - GAP) : height;
    const count = Math.min(
      expanded.length,
      columns || Math.max(1, Math.floor((width - PADDING * 2 + GAP) / 560)),
    );
    const rows = Math.ceil(expanded.length / count);
    const paneWidth = Math.max(300, Math.floor((width - PADDING * 2 - (count - 1) * GAP) / count));
    const paneHeight = Math.max(220, Math.floor((availH - PADDING * 2 - (rows - 1) * GAP) / rows));
    expanded.forEach((panel, index) => {
      placed.set(panel.processId, {
        ...panel,
        x: PADDING + (index % count) * (paneWidth + GAP),
        y: PADDING + Math.floor(index / count) * (paneHeight + GAP),
        width: paneWidth,
        height: paneHeight,
      });
    });
    collapsedStartY = PADDING + rows * paneHeight + rows * GAP;
  }

  if (collapsed.length) {
    const cWidth = Math.max(220, Math.floor((width - PADDING * 2 - (cCols - 1) * GAP) / cCols));
    collapsed.forEach((panel, index) => {
      placed.set(panel.processId, {
        ...panel,
        x: PADDING + (index % cCols) * (cWidth + GAP),
        y: collapsedStartY + Math.floor(index / cCols) * (COLLAPSED_PANE_HEIGHT + GAP),
        width: cWidth,
      });
    });
  }

  return panels.map((panel) => placed.get(panel.processId) ?? panel);
}

/** Pack rows without changing pane sizes or their current order. */
export function arrangeTerminalPanels<T extends TerminalPanel>(
  panels: T[],
  availableWidth: number,
  columns = 0,
): T[] {
  let x = PADDING;
  let y = PADDING;
  let rowHeight = 0;
  let rowCount = 0;
  return panels.map((panel) => {
    if (
      rowCount > 0 &&
      (columns > 0 ? rowCount >= columns : x + panel.width > availableWidth - PADDING)
    ) {
      x = PADDING;
      y += rowHeight + GAP;
      rowHeight = 0;
      rowCount = 0;
    }
    const placed = { ...panel, x, y };
    x += panel.width + GAP;
    rowHeight = Math.max(rowHeight, effectiveHeight(panel));
    rowCount++;
    return placed;
  });
}

function overlaps(a: TerminalPanel, b: TerminalPanel) {
  return (
    a.x < b.x + b.width + GAP &&
    b.x < a.x + a.width + GAP &&
    a.y < b.y + effectiveHeight(b) + GAP &&
    b.y < a.y + effectiveHeight(a) + GAP
  );
}

/** Insert into the destination slot, shifting neighbors toward the vacated slot. */
export function dropTerminalPanel<T extends TerminalPanel>(before: T[], dropped: T): T[] {
  const ordered = [...before].sort((a, b) => a.y - b.y || a.x - b.x);
  const source = ordered.findIndex((panel) => panel.processId === dropped.processId);
  if (source < 0) return before;
  const others = ordered.filter((panel) => panel.processId !== dropped.processId);
  const droppedH = effectiveHeight(dropped);

  const targets = others.filter((panel) => {
    const pH = effectiveHeight(panel);
    const width =
      Math.min(panel.x + panel.width, dropped.x + dropped.width) - Math.max(panel.x, dropped.x);
    const height = Math.min(panel.y + pH, dropped.y + droppedH) - Math.max(panel.y, dropped.y);
    return (
      width >= Math.min(panel.width, dropped.width) * 0.35 &&
      height >= Math.min(pH, droppedH) * 0.35
    );
  });
  const area = (panel: T) => {
    const pH = effectiveHeight(panel);
    return (
      Math.max(
        0,
        Math.min(panel.x + panel.width, dropped.x + dropped.width) - Math.max(panel.x, dropped.x),
      ) *
      Math.max(0, Math.min(panel.y + pH, dropped.y + droppedH) - Math.max(panel.y, dropped.y))
    );
  };
  targets.sort((a, b) => area(b) - area(a));
  const target = targets[0];

  if (!target) {
    const xs = [
      dropped.x,
      ordered[source].x,
      PADDING,
      ...others.flatMap((p) => [p.x - dropped.width - GAP, p.x + p.width + GAP]),
    ];
    const ys = [
      dropped.y,
      ordered[source].y,
      PADDING,
      ...others.flatMap((p) => [p.y - droppedH - GAP, p.y + effectiveHeight(p) + GAP]),
    ];
    let placed = ordered[source];
    let distance = Infinity;
    for (const x of xs) {
      for (const y of ys) {
        if (x < PADDING || y < PADDING) continue;
        const candidate = { ...dropped, x, y };
        const delta = (x - dropped.x) ** 2 + (y - dropped.y) ** 2;
        if (delta < distance && !others.some((p) => overlaps(p, candidate))) {
          placed = candidate;
          distance = delta;
        }
      }
    }
    return before.map((panel) => (panel.processId === dropped.processId ? placed : panel));
  }

  const destination = ordered.findIndex((panel) => panel.processId === target.processId);
  const slots = ordered.map(({ x, y }) => ({ x, y }));
  const [moving] = ordered.splice(source, 1);
  ordered.splice(destination, 0, moving);
  const proposed = ordered.map((panel, index) => ({ ...panel, ...slots[index] }));
  const anchor = proposed.find((panel) => panel.processId === moving.processId)!;
  const placed: T[] = [anchor];
  for (const panel of proposed) {
    if (panel.processId === moving.processId) continue;
    const next = { ...panel };
    for (let attempts = 0; attempts < placed.length; attempts++) {
      const collisions = placed.filter((other) => overlaps(next, other));
      if (!collisions.length) break;
      next.y = Math.max(...collisions.map((other) => other.y + effectiveHeight(other) + GAP));
    }
    placed.push(next);
  }
  return proposed.map((panel) => placed.find((item) => item.processId === panel.processId)!);
}
