/**
 * Short-term memory of exhausted platforms: ~/.web-image-bridge/quota-state.json
 *   { "chatgpt": { "exceededAt": "2026-12-20T20:31:00.000Z", "retryHint": "约 1 小时 24 分钟后" }, "flow-video": { … } }
 * Pictures and videos have limits of their own. Shared by CLI and MCP processes. Losing or corrupting the file only
 * costs one extra attempt.
 */
import path from 'node:path';
import { withFileLock } from '../utils/file-lock.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import type { MediaKind, ProviderName } from './types.js';

const log = createLogger('quota');

export interface QuotaEntry {
  exceededAt: string;
  /** Recovery time given by the site, e.g. "约 1 小时 24 分钟后" (relative to exceededAt). */
  retryHint?: string;
}

/** Pictures have the bare name: versions up to 0.11 share the file, and know nothing else. */
export type QuotaKey = ProviderName | `${ProviderName}-video`;
export const quotaKey = (provider: ProviderName, kind: MediaKind = 'image'): QuotaKey => (kind === 'video' ? `${provider}-video` : provider);

export type QuotaState = Partial<Record<QuotaKey, QuotaEntry>>;

export interface QuotaStore {
  read(): QuotaState;
  mark(key: QuotaKey, entry: QuotaEntry): void | Promise<void>;
  clear(key: QuotaKey): void | Promise<void>;
}

export const QUOTA_STATE_FILE = path.join(APP_HOME, 'quota-state.json');

export class FileQuotaStore implements QuotaStore {
  constructor(private readonly file = QUOTA_STATE_FILE) {}

  read(): QuotaState {
    try {
      const state = readJson(this.file) as QuotaState;
      if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
      for (const key of Object.keys(state) as QuotaKey[]) {
        const entry = state[key];
        if (typeof entry?.exceededAt !== 'string' || !Number.isFinite(Date.parse(entry.exceededAt))) delete state[key];
        else if (typeof entry.retryHint !== 'string') delete entry.retryHint;
      }
      return state;
    } catch {
      return {};
    }
  }

  // Different providers have different task locks, but update one shared JSON document.
  private async update(key: QuotaKey, entry?: QuotaEntry): Promise<void> {
    try {
      await withFileLock(this.file + '.lock', async () => {
        const state = this.read();
        if (entry) state[key] = entry;
        else if (!state[key]) return;
        else delete state[key];
        writeJsonAtomic(this.file, state);
      }, 3000);
    } catch (e) {
      log.warn('could not save the quota state (ignored)', e);
    }
  }

  mark(key: QuotaKey, entry: QuotaEntry): Promise<void> {
    return this.update(key, entry);
  }

  clear(key: QuotaKey): Promise<void> {
    return this.update(key);
  }
}

/** QUOTA_COOLDOWN_MINUTES, default 20; 0 turns the cooldown off. */
export function cooldownMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.QUOTA_COOLDOWN_MINUTES?.trim();
  const n = raw ? Number(raw) : NaN;
  const duration = n * 60_000;
  return Number.isFinite(duration) && duration >= 0 ? duration : 20 * 60_000;
}

/** Milliseconds of cooldown left (0 = usable). A timestamp in the future (clock change) does not count. */
export function cooldownLeft(entry: QuotaEntry | undefined, now: number, cooldown: number): number {
  if (!entry) return 0;
  const age = now - Date.parse(entry.exceededAt);
  return !Number.isFinite(age) || age < 0 ? 0 : Math.max(0, cooldown - age);
}
