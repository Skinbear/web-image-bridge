/**
 * Work that takes longer than a client waits for one call (some give up after a minute). A call only waits for a while,
 * and the work goes on. The same call again, or one with its id, joins it or gets a result that nobody has fetched yet, so
 * nothing is made twice.
 */
import { CancelledError } from './cancel.js';
import { usedKey } from './input.js';

type Report = (message: string) => void;

/** What the work gets to know, and can tell about itself. */
export interface Task {
  /** Aborted by cancel(). */
  signal: AbortSignal;
  /** Another id under which it is found as well, one that outlives this process. Without one: back to its own. */
  alias(id?: string): void;
}

interface Entry<T> extends Task {
  /** The same for calls that want the same. */
  key: string;
  /** Under each of them it is found. The last one is given to the client. */
  ids: string[];
  id: string;
  /** Never made twice, not even after the result has been fetched. */
  once?: string;
  started: number;
  work: Promise<T>;
  stop: AbortController;
  /** Of the newest call: an older one may have been given up. Without one nobody waits. */
  report?: Report;
  /** Somebody has the result: an equal call now wants another one. */
  fetched?: boolean;
}

export type LongResult<T> = { done: true; result: T } | { done: false; seconds: number; id: string };

const LATER = Symbol('later');

export class LongCalls<T> {
  /** For as long as this process lives. Only what is known about the files, never their bytes. */
  private readonly entries = new Set<Entry<T>>();
  private count = 0;

  /**
   * `newId` makes the ids that clients get. With `keepMs` equal calls at the same time want a result each: a call only joins
   * what nobody waits for any more, because the client gave up. A result is kept for it that long, a failure not at all.
   */
  constructor(private readonly waitMs: number, private readonly newId: () => string = () => `task${++this.count}`, private readonly keepMs?: number) {}

  async call(
    key: string, work: (report: Report, task: Task) => Promise<T>, report: Report, signal?: AbortSignal, { waitMs, once }: { waitMs?: number; once?: string } = {},
  ): Promise<LongResult<T>> {
    let entry = this.find((e) => e.key === key && (!e.fetched || !!e.once) && !(this.keepMs && e.report));
    if (!entry) {
      signal?.throwIfAborted();
      if (once && this.find((e) => e.once === once)) throw usedKey();
      const [id, stop] = [this.newId(), new AbortController()];
      const added = { key, ids: [id], id, once, started: Date.now(), report, stop, signal: stop.signal } as Entry<T>;
      added.alias = (other = id) => {
        added.id = other;
        added.ids.push(other);
      };
      added.work = work((message) => added.report?.(message), added);
      added.work.catch(() => undefined); // It is told to the next call, should nobody wait right now.
      const forget = () => this.entries.delete(added);
      if (this.keepMs) added.work.then(() => setTimeout(forget, this.keepMs).unref(), forget);
      this.entries.add((entry = added));
    }
    return this.wait(entry, report, signal, waitMs);
  }

  /** For a call that knows only the id. undefined: this process knows nothing about it. */
  join(id: string, report: Report, signal?: AbortSignal, waitMs?: number): Promise<LongResult<T>> | undefined {
    const entry = this.find((e) => e.ids.includes(id));
    return entry && this.wait(entry, report, signal, waitMs);
  }

  /** Stops it, and resolves once it has ended. `result`: it was faster. undefined: this process knows nothing about it. */
  async cancel(id: string): Promise<{ id: string; result?: T } | undefined> {
    const entry = this.find((e) => e.ids.includes(id));
    if (!entry) return undefined;
    entry.stop.abort(new CancelledError());
    try {
      const result = await entry.work;
      entry.fetched = true;
      return { id: entry.id, result };
    } catch (e) {
      this.entries.delete(entry);
      if (!(e instanceof CancelledError)) throw e;
      return { id: entry.id };
    }
  }

  private find(wanted: (entry: Entry<T>) => boolean): Entry<T> | undefined {
    return [...this.entries].find(wanted);
  }

  private async wait(entry: Entry<T>, report: Report, signal?: AbortSignal, waitMs = this.waitMs): Promise<LongResult<T>> {
    const unfinished = () => ({ done: false as const, id: entry.id, seconds: Math.round((Date.now() - entry.started) / 1000) });
    if (signal?.aborted) return unfinished();
    entry.report = report;
    const gone = () => {
      if (entry.report === report) entry.report = undefined;
    };
    let leave!: () => void;
    const later = new Promise<typeof LATER>((resolve) => {
      leave = () => {
        gone();
        resolve(LATER);
      };
    });
    const timer = setTimeout(leave, waitMs);
    // A cancelled call must not take the result with it.
    signal?.addEventListener('abort', leave, { once: true });
    try {
      const result = await Promise.race([entry.work, later]);
      if (result === LATER || signal?.aborted) return unfinished();
      entry.fetched = true;
      return { done: true, result };
    } catch (e) {
      // Whoever comes next has to try again, or to look elsewhere: an alias still means something there.
      if (!signal?.aborted) this.entries.delete(entry);
      throw e;
    } finally {
      gone();
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
    }
  }
}
