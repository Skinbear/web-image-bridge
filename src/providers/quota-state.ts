/**
 * Short-term memory of exhausted platforms: ~/.web-image-bridge/quota-state.json
 *   { "chatgpt": { "exceededAt": "2026-12-20T20:31:00.000Z", "retryHint": "约 1 小时 24 分钟后" } }
 * Shared by CLI and MCP processes. Losing or corrupting the file only costs one extra attempt.
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_HOME, createLogger } from '../utils/logger.js';
import type { ProviderName } from './base.js';

const log = createLogger('quota');

export interface QuotaEntry {
  exceededAt: string;
  /** Recovery time given by the site, e.g. "约 1 小时 24 分钟后" (relative to exceededAt). */
  retryHint?: string;
}

export interface QuotaStore {
  get(provider: ProviderName): QuotaEntry | undefined;
  mark(provider: ProviderName, entry: QuotaEntry): void;
  clear(provider: ProviderName): void;
}

export const QUOTA_STATE_FILE = path.join(APP_HOME, 'quota-state.json');

export class FileQuotaStore implements QuotaStore {
  constructor(private readonly file = QUOTA_STATE_FILE) {}

  private read(): Partial<Record<ProviderName, QuotaEntry>> {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf-8').replace(/^\uFEFF/, ''));
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }

  private write(state: Partial<Record<ProviderName, QuotaEntry>>): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      log.warn('could not save the quota state (ignored)', e);
    }
  }

  get(provider: ProviderName): QuotaEntry | undefined {
    const e = this.read()[provider];
    return e && !Number.isNaN(Date.parse(e.exceededAt)) ? e : undefined;
  }

  mark(provider: ProviderName, entry: QuotaEntry): void {
    this.write({ ...this.read(), [provider]: entry });
  }

  clear(provider: ProviderName): void {
    const state = this.read();
    if (!(provider in state)) return;
    delete state[provider];
    this.write(state);
  }
}

/** QUOTA_COOLDOWN_MINUTES, default 20; 0 turns the cooldown off. */
export function cooldownMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.QUOTA_COOLDOWN_MINUTES?.trim();
  const n = raw ? Number(raw) : NaN;
  return (Number.isFinite(n) && n >= 0 ? n : 20) * 60_000;
}

/** Milliseconds of cooldown left (0 = usable). A timestamp in the future (clock change) does not count. */
export function cooldownLeft(entry: QuotaEntry | undefined, now: number, cooldown: number): number {
  if (!entry) return 0;
  const age = now - Date.parse(entry.exceededAt);
  return age < 0 ? 0 : Math.max(0, cooldown - age);
}
