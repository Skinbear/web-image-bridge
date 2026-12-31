/** A rejection by Flow stops new submissions from every client, for a minute. Nobody has to lift that, and its end sends
 * nothing: whether the site has relented shows when the user asks for something new.
 * Keep it apart from the best-effort project/credits cache and from login and quota changes. */
import path from 'node:path';
import { withFileLock } from '../utils/file-lock.js';
import { InvalidInputError } from '../utils/input.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { FLOW_PAUSE_MINUTES, ProviderError } from './types.js';

const log = createLogger('flow');
const PAUSE_MS = FLOW_PAUSE_MINUTES * 60_000;
/** The last pause. Requests from before its end are never sent. `Infinity`: the record is damaged, only the user can end it. */
type State = { pausedAt: string; endsAt: number };
const NONE: State = { pausedAt: '', endsAt: 0 };
const pauseFrom = (pausedAt: string): State => ({ pausedAt, endsAt: Date.parse(pausedAt) + PAUSE_MS });

export class FlowPause {
  /** Keep this process stopped even if the disk cannot be written. */
  private unsaved?: State;

  constructor(readonly file = path.join(APP_HOME, 'flow-pause.json'), private readonly now = Date.now) {}

  private saved(): State {
    try {
      const { pausedAt, resumedAt } = readJson(this.file) as { pausedAt?: string; resumedAt?: number };
      // Only pass timestamps the studio can send back for confirmation.
      if (typeof pausedAt === 'string' && new Date(pausedAt).toISOString() === pausedAt) return pauseFrom(pausedAt);
      if (pausedAt === undefined && Number.isSafeInteger(resumedAt)) return { pausedAt: '', endsAt: resumedAt! };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return NONE;
    }
    // A damaged record must not silently enable generation. The user can still explicitly resume.
    return { pausedAt: 'unknown', endsAt: Infinity };
  }

  private read(): State {
    const saved = this.saved();
    const last = this.unsaved && this.unsaved.endsAt >= saved.endsAt ? this.unsaved : saved;
    // Later than any pause can end: the clock has been set back.
    return last.endsAt !== Infinity && last.endsAt > this.now() + PAUSE_MS ? NONE : last;
  }

  /** The pause that is going on. Without `resumesAt` it has no end. */
  get current(): { pausedAt: string; resumesAt?: string } | undefined {
    const { pausedAt, endsAt } = this.read();
    if (this.now() >= endsAt) return undefined;
    return { pausedAt, ...(endsAt === Infinity ? {} : { resumesAt: new Date(endsAt).toISOString() }) };
  }

  get pausedAt(): string | undefined {
    return this.current?.pausedAt;
  }

  get resumesAt(): string | undefined {
    return this.current?.resumesAt;
  }

  /** Check again under the submit lock. The end of a pause only authorizes NEW requests, never old queue entries. */
  check(requestedAt: number): void {
    if (Math.min(this.now(), requestedAt) < this.read().endsAt) {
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
    const state = pauseFrom(new Date(this.now()).toISOString());
    this.unsaved = state;
    try {
      await withFileLock(this.file + '.lock', async () => {
        writeJsonAtomic(this.file, { pausedAt: state.pausedAt }, undefined, true);
        if (this.unsaved === state) this.unsaved = undefined;
      });
    } catch (e) {
      log.error('could not save the Flow pause for other processes', e);
    }
  }

  /** Before its end, by the user only. The studio confirms the particular pause it showed: a stale window cannot clear a newer one. */
  resume(expected?: string): Promise<boolean> {
    return withFileLock(this.file + '.lock', async () => {
      const { pausedAt } = this;
      if (!pausedAt) return false;
      if (expected !== undefined && expected !== pausedAt) throw new InvalidInputError('Flow 又报告了异常活动。请重新查看渠道状态，暂时不要恢复提交。');
      writeJsonAtomic(this.file, { resumedAt: this.now() }, undefined, true);
      this.unsaved = undefined;
      return true;
    });
  }
}

export const flowPause = new FlowPause();
