/** A rejection by Flow stops new submissions from every client. Unlike quota, it has no known expiry.
 * Keep it apart from the best-effort project/credits cache and from login and quota changes. */
import path from 'node:path';
import { withFileLock } from '../utils/file-lock.js';
import { InvalidInputError } from '../utils/input.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { ProviderError } from './types.js';

const log = createLogger('flow');
type State = { pausedAt?: string; resumedAt?: number };

export class FlowPause {
  /** Keep this process stopped even if the disk cannot be written. */
  private unsaved?: string;

  constructor(readonly file = path.join(APP_HOME, 'flow-pause.json')) {}

  private read(): State {
    if (this.unsaved) return { pausedAt: this.unsaved };
    try {
      const state = readJson(this.file) as State;
      // Only pass timestamps the studio can send back for confirmation.
      if (typeof state?.pausedAt === 'string' && new Date(state.pausedAt).toISOString() === state.pausedAt) return { pausedAt: state.pausedAt };
      if (state?.pausedAt === undefined && Number.isSafeInteger(state?.resumedAt)) return { resumedAt: state.resumedAt };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    }
    // A damaged record must not silently enable generation. The user can still explicitly resume.
    return { pausedAt: 'unknown' };
  }

  get pausedAt(): string | undefined {
    return this.read().pausedAt;
  }

  /** Check again under the submit lock. A manual resume only authorizes NEW requests, never old queue entries. */
  check(requestedAt: number): void {
    const { pausedAt, resumedAt } = this.read();
    if (pausedAt || (resumedAt !== undefined && requestedAt < resumedAt)) {
      throw Object.assign(new ProviderError('FLOW_PAUSED', 'flow: stopped locally after unusual activity, nothing submitted'), { charged: 'no' as const });
    }
  }

  /** Runs inside the submit lock, including preparation (uploads and price quotes). */
  async guard<T>(requestedAt: number, work: () => Promise<T>): Promise<T> {
    this.check(requestedAt);
    try {
      return await work();
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'RECAPTCHA_UNUSUAL_ACTIVITY') await this.pause();
      throw e;
    }
  }

  /** Record the site response before giving the next task the submit lock. Never replace its original charge evidence. */
  async pause(): Promise<void> {
    const pausedAt = new Date().toISOString();
    this.unsaved = pausedAt;
    try {
      await withFileLock(this.file + '.lock', async () => {
        writeJsonAtomic(this.file, { pausedAt }, undefined, true);
        if (this.unsaved === pausedAt) this.unsaved = undefined;
      });
    } catch (e) {
      log.error('could not save the Flow pause for other processes', e);
    }
  }

  /** The studio confirms the particular pause it showed. A stale window cannot clear a newer one. */
  resume(expected?: string): Promise<boolean> {
    return withFileLock(this.file + '.lock', async () => {
      const { pausedAt } = this;
      if (!pausedAt) return false;
      if (expected !== undefined && expected !== pausedAt) throw new InvalidInputError('Flow 又报告了异常活动。请重新查看渠道状态，暂时不要恢复提交。');
      writeJsonAtomic(this.file, { resumedAt: Date.now() }, undefined, true);
      this.unsaved = undefined;
      return true;
    });
  }
}

export const flowPause = new FlowPause();
