import type { AgentHookStatus } from '../types';

export type CacheFreshnessTier = 'hot' | 'warm' | 'cold';

export interface CacheFreshnessInfo {
  label: string;
  tier: CacheFreshnessTier;
  elapsedSec: number;
  title: string;
}

export function formatIdleAge(elapsedSec: number): string {
  const s = Math.max(0, Math.floor(elapsedSec));
  if (s < 60) return '<1m';
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours >= 24) {
    const days = Math.floor(totalHours / 24);
    return `${days}d`;
  }
  const remMin = totalMin % 60;
  if (totalHours >= 6 || remMin < 5) return `${totalHours}h`;
  return `${totalHours}h${remMin}m`;
}

/**
 * Estimate prompt-cache warmth from how long an agent has been idle since its last
 * completed turn. Returns null for agents that are off, actively working, waiting for
 * approval, or freshly launched without a completed turn.
 */
export function getCacheFreshness(
  hook: AgentHookStatus | undefined,
  nowSec: number,
): CacheFreshnessInfo | null {
  if (!hook || hook.state !== 'done') return null;
  const since = hook.updatedAt || hook.stateSince;
  if (!since || !Number.isFinite(since)) return null;

  const elapsedSec = Math.max(0, nowSec - since);
  const label = formatIdleAge(elapsedSec);
  const tool = (hook.tool || '').toLowerCase();

  let tier: CacheFreshnessTier;
  let guidance: string;

  if (tool === 'claude') {
    if (elapsedSec < 45 * 60) {
      tier = 'hot';
      guidance = 'Claude cache hot (<1h TTL)';
    } else if (elapsedSec < 60 * 60) {
      tier = 'warm';
      guidance = 'Claude cache expires at 1h';
    } else {
      tier = 'cold';
      guidance = 'Claude cache likely cold (>1h) — fresh session saves tokens';
    }
  } else if (tool === 'codex') {
    if (elapsedSec < 60 * 60) {
      tier = 'hot';
      guidance = 'Codex cache likely hot (<1h)';
    } else if (elapsedSec < 6 * 60 * 60) {
      tier = 'warm';
      guidance = 'Codex cache cooling (1–6h)';
    } else {
      tier = 'cold';
      guidance = 'Codex cache cold (6h+) — fresh session saves tokens';
    }
  } else {
    const toolName = tool === 'agy' ? 'Antigravity' : hook.tool || 'Agent';
    if (elapsedSec < 45 * 60) {
      tier = 'hot';
      guidance = `${toolName} recent activity — cache likely warm`;
    } else if (elapsedSec < 2 * 60 * 60) {
      tier = 'warm';
      guidance = `${toolName} idle 45m+ — implicit cache may have cooled`;
    } else {
      tier = 'cold';
      guidance = `${toolName} idle 2h+ — implicit cache likely cold`;
    }
  }

  return {
    label,
    tier,
    elapsedSec,
    title: `Idle ${label} since last turn · ${guidance}`,
  };
}
