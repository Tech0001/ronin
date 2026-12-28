// CSI-u preserves Shift+Enter as a distinct key for terminal applications.
export const SHIFT_ENTER_SEQUENCE = '\x1b[13;2u';
export const ESCAPE_SEQUENCE = '\x1b';

export type TerminalShortcutAction =
  | 'interrupt'
  | 'copy'
  | 'paste'
  | 'shiftEnter'
  | 'escape'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'find'
  | 'paneNav';

export function terminalShortcut(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & {
    isComposing?: boolean;
  },
  mac: boolean,
): TerminalShortcutAction | null {
  const key = event.key.toLowerCase();
  if (event.ctrlKey && event.altKey && !event.metaKey && !event.shiftKey) {
    if (key === 'f') return 'find';
    if (
      key === 'm' ||
      key === 'c' ||
      key === 'r' ||
      key === 'arrowleft' ||
      key === 'arrowright' ||
      key === 'arrowup' ||
      key === 'arrowdown' ||
      /^[1-9]$/.test(key)
    ) {
      return 'paneNav';
    }
  }
  if (event.altKey) return null;
  if (key === 'escape' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.isComposing) {
    return 'escape';
  }
  if (key === 'enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.isComposing) {
    return 'shiftEnter';
  }
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && key === 'c') return 'interrupt';
  const zoomMod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (zoomMod && (key === '=' || key === '+')) return 'zoomIn';
  if (zoomMod && !event.shiftKey && key === '-') return 'zoomOut';
  if (zoomMod && !event.shiftKey && key === '0') return 'zoomReset';
  const clipboard = mac
    ? event.metaKey && !event.ctrlKey && !event.shiftKey
    : event.ctrlKey && event.shiftKey && !event.metaKey;
  if (clipboard && key === 'c') return 'copy';
  if (clipboard && key === 'v') return 'paste';
  return null;
}

const MAX_OSC52_BASE64_LEN = 4 * 1024 * 1024;

/** Decode a write-only OSC 52 clipboard payload (`<target>;<base64>`). Returns null for queries (`?`) or invalid data. */
export function decodeOsc52Clipboard(payload: string): string | null {
  const sep = payload.indexOf(';');
  if (sep < 0) return null;
  const b64 = payload.slice(sep + 1).trim();
  if (!b64 || b64 === '?' || b64.length > MAX_OSC52_BASE64_LEN) return null;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}
