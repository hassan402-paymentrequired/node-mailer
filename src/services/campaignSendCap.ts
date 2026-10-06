import { DeliveryDeferredError } from '../utils/deliveryErrors';

const WINDOW_MS = 60_000;
const DEFAULT_GLOBAL_PER_MINUTE = 120;
const DEFAULT_WORKSPACE_PER_MINUTE = 20;

const globalStamps: number[] = [];
const workspaceStamps = new Map<string, number[]>();

function readLimit(name: string, fallback: number): number {
  const raw = process.env[name];

  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return Math.floor(parsed);
}

function prune(stamps: number[], now: number): number[] {
  const cutoff = now - WINDOW_MS;

  return stamps.filter((stamp) => stamp > cutoff);
}

export function resetCampaignSendCaps(): void {
  globalStamps.length = 0;
  workspaceStamps.clear();
}

/**
 * Sliding-window cap for campaign/bulk sends only. A limit of 0 disables that cap.
 * Counts live in this process. Phase 0 assumes a single node-mailer process
 * (`npm start` / one Node): CAMPAIGN_GLOBAL_SENDS_PER_MINUTE is that process's
 * budget, not a cluster total. Before running more than one instance, move
 * these caps to a shared store (for example Redis). Otherwise 120/minute
 * becomes 120 per process. Over-cap sends are deferred and do not occupy
 * transactional capacity.
 */
export function assertCampaignSendCapacity(workspaceId: string | null, recipientCount: number): void {
  const count = Math.max(0, Math.floor(recipientCount));

  if (count === 0) {
    return;
  }

  const globalLimit = readLimit('CAMPAIGN_GLOBAL_SENDS_PER_MINUTE', DEFAULT_GLOBAL_PER_MINUTE);
  const workspaceLimit = readLimit('CAMPAIGN_WORKSPACE_SENDS_PER_MINUTE', DEFAULT_WORKSPACE_PER_MINUTE);
  const now = Date.now();
  const global = prune(globalStamps, now);
  const workspaceKey = workspaceId || '__unscoped__';
  const workspace = prune(workspaceStamps.get(workspaceKey) ?? [], now);

  globalStamps.length = 0;
  globalStamps.push(...global);

  if (globalLimit > 0 && global.length + count > globalLimit) {
    throw new DeliveryDeferredError(
      `Campaign global send cap reached (${globalLimit}/minute). Retry later; transactional mail is not capped by this limit.`,
    );
  }

  if (workspaceLimit > 0 && workspace.length + count > workspaceLimit) {
    throw new DeliveryDeferredError(
      `Campaign workspace send cap reached (${workspaceLimit}/minute) for workspace ${workspaceKey}. Retry later; transactional mail is not capped by this limit.`,
    );
  }

  const reserved = Array.from({ length: count }, () => now);
  globalStamps.push(...reserved);
  workspaceStamps.set(workspaceKey, [...workspace, ...reserved]);
}
