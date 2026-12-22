/**
 * Work that can take longer than a client waits for one call (Claude Desktop gives up after about four
 * minutes). The same call again joins the work that is still running, or gets a result that nobody has
 * fetched yet, so nothing is made twice.
 */
type Report = (message: string) => void;

interface Entry<T> {
  started: number;
  work: Promise<T>;
  /** Of the newest call: an older one may have been given up. */
  report: Report;
}

export type LongResult<T> = { done: true; result: T } | { done: false; seconds: number };

const LATER = Symbol('later');

export class LongCalls<T> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    /** One call waits this long at most. */
    private readonly waitMs: number,
    /** Later than this the same words mean "once more". */
    private readonly keepMs = 10 * 60_000,
  ) {}

  async call(key: string, work: (report: Report) => Promise<T>, report: Report, signal?: AbortSignal): Promise<LongResult<T>> {
    let entry = this.entries.get(key);
    if (entry) entry.report = report;
    else {
      const added = { started: Date.now(), report } as Entry<T>;
      added.work = work((message) => added.report(message));
      const forget = () => void setTimeout(() => this.forget(key, added), this.keepMs).unref();
      added.work.then(forget, forget);
      this.entries.set(key, (entry = added));
    }
    let leave!: () => void;
    const later = new Promise<typeof LATER>((resolve) => (leave = () => resolve(LATER)));
    const timer = setTimeout(leave, this.waitMs);
    // A cancelled call must not take the result with it.
    if (signal?.aborted) leave();
    signal?.addEventListener('abort', leave, { once: true });
    try {
      const result = await Promise.race([entry.work, later]);
      if (result === LATER) return { done: false, seconds: Math.round((Date.now() - entry.started) / 1000) };
      this.forget(key, entry);
      return { done: true, result };
    } catch (e) {
      this.forget(key, entry);
      throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
    }
  }

  private forget(key: string, entry: Entry<T>): void {
    if (this.entries.get(key) === entry) this.entries.delete(key);
  }
}
