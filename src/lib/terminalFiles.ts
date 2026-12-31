export const TERMINAL_PATHS_MIME = 'application/x-ronin-paths';

const SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;

export function quoteTerminalPaths(paths: string[]): string {
  if (paths.some((path) => /[\x00-\x1f\x7f]/.test(path))) {
    throw new Error('File paths with control characters cannot be pasted safely.');
  }
  return (
    paths
      .map((path) =>
        path.length > 0 && !path.startsWith('-') && SAFE_UNQUOTED_PATH_RE.test(path)
          ? path
          : "'" + path.replace(/'/g, "'\\''") + "'",
      )
      .join(' ') + ' '
  );
}

/**
 * Convert a Tauri native drag-drop position to CSS viewport coordinates.
 * Wry emits logical/CSS coordinates on macOS (AppKit points) and Linux (GTK),
 * and physical client pixels on Windows (Win32 ScreenToClient).
 */
export function dragDropClientPoint(
  position: { x: number; y: number },
  dpr: number,
  viewportWidth: number,
  viewportHeight: number,
  isWindows: boolean,
): { x: number; y: number } {
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const shouldScale =
    scale > 1 &&
    (isWindows || position.x > viewportWidth + 4 || position.y > viewportHeight + 4);
  return shouldScale
    ? { x: position.x / scale, y: position.y / scale }
    : { x: position.x, y: position.y };
}

type Transfer = Pick<DataTransfer, 'types' | 'getData'>;
const FILE_TYPES = [TERMINAL_PATHS_MIME, 'text/uri-list'];

export function hasTerminalFileData(transfer: Transfer): boolean {
  return Array.from(transfer.types).some((t) => FILE_TYPES.includes(t.toLowerCase()));
}

function safePaths(values: unknown[]): string[] {
  if (values.some((v) => typeof v === 'string' && /[\x00-\x1f\x7f]/.test(v))) return [];
  return [
    ...new Set(
      values.filter(
        (v): v is string => typeof v === 'string' && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(v),
      ),
    ),
  ];
}

export function terminalDropPaths(transfer: Transfer): string[] {
  try {
    const raw = transfer.getData(TERMINAL_PATHS_MIME);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return safePaths(parsed);
    }
  } catch {
    /* ignore */
  }
  const uris = transfer
    .getData('text/uri-list')
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      try {
        const u = new URL(line);
        if (u.protocol !== 'file:') return undefined;
        return decodeURIComponent(u.pathname);
      } catch {
        return undefined;
      }
    });
  return safePaths(uris);
}

export function shortenHome(path: string, homeDir: string): string {
  if (!homeDir || homeDir === '/') return path;
  const cleanHome = homeDir.replace(/\/$/, '');
  if (path === cleanHome) return '~';
  if (path.startsWith(cleanHome + '/')) return '~' + path.slice(cleanHome.length);
  return path;
}

export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed.split('/').pop() || trimmed || '/';
}

/** Match a Ronin lane to a live hook-backed agent status (preferring exact cwd, then agent name). */
export function matchLaneHookStatus<
  S extends { agent: string; cwd: string },
>(lane: { name: string; cwd: string }, statuses: readonly S[]): S | undefined {
  if (!statuses.length) return undefined;
  const norm = (p: string) => p.replace(/\/+$/, '');
  const laneCwd = norm(lane.cwd);
  const byCwd = statuses.find((s) => s.cwd && norm(s.cwd) === laneCwd);
  if (byCwd) return byCwd;

  const laneName = lane.name.trim().toLowerCase();
  const byName = statuses.find((s) => s.agent.trim().toLowerCase() === laneName);
  if (byName) return byName;

  const dirBase = baseName(laneCwd).toLowerCase();
  const stripped = dirBase.startsWith('agent-') ? dirBase.slice(6) : dirBase;
  return statuses.find((s) => s.agent.trim().toLowerCase() === stripped);
}
