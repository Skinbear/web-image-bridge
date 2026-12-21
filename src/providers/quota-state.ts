/**
 * Short-term memory of exhausted platforms: ~/.web-image-bridge/quota-state.json
 *   { "chatgpt": { "exceededAt": "2026-12-20T20:31:00.000Z", "retryHint": "约 1 小时 24 分钟后" } }
 * Shared by CLI and MCP processes. Losing or corrupting the file only costs one extra attempt.
 */
import path from 'node:path';
import { withFileLock } from '../utils/file-lock.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import type { ProviderName } from './types.js';

const log = createLogger('quota');

export interface QuotaEntry {
  exceededAt: string;
  /** Recovery time given by the site, e.g. "约 1 小时 24 分钟后" (relative to exceededAt). */
  retryHint?: string;
}

export type QuotaState = Partial<Record<ProviderName, QuotaEntry>>;

export interface QuotaStore {
  read(): QuotaState;
  mark(provider: ProviderName, entry: QuotaEntry): void | Promise<void>;
  clear(provider: ProviderName): void | Promise<void>;
}

export const QUOTA_STATE_FILE = path.join(APP_HOME, 'quota-state.json');

export class FileQuotaStore implements QuotaStore {
  constructor(private readonly file = QUOTA_STATE_FILE) {}

  read(): QuotaState {
    try {
      const state = readJson(this.file) as QuotaState;
      if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
      for (const p of Object.keys(state) as ProviderName[]) {
        const entry = state[p];
        if (typeof entry?.exceededAt !== 'string' || !Number.isFinite(Date.parse(entry.exceededAt))) delete state[p];
        else if (typeof entry.retryHint !== 'string') delete entry.retryHint;
      }
      return state;
    } catch {
      return {};
    }
  }

  // Different providers have different task locks, but update one shared JSON document.
  private async update(provider: ProviderName, entry?: QuotaEntry): Promise<void> {
    try {
      await withFileLock(this.file + '.lock', async () => {
        const state = this.read();
        if (entry) state[provider] = entry;
        else if (!state[provider]) return;
        else delete state[provider];
        writeJsonAtomic(this.file, state);
      }, 3000);
    } catch (e) {
      log.warn('could not save the quota state (ignored)', e);
    }
  }

  mark(provider: ProviderName, entry: QuotaEntry): Promise<void> {
    return this.update(provider, entry);
  }

  clear(provider: ProviderName): Promise<void> {
    return this.update(provider);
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
