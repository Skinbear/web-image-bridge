/**
 * Videos that cost credits (Google Flow), one at a time, each in a page of its own:
 *
 *   queued -> submitting (set the page up, read the price, send) -> running (the site makes it) -> done | failed | canceled
 *
 * Whatever happens to this process or to the computer:
 *  - Nothing is sent without a price that the page has shown and the user allows (checkPrice).
 *  - Nothing is sent twice. "maybe" is on the disk before the click, and only a job that says "no" is ever sent.
 *  - Nothing that was sent is given up as long as it may still come. One can go back to its project (resume), which
 *    costs nothing. It is over when the site says that there is no video, or when its project no longer holds anything
 *    that could become one (Look.missing), long after it was sent.
 *
 * What the page looks like is the business of a driver, the adapter of the site. It decides nothing about sending.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { lockKeyFor, runExclusive, submitOf, videosOf, withSubmitLock } from '../browser/queue.js';
import { describeError } from '../errors.js';
import { checkPrice, flowBudget, isPrice, priceProblem } from '../providers/flow-rules.js';
import { jitter } from '../providers/locators.js';
import { ProviderError, type GenerateVideoOptions, type GenerateVideoResult, type ProviderName, type RunHooks } from '../providers/types.js';
import { newId } from '../studio/library.js';
import { CancelledError, cancellable } from '../utils/cancel.js';
import { InvalidInputError, usedKey } from '../utils/input.js';
import { createLogger } from '../utils/logger.js';
import { Mp4Saver, probeVideo } from '../utils/video.js';
import { isActive, isOpen, JobStore, type VideoJob } from './store.js';

const log = createLogger('video-jobs');

type Report = (message: string) => void;
type Hooks = Pick<RunHooks, 'onProgress' | 'signal' | 'requestedAt'>;

/** The page once everything is set, before anything is sent. */
export interface Prepared {
  projectUrl: string;
  /** undefined: the page does not say. */
  estimatedCredits?: number;
  /** What is in the project already. */
  baselineMediaKeys: string[];
  /** What the page has been set to: model, size, length. */
  notes?: string;
}

/** One look at the project of a job that has been sent. */
export interface Look {
  /** Finished videos of this job, by a key that stays the same when the page is opened again. */
  ready: string[];
  /** The site is still working on it. */
  busy: boolean;
  /** The whole project has been looked through, and nothing in it is this video, or could become it. */
  missing?: boolean;
  /** The site has given up: REFUSED for its rules, else NO_IMAGES. */
  failed?: ProviderError;
}

export interface VideoDriver {
  readonly provider: ProviderName;
  /** Opens the project, sets the options, hands over the files, reads the price. Sends nothing. Runs under the submit lock. */
  prepare(page: Page, request: Readonly<GenerateVideoOptions>, hooks: Hooks): Promise<Prepared>;
  /**
   * The click that costs credits. A ProviderError with `charged: 'no'` says that the site has turned the request down.
   * REFUSED or NO_IMAGES: it was taken, and there will be no video. After any other error nobody knows. Returns the ids
   * that the site has given to the videos, as far as it tells them.
   */
  send(page: Page): Promise<string[]>;
  /** Goes back to the project of a job that has been sent, in a new page. */
  open(page: Page, job: Readonly<VideoJob>): Promise<void>;
  look(page: Page, job: Readonly<VideoJob>): Promise<Look>;
  /** Keeps a copy of the page for whoever looks into a failure. Returns its folder. */
  copy?(page: Page, e: ProviderError): Promise<string | undefined>;
  /**
   * Ways to get the whole file of a video, the best first. The next one is tried when a file turns out not to be whole.
   * `spend` has to be called before a click that costs credits once more, and throws when it must not happen.
   */
  readonly downloads: readonly ((page: Page, key: string, job: Readonly<VideoJob>, spend: (credits: number) => void) => Promise<Buffer>)[];
}

export interface JobTimes {
  /** From sending to giving up the wait. */
  render: number;
  /** The least that somebody who comes back gets, however long ago it was sent. */
  look: number;
  poll: number;
  /** Between two videos that are sent: a robot would not wait. */
  gap: readonly [least: number, most: number];
  /** Playwright waits without end for a page that has stopped answering. */
  page: number;
  /** The same for a whole form, and for a download. */
  long: number;
}

const TIMES: JobTimes = { render: 900_000, look: 120_000, poll: 5000, gap: [10_000, 30_000], page: 120_000, long: 300_000 };
/** An equal request joins a video that was lost sight of. After this it is a new wish. */
const SAME_REQUEST_MS = 24 * 60 * 60_000;
/** One after the other, before anybody believes that a video is missing. */
const MISSING_LOOKS = 3;
const CANCEL_MS = 15_000;

export interface JobDeps {
  store: JobStore;
  driver: VideoDriver;
  /** Throws when the user does not want such videos any more. Asked before the page is set up, never for one that was sent. */
  allowed?: (requestedAt: number) => void;
  /** A page of its own in the browser of the driver, closed afterwards. The lock `key` is held. */
  withPage: <T>(key: string, work: (page: Page) => Promise<T>) => Promise<T>;
  times?: JobTimes;
}

/** What this process does for a job. */
interface Work {
  stop: AbortController;
  done: Promise<void>;
  /** Of the newest caller: an older one may have left. */
  report?: Report;
}

const now = () => new Date().toISOString();
/** The size that was asked for, by its shorter side. */
const linesOf = ({ options: { resolution = '720p' } }: VideoJob): number => (resolution === '4k' ? 2160 : parseInt(resolution));

/** Ends early when the job is cancelled. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => undefined);
  signal.throwIfAborted();
}

async function within<T>(ms: number, what: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Error(`${what} took longer than ${ms / 1000} s`)), ms);
  try {
    return await cancellable(() => cancellable(work, limit.signal), signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Equal for requests that ask for the same video, wherever it is saved and whatever it may cost. */
function fingerprintOf(provider: ProviderName, r: GenerateVideoOptions): string {
  const content = (file?: string) => {
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    return stat ? [path.resolve(file), stat.size, stat.mtimeMs] : file;
  };
  const wish = [
    provider, r.prompt.trim(), r.model, r.mode ?? 't2v', r.aspectRatio, r.durationSeconds, r.resolution, r.count ?? 1,
    content(r.firstFrame), content(r.lastFrame), (r.referenceImages ?? []).map(content),
  ];
  return createHash('sha256').update(JSON.stringify(wish)).digest('hex').slice(0, 32);
}

export class JobManager {
  private readonly working = new Map<string, Work>();
  private readonly times: JobTimes;

  constructor(private readonly deps: JobDeps) {
    this.times = deps.times ?? TIMES;
  }

  /** What the page asks for right now. Nothing is sent, and a video that is being made does not hold it up. */
  quote(request: GenerateVideoOptions, { onProgress, signal, requestedAt = Date.now() }: Hooks = {}): Promise<GenerateVideoResult> {
    const { driver, withPage, allowed } = this.deps;
    const { provider } = driver;
    const started = Date.now();
    const key = lockKeyFor(submitOf(provider));
    return runExclusive(key, async () => {
      allowed?.(requestedAt);
      return withPage(key, async (page) => {
        const { projectUrl, estimatedCredits, notes } = await within(this.times.long, 'setting up the page', () => driver.prepare(page, request, { onProgress, signal, requestedAt }), signal);
        if (!isPrice(estimatedCredits)) checkPrice(estimatedCredits);
        const problem = priceProblem(estimatedCredits, request.maxCredits);
        const said = [notes, problem && `it would not be sent: ${problem}`].filter(Boolean).join('; ');
        return {
          provider, actualProvider: provider, savedFiles: [], durationMs: Date.now() - started, estimatedCredits, charged: 'no', projectUrl,
          ...(said ? { notes: said } : {}),
        };
      });
    }, onProgress, signal);
  }

  /**
   * The job of this request, which goes on by itself (wait): a new one, or the one that makes this video already. The same
   * `idempotencyKey` never makes a second video, and without one a request joins an equal one that is still open.
   * `follow: false`: only until it has been sent. Whoever comes next fetches the video.
   */
  async start(request: GenerateVideoOptions, { follow = true, onProgress, requestedAt = Date.now() }: { follow?: boolean; onProgress?: Report; requestedAt?: number } = {}): Promise<VideoJob> {
    if (request.dryRun) throw new Error('a dry run must not send anything: quote()');
    flowBudget(); // A limit that makes no sense is said before a page is opened.
    const { store, driver: { provider } } = this.deps;
    const { prompt, idempotencyKey, ...options } = request;
    const fingerprint = fingerprintOf(provider, request);
    return store.adding(async () => {
      store.prune();
      const jobs = await Promise.all(store.list().filter((j) => j.provider === provider).map((j) => this.get(j.jobId)));
      const oldest = Date.now() - SAME_REQUEST_MS;
      const same = jobs.find((j) => (idempotencyKey
        // What was never sent may be tried again.
        ? j.idempotencyKey === idempotencyKey && (isActive(j) || j.charged !== 'no')
        : j.fingerprint === fingerprint && isOpen(j) && Date.parse(j.createdAt) > oldest));
      if (same) {
        if (same.fingerprint !== fingerprint) throw usedKey();
        log.info(`the same video as job ${same.jobId}, not sent again`);
        return this.resume(same.jobId, onProgress);
      }
      // One at a time: a video that an earlier process has sent and not fetched goes first.
      for (const j of jobs.reverse()) {
        if (isActive(j) && j.charged !== 'no' && Date.now() - Date.parse(j.submittedAt ?? j.createdAt) < this.times.render) await this.resume(j.jobId, onProgress);
      }
      const at = now();
      const job: VideoJob = {
        jobId: newId(), kind: 'video', provider, status: 'queued', idempotencyKey, fingerprint, prompt, options, createdAt: new Date(requestedAt).toISOString(), updatedAt: at, charged: 'no', savedFiles: [],
      };
      await this.take(job.jobId, () => ({ ...job }), follow, onProgress);
      return job;
    });
  }

  /** As it is now. A job that its process has left before it was sent has failed: nobody will send it any more. */
  async get(jobId: string): Promise<VideoJob> {
    const { store } = this.deps;
    const taken = store.taken(jobId); // Before reading, or the end of its work could fall in between.
    const job = store.read(jobId);
    if (!job) throw new InvalidInputError(`没有找到这个任务：${jobId}`, ['检查任务编号。记录只保留一个月，更早的视频请到网页的项目里查看。', 'Muse 和 Gemini 的视频没有这样的记录：生成它的程序退出后，只能到网页的对话里查看。']);
    const left = (j: VideoJob) => isActive(j) && j.charged === 'no';
    if (taken || !left(job)) return job;
    return this.edit(jobId, (j) => (left(j)
      ? { status: 'failed', errorCode: 'INTERRUPTED', errorMessage: `${j.provider}: the program ended before anything was sent`, finishedAt: now() } : undefined));
  }

  /** The job when it has ended, when nobody works on it, or after `ms`. Leaving does not stop it. */
  async wait(jobId: string, ms = Infinity, { onProgress, signal }: Hooks = {}): Promise<VideoJob> {
    for (const end = Date.now() + ms; ; ) {
      const mine = this.working.get(jobId);
      const taken = mine || this.deps.store.taken(jobId);
      const job = await this.get(jobId);
      const left = end - Date.now();
      if (!isActive(job) || !taken || left <= 0 || signal?.aborted) return job;
      if (mine && onProgress) mine.report = onProgress;
      const woken = new AbortController();
      const nap = delay(Math.min(left, mine ? 60_000 : 1000), undefined, { signal: woken.signal }).catch(() => undefined);
      await cancellable(() => Promise.race([nap, mine?.done ?? nap]), signal).catch(() => undefined);
      woken.abort();
    }
  }

  /** Goes back to a video that has been sent and that nobody waits for. Never sends anything. */
  async resume(jobId: string, onProgress?: Report): Promise<VideoJob> {
    const { store } = this.deps;
    const mine = this.working.get(jobId);
    if (mine && onProgress) mine.report = onProgress;
    const lost = (j?: VideoJob) => !!j && isOpen(j) && j.charged !== 'no';
    const job = await this.get(jobId);
    if (mine || !lost(job) || store.taken(jobId)) return job;
    await this.take(jobId, () => {
      const last = store.read(jobId);
      if (!last || !lost(last)) return undefined;
      return { ...last, status: 'running', errorCode: undefined, errorMessage: undefined, debugDir: undefined, finishedAt: undefined };
    }, true, onProgress);
    return this.get(jobId);
  }

  /**
   * Stops the work here and closes its page. A request that has been sent is made all the same, and its credits are gone:
   * see `charged`. After this an equal request is a new one.
   */
  async cancel(jobId: string): Promise<VideoJob> {
    const { store } = this.deps;
    for (const end = Date.now() + CANCEL_MS; ; await delay(200)) {
      const mine = this.working.get(jobId);
      if (mine) {
        mine.stop.abort(new CancelledError());
        await mine.done;
      }
      const job = await this.get(jobId);
      if (!isOpen(job) || Date.now() > end) return job;
      if (store.taken(jobId)) store.askToCancel(jobId);
      else await this.edit(jobId, (j) => (isOpen(j) ? { status: 'canceled', finishedAt: now() } : undefined));
    }
  }

  /** This process ends. What has been sent goes on without it: the next one finds it. */
  async close(): Promise<void> {
    const all = [...this.working.values()];
    for (const { stop } of all) stop.abort(new Error('this process ends'));
    await Promise.all(all.map(({ done }) => done));
  }

  // ----- the work --------------------------------------------------------------------------

  /** On the disk first. What only this process knows is lost with it. */
  private update(job: VideoJob, changes: Partial<VideoJob>): void {
    const next = { ...job, ...changes, updatedAt: now() };
    this.deps.store.save(next);
    Object.assign(job, next);
  }

  /** Changes a job that nobody works on. If somebody does after all, it is left to them. */
  private async edit(jobId: string, change: (job: VideoJob) => Partial<VideoJob> | undefined): Promise<VideoJob> {
    const { store } = this.deps;
    await store.take(jobId, async () => {
      const job = store.read(jobId);
      const changes = job && change(job);
      if (changes) this.update(job, changes);
    });
    return store.read(jobId)!;
  }

  /** Resolves when somebody works on the job. The work itself goes on. `begin` gives the job once nobody else can change it. */
  private take(jobId: string, begin: () => VideoJob | undefined, follow: boolean, report?: Report): Promise<void> {
    const { store } = this.deps;
    return new Promise((resolve, reject) => {
      const work: Work = { stop: new AbortController(), done: Promise.resolve(), report };
      work.done = store.take(jobId, async () => {
        const job = begin();
        if (!job) return;
        store.clearCancel(jobId); // meant for somebody before
        this.update(job, {});
        this.working.set(jobId, work);
        resolve();
        await this.run(job, follow, work);
      }).then(() => resolve(), (e) => {
        log.error(`job ${jobId}`, e);
        reject(e);
      }).finally(() => {
        if (this.working.get(jobId) === work) this.working.delete(jobId);
      });
    });
  }

  private async run(job: VideoJob, follow: boolean, work: Work): Promise<void> {
    const { store } = this.deps;
    const { signal } = work.stop;
    const watch = setInterval(() => {
      if (store.cancelAsked(job.jobId)) work.stop.abort(new CancelledError());
    }, 1000);
    try {
      await this.make(job, follow, signal, (message) => work.report?.(message));
    } catch (e) {
      this.ended(job, e, signal);
    } finally {
      clearInterval(watch);
      store.clearCancel(job.jobId);
    }
  }

  private ended(job: VideoJob, e: unknown, signal: AbortSignal): void {
    if (signal.aborted) {
      // Otherwise this process ends, and the job stays as it is for the next one.
      if (signal.reason instanceof CancelledError) this.update(job, { status: 'canceled', finishedAt: now() });
      return;
    }
    const { code, debugDir } = describeError(e, job.provider);
    const { reply } = Object(e) as Partial<ProviderError>;
    const message = e instanceof Error ? e.message : String(e);
    // Where it was in the program says nothing about a lost connection.
    log.warn(`job ${job.jobId} failed (${code}, charged: ${job.charged})`, e instanceof ProviderError || message.includes('net::ERR_') ? message : e);
    this.update(job, { status: 'failed', errorCode: code, errorMessage: message, errorReply: reply, debugDir, finishedAt: now() });
  }

  /** From the queue to the files, or only to the click. */
  private make(job: VideoJob, follow: boolean, signal: AbortSignal, onProgress: Report): Promise<void> {
    const { driver, withPage } = this.deps;
    const { provider } = driver;
    const key = lockKeyFor(videosOf(provider));
    // Report a pause immediately, even while the previous video is still being fetched.
    if (job.charged === 'no') this.deps.allowed?.(Date.parse(job.createdAt));
    return runExclusive(key, async () => {
      if (job.charged === 'no') {
        await this.keepDistance(signal, onProgress);
        this.deps.allowed?.(Date.parse(job.createdAt));
      }
      for (let tries = 1; ; tries++) {
        try {
          return await withPage(key, async (page) => {
            // The only place that sends. From the click on `charged` is no longer "no", so it cannot happen again.
            if (job.charged === 'no') await withSubmitLock(provider, () => this.submit(page, job, signal, onProgress), onProgress, signal);
            else await within(this.times.page, 'opening the project', () => driver.open(page, job), signal);
            if (follow) await this.collect(page, job, signal, onProgress);
          });
        } catch (e) {
          // Without a page or a browser the site goes on all the same.
          if (job.charged === 'no' || !follow || signal.aborted || e instanceof ProviderError || tries === 3) throw e;
          log.warn(`job ${job.jobId}: looking again in a new page`, e);
          await pause(jitter(this.times.poll), signal);
        }
      }
    }, onProgress, signal);
  }

  private async keepDistance(signal: AbortSignal, onProgress: Report): Promise<void> {
    const { store, driver: { provider } } = this.deps;
    const [least, most] = this.times.gap;
    const sent = store.list().flatMap((j) => (j.provider === provider && j.submittedAt ? Date.parse(j.submittedAt) : []));
    // Not longer than that when the clock has been set back.
    const left = Math.min(most, Math.max(0, ...sent) + least + Math.random() * (most - least) - Date.now());
    if (left <= 0) return;
    onProgress(`Queued: the next video is sent in ${Math.ceil(left / 1000)} s`);
    await pause(left, signal);
  }

  private async submit(page: Page, job: VideoJob, signal: AbortSignal, onProgress: Report): Promise<void> {
    const { driver, allowed } = this.deps;
    const requestedAt = Date.parse(job.createdAt);
    allowed?.(requestedAt);
    this.update(job, { status: 'submitting' });
    const request = { prompt: job.prompt, ...job.options };
    const { projectUrl, estimatedCredits, baselineMediaKeys, notes } = await within(this.times.long, 'setting up the page', () => driver.prepare(page, request, { onProgress, signal, requestedAt }), signal);
    this.update(job, { projectUrl, estimatedCredits, baselineMediaKeys, notes });
    checkPrice(estimatedCredits, job.options.maxCredits);
    signal.throwIfAborted();
    // Should this process end at the click, nobody can say any more whether it was sent.
    this.update(job, { charged: 'maybe', submittedAt: now() });
    let mediaIds: string[];
    try {
      // Not to be cancelled: half a click cannot be explained to anybody.
      mediaIds = await within(this.times.page, 'sending the request', () => driver.send(page));
    } catch (e) {
      if (e instanceof ProviderError && e.charged === 'no') this.update(job, { charged: 'no' });
      else if (e instanceof ProviderError && (e.code === 'REFUSED' || e.code === 'NO_IMAGES')) this.update(job, { charged: 'yes', final: true });
      throw e;
    }
    this.update(job, { status: 'running', charged: 'yes', submittedAt: now(), mediaIds });
    onProgress('Prompt submitted, waiting for the video...');
  }

  private async collect(page: Page, job: VideoJob, signal: AbortSignal, onProgress: Report): Promise<void> {
    const { store, driver } = this.deps;
    const { render, look, poll, page: patience } = this.times;
    const sent = Date.parse(job.submittedAt ?? job.createdAt);
    const end = Math.max(sent + (job.options.timeoutMs ?? render), Date.now() + look);
    const wanted = job.options.count ?? 1;
    let missing = 0;
    let reopened = false;
    for (;;) {
      const seen = await within(patience, 'looking at the project', () => driver.look(page, job), signal);
      const others = new Set(store.list().flatMap((j) => (j.jobId === job.jobId ? [] : j.mediaKeys ?? [])));
      const ready = seen.ready.filter((key) => !others.has(key)).slice(0, wanted);
      const late = Date.now() > end;
      if (ready.length === wanted || (ready.length && (late || !seen.busy))) {
        onProgress(`Got ${ready.length} video(s), downloading...`);
        const problem = await this.save(page, job, ready, signal);
        const why = seen.failed ? seen.failed.message : 'the site has not finished the others';
        const mediaMeta = await probeVideo(job.savedFiles[0]).catch(() => undefined);
        const { width = 0, height = 0 } = mediaMeta ?? {};
        const lines = Math.min(width, height);
        const notes = [
          job.notes,
          ready.length < wanted && `${ready.length} of ${wanted} videos: ${why}`,
          // Said only where it makes a difference.
          problem && lines && lines < linesOf(job) && `${lines}p instead of ${job.options.resolution ?? '720p'}: ${problem}`,
        ].filter(Boolean).join('; ');
        return this.update(job, { status: 'done', charged: 'yes', mediaMeta, notes: notes || undefined, finishedAt: now() });
      }
      if (seen.failed && !seen.busy) {
        // It knows better than anybody whether the credits are gone.
        this.update(job, { final: true, ...(seen.failed.charged ? { charged: seen.failed.charged } : {}) });
        throw await this.withCopy(page, seen.failed);
      }
      // Flow shows a failure only until its project is opened again. Whoever comes later finds nothing, for ever. But a
      // video that is only late must not be given up: so not before the longest time that one takes, and not because of
      // a page that may have stopped listening.
      missing = seen.missing && Date.now() - sent >= render ? missing + 1 : 0;
      if (missing === MISSING_LOOKS) {
        if (reopened) {
          this.update(job, { final: true, charged: 'maybe' });
          throw await this.withCopy(page, new ProviderError('NO_IMAGES', `${job.provider}: ${Math.round((Date.now() - sent) / 1000)} s after it was sent the project holds neither the video nor anything that could become it`));
        }
        await within(patience, 'opening the project', () => driver.open(page, job), signal);
        reopened = true;
        missing = 0;
        continue;
      }
      if (late && !missing) {
        this.update(job, { charged: 'maybe' });
        throw await this.withCopy(page, new ProviderError('TIMEOUT', `${job.provider}: no video ${Math.round((Date.now() - sent) / 1000)} s after it was sent`));
      }
      onProgress(`Waiting for the video (${Math.round((Date.now() - sent) / 1000)} s)...`);
      await pause(jitter(poll), signal);
    }
  }

  private async withCopy(page: Page, e: ProviderError): Promise<ProviderError> {
    const { driver } = this.deps;
    e.debugDir ??= await within(this.times.page, 'copying the page', async () => driver.copy?.(page, e)).catch(() => undefined);
    return e;
  }

  /** Before a click that costs credits once more. On the disk first, like the one that sends: nothing is paid for twice. */
  private spend(job: VideoJob, key: string, credits: number): void {
    const { paidExtras = {}, estimatedCredits = 0, options } = job;
    if (key in paidExtras) throw new Error('it has been paid for before, and is not paid for again');
    const problem = priceProblem(Object.values(paidExtras).reduce((sum, n) => sum + n, estimatedCredits + credits), options.maxCredits);
    if (problem) throw new Error(`the larger file takes ${credits} credits more: together with the video ${problem}`);
    this.update(job, { paidExtras: { ...paidExtras, [key]: credits } });
  }

  /** Returns why the best way did not work, when another one had to do. */
  private async save(page: Page, job: VideoJob, keys: string[], signal: AbortSignal): Promise<string | undefined> {
    const { driver } = this.deps;
    const saver = new Mp4Saver(job.options.outputDir, job.provider, job.prompt, job.options.filename);
    let first: string | undefined;
    for (const key of keys) {
      const { mediaKeys = [], savedFiles } = job;
      if (mediaKeys.includes(key)) continue; // by a process that ended before it had all
      const problems: string[] = [];
      let debugDir: string | undefined;
      for (const download of driver.downloads) {
        try {
          const file = saver.save(await within(this.times.long, 'the download', () => download(page, key, job, (credits) => this.spend(job, key, credits)), signal));
          if (!file) throw new Error('the same video as the one before');
          this.update(job, { savedFiles: [...savedFiles, file], mediaKeys: [...mediaKeys, key] });
          break;
        } catch (e) {
          signal.throwIfAborted();
          log.warn(`job ${job.jobId}: way ${problems.length + 1} to download the video failed`, e);
          problems.push(e instanceof Error ? e.message : String(e));
          debugDir ??= (e as ProviderError).debugDir;
        }
      }
      if (problems.length === driver.downloads.length) throw new ProviderError('DOWNLOAD_FAILED', `${job.provider}: the video is ready, but it could not be saved: ${problems.join('; ')}`, debugDir);
      first ??= problems[0];
    }
    return first;
  }
}
