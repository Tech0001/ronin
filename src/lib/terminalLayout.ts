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
const MIN_GRAVITY_WIDTH = 220;

/** Horizontal overhang tolerance (px) when pulling a pane upward between neighbors. */
export const GRAVITY_GRACE = 24;

/** Magnetic edge-snapping distance (px) while dragging or resizing panes. */
export const EDGE_SNAP_THRESHOLD = 10;

export interface SnapGuides {
  x: number | null;
  y: number | null;
}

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

/**
 * Settle one panel as far upward as possible without overlapping already-placed panels above it.
 * Preserves intentional size mismatches (panes overhanging a neighbor by > `grace` stay below it),
 * while allowing a small horizontal nudge/trim (<= `grace`) so a slightly hand-misaligned pane
 * can still slip cleanly upward into an open slot between neighbors.
 */
function settlePanelUpward<T extends TerminalPanel>(
  panel: T,
  placed: T[],
  grace: number,
): T {
  const pH = effectiveHeight(panel);
  const origLeft = panel.x;
  const origRight = panel.x + panel.width;
  const origWidth = panel.width;
  const minWidth = Math.min(MIN_GRAVITY_WIDTH, origWidth);

  const candidateYs = new Set<number>();
  if (PADDING < panel.y) candidateYs.add(PADDING);
  for (const other of placed) {
    const below = other.y + effectiveHeight(other) + GAP;
    if (below >= PADDING && below < panel.y) {
      candidateYs.add(below);
    }
  }
  const sortedYs = [...candidateYs].sort((a, b) => a - b);

  for (const y of sortedYs) {
    const vertBlockers = placed.filter(
      (other) => y < other.y + effectiveHeight(other) + GAP && other.y < y + pH + GAP,
    );

    let minAllowedLeft = PADDING;
    let maxAllowedRight = Infinity;
    let hardBlocked = false;

    for (const other of vertBlockers) {
      const ox1 = other.x;
      const ox2 = other.x + other.width;
      if (origLeft < ox2 + GAP && ox1 < origRight + GAP) {
        const leftOverhang = ox2 + GAP - origLeft;
        const rightOverhang = origRight - (ox1 - GAP);
        if (leftOverhang <= rightOverhang) {
          if (leftOverhang <= grace) {
            minAllowedLeft = Math.max(minAllowedLeft, ox2 + GAP);
          } else {
            hardBlocked = true;
            break;
          }
        } else if (rightOverhang <= grace) {
          maxAllowedRight = Math.min(maxAllowedRight, ox1 - GAP);
        } else {
          hardBlocked = true;
          break;
        }
      }
    }

    if (hardBlocked) continue;

    let newLeft = origLeft;
    let newWidth = origWidth;

    if (newLeft < minAllowedLeft) {
      newLeft = minAllowedLeft;
      if (newLeft + newWidth > maxAllowedRight) {
        newWidth = maxAllowedRight - newLeft;
      }
    }

    if (newLeft + newWidth > maxAllowedRight) {
      const excess = newLeft + newWidth - maxAllowedRight;
      const canShiftLeft = Math.min(excess, Math.max(0, newLeft - minAllowedLeft));
      newLeft -= canShiftLeft;
      newWidth -= excess - canShiftLeft;
    }

    const totalTrim = origWidth - newWidth;
    const totalShift = Math.abs(newLeft - origLeft);
    if (
      newWidth < minWidth ||
      totalTrim < 0 ||
      totalTrim > grace ||
      totalShift > grace
    ) {
      continue;
    }

    const candidate = { ...panel, x: newLeft, y, width: newWidth };
    if (!placed.some((other) => overlaps(candidate, other))) {
      return candidate;
    }
  }

  return panel;
}

/** Pull panels upward into vacated space in top-to-bottom order without forcing uniform sizes. */
export function applyUpwardGravity<T extends TerminalPanel>(
  panels: T[],
  grace = GRAVITY_GRACE,
): T[] {
  if (panels.length <= 1) return panels;
  const ordered = [...panels].sort((a, b) => a.y - b.y || a.x - b.x);
  const placed: T[] = [];
  for (const panel of ordered) {
    placed.push(settlePanelUpward(panel, placed, grace));
  }
  const byId = new Map(placed.map((p) => [p.processId, p]));
  return panels.map((p) => byId.get(p.processId) ?? p);
}

/** Push overlapping panels downward when a collapsed panel expands back to its full height. */
export function expandPanelWithPushDown<T extends TerminalPanel>(
  panels: T[],
  expandedId: number,
): T[] {
  const anchor = panels.find((p) => p.processId === expandedId);
  if (!anchor) return panels;

  const others = panels
    .filter((p) => p.processId !== expandedId)
    .sort((a, b) => a.y - b.y || a.x - b.x);

  // Panels above the expanded anchor stay fixed; panels colliding with it or pushed panels cascade down.
  const placed: T[] = [anchor];
  for (const panel of others) {
    const next = { ...panel };
    for (let attempts = 0; attempts < placed.length; attempts++) {
      const collisions = placed.filter((other) => overlaps(next, other));
      if (!collisions.length) break;
      next.y = Math.max(...collisions.map((other) => other.y + effectiveHeight(other) + GAP));
    }
    placed.push(next);
  }
  const byId = new Map(placed.map((p) => [p.processId, p]));
  return panels.map((p) => byId.get(p.processId) ?? p);
}

/** Toggle a panel's collapsed state and apply top-gravity (on collapse) or push-down (on expand). */
export function toggleCollapseWithGravity<T extends TerminalPanel>(
  panels: T[],
  targetId: number,
  nextCollapsed: boolean,
  grace = GRAVITY_GRACE,
): T[] {
  const toggled = panels.map((p) =>
    p.processId === targetId ? { ...p, collapsed: nextCollapsed } : p,
  );
  return nextCollapsed
    ? applyUpwardGravity(toggled, grace)
    : expandPanelWithPushDown(toggled, targetId);
}

/**
 * Expand a collapsed panel while collapsing the closest expanded panel sharing its column
 * (>= 50% horizontal overlap of the narrower pane), then settle vertically with zero overlap.
 */
export function swapCollapsedInColumn<T extends TerminalPanel>(
  panels: T[],
  targetId: number,
  grace = GRAVITY_GRACE,
): T[] {
  const target = panels.find((p) => p.processId === targetId);
  if (!target || !target.collapsed) return panels;

  const tLeft = target.x;
  const tRight = target.x + target.width;
  const peers = panels
    .filter((p) => {
      if (p.processId === targetId || p.collapsed) return false;
      const overlap = Math.min(tRight, p.x + p.width) - Math.max(tLeft, p.x);
      return overlap >= Math.min(target.width, p.width) * 0.5;
    })
    .sort((a, b) => {
      const aBelow = a.y >= target.y ? 0 : 1;
      const bBelow = b.y >= target.y ? 0 : 1;
      if (aBelow !== bBelow) return aBelow - bBelow;
      return Math.abs(a.y - target.y) - Math.abs(b.y - target.y);
    });

  const peer = peers[0];
  if (!peer) {
    return toggleCollapseWithGravity(panels, targetId, false, grace);
  }

  const swapped = panels.map((p) => {
    if (p.processId === targetId) return { ...p, collapsed: false };
    if (p.processId === peer.processId) return { ...p, collapsed: true };
    return p;
  });

  // If the collapsed peer was above target, pull target upward first so it rises into the slot;
  // otherwise push the newly-collapsed peer (and anything below) cleanly down from target.
  if (peer.y < target.y) {
    const risen = applyUpwardGravity(swapped, grace);
    return expandPanelWithPushDown(risen, targetId);
  }
  const pushed = expandPanelWithPushDown(swapped, targetId);
  return applyUpwardGravity(pushed, grace);
}

/** Magnetic edge-snapping for resizing a pane's right and bottom edges against sibling panes. */
export function snapResizePanel<T extends TerminalPanel>(
  original: T,
  rawWidth: number,
  rawHeight: number,
  others: T[],
  options?: {
    snap?: boolean;
    minWidth?: number;
    minHeight?: number;
    threshold?: number;
  },
): { panel: T; guides: SnapGuides } {
  const minW = options?.minWidth ?? 300;
  const minH = options?.minHeight ?? 220;
  const threshold = options?.threshold ?? EDGE_SNAP_THRESHOLD;
  const doSnap = options?.snap !== false;

  let width = Math.max(minW, rawWidth);
  let height = Math.max(minH, rawHeight);
  let guideX: number | null = null;
  let guideY: number | null = null;

  if (doSnap) {
    const right = original.x + width;
    let bestRightDist = threshold + 1;
    let bestWidth = width;

    for (const other of others) {
      const targets: Array<{ edge: number; guide: number }> = [
        { edge: other.x + other.width, guide: other.x + other.width },
        { edge: other.x - GAP, guide: other.x },
      ];
      for (const t of targets) {
        const dist = Math.abs(t.edge - right);
        const candidateW = t.edge - original.x;
        if (dist <= threshold && dist < bestRightDist && candidateW >= minW) {
          bestRightDist = dist;
          bestWidth = candidateW;
          guideX = t.guide;
        }
      }
    }
    width = bestWidth;

    const bottom = original.y + height;
    let bestBottomDist = threshold + 1;
    let bestHeight = height;

    for (const other of others) {
      const otherBottom = other.y + effectiveHeight(other);
      const targets: Array<{ edge: number; guide: number }> = [
        { edge: otherBottom, guide: otherBottom },
        { edge: other.y - GAP, guide: other.y },
      ];
      for (const t of targets) {
        const dist = Math.abs(t.edge - bottom);
        const candidateH = t.edge - original.y;
        if (dist <= threshold && dist < bestBottomDist && candidateH >= minH) {
          bestBottomDist = dist;
          bestHeight = candidateH;
          guideY = t.guide;
        }
      }
    }
    height = bestHeight;
  }

  // Clamp so resizing never overlaps adjacent neighbors to the right or below.
  const origRight = original.x + original.width;
  const origBottom = original.y + effectiveHeight(original);
  for (const other of others) {
    const otherBottom = other.y + effectiveHeight(other);
    if (other.x >= origRight && original.y < otherBottom && original.y + height > other.y) {
      const maxW = other.x - original.x - GAP;
      if (width > maxW) {
        width = maxW;
        if (guideX !== null && Math.abs(original.x + width - (other.x - GAP)) > 1) {
          guideX = null;
        }
      }
    }
    if (other.y >= origBottom && original.x < other.x + other.width && original.x + width > other.x) {
      const maxH = other.y - original.y - GAP;
      if (height > maxH) {
        height = maxH;
        if (guideY !== null && Math.abs(original.y + height - (other.y - GAP)) > 1) {
          guideY = null;
        }
      }
    }
  }

  return {
    panel: { ...original, width, height },
    guides: { x: guideX, y: guideY },
  };
}

/** Magnetic edge-snapping while moving a pane on the canvas. */
export function snapMovePanel<T extends TerminalPanel>(
  original: T,
  rawX: number,
  rawY: number,
  others: T[],
  options?: {
    snap?: boolean;
    threshold?: number;
  },
): { panel: T; guides: SnapGuides } {
  const threshold = options?.threshold ?? EDGE_SNAP_THRESHOLD;
  const doSnap = options?.snap !== false;
  let x = Math.max(PADDING, rawX);
  let y = Math.max(PADDING, rawY);
  let guideX: number | null = null;
  let guideY: number | null = null;

  if (doSnap) {
    let bestXDist = threshold + 1;
    let bestX = x;

    if (Math.abs(PADDING - x) <= threshold && Math.abs(PADDING - x) < bestXDist) {
      bestXDist = Math.abs(PADDING - x);
      bestX = PADDING;
      guideX = PADDING;
    }

    for (const other of others) {
      const candidates: Array<{ nextX: number; guide: number }> = [
        { nextX: other.x, guide: other.x },
        { nextX: other.x + other.width + GAP, guide: other.x + other.width },
        { nextX: other.x + other.width - original.width, guide: other.x + other.width },
        { nextX: other.x - GAP - original.width, guide: other.x },
      ];
      for (const c of candidates) {
        if (c.nextX < PADDING) continue;
        const dist = Math.abs(c.nextX - x);
        if (dist <= threshold && dist < bestXDist) {
          bestXDist = dist;
          bestX = c.nextX;
          guideX = c.guide;
        }
      }
    }
    x = bestX;

    let bestYDist = threshold + 1;
    let bestY = y;

    if (Math.abs(PADDING - y) <= threshold && Math.abs(PADDING - y) < bestYDist) {
      bestYDist = Math.abs(PADDING - y);
      bestY = PADDING;
      guideY = PADDING;
    }

    for (const other of others) {
      const otherBottom = other.y + effectiveHeight(other);
      const candidates: Array<{ nextY: number; guide: number }> = [
        { nextY: other.y, guide: other.y },
        { nextY: otherBottom + GAP, guide: otherBottom },
      ];
      for (const c of candidates) {
        if (c.nextY < PADDING) continue;
        const dist = Math.abs(c.nextY - y);
        if (dist <= threshold && dist < bestYDist) {
          bestYDist = dist;
          bestY = c.nextY;
          guideY = c.guide;
        }
      }
    }
    y = bestY;
  }

  return {
    panel: { ...original, x, y },
    guides: { x: guideX, y: guideY },
  };
}
