/**
 * Generation jobs of the studio. They run in the service process, so closing a page or a client
 * does not stop them, and every page shows the same list.
 */
import { serialMode } from '../browser/queue.js';
import { creditsZh, type ErrorReport } from '../errors.js';
import type { RoutedResult, RouteRequest } from '../providers/router.js';
import type { MediaKind, ProviderError, ProviderName, RunHooks } from '../providers/types.js';
import { CancelledError, ProcessEnds } from '../utils/cancel.js';
import { createLogger } from '../utils/logger.js';
import { newId } from './library.js';
import { JsonStore } from './store.js';
import { isActive, type GenerateRequest, type Job, type JobError, type JobStage } from './types.js';

const log = createLogger('jobs');
const HISTORY = 200;
/** For pictures and for videos: four videos take minutes and must not hold up the pictures. */
const MAX_PARALLEL = 4;

export interface JobDeps {
  file: string;
  /** runner.generate with library ids instead of paths. */
  generate: (route: RouteRequest, job: Readonly<Job>, hooks: RunHooks) => Promise<RoutedResult>;
  /** runner.fetchVideo */
  fetch: (videoJob: string, hooks: RunHooks) => Promise<RoutedResult>;
  /** Nobody waits for this video any more. Tells what has become of it and of the credits. */
  cancelVideo: (videoJob: string) => Promise<string>;
  /** Library ids of the saved files. */
  idsOf: (files: string[]) => string[];
  describe: (e: unknown, provider?: string) => ErrorReport;
  /** The platform a request would start with. Separate batches of one platform and kind stay in order. */
  firstChannel: (route: RouteRequest) => ProviderName | undefined;
  onChange: () => void;
  /** Queued jobs of this platform wait while this is true; call start() when it no longer is. */
  onHold?: (channel: ProviderName) => boolean;
  onDone?: (job: Job) => void;
}

/** Progress messages of the providers -> what a page shows. */
function stageOf(message: string): JobStage | undefined {
  if (/^Queued/.test(message)) return 'queued';
  if (/^(Opening|Choosing)/.test(message)) return 'opening';
  if (/^Uploading/.test(message)) return 'uploading';
  if (/^(Typing|Ready to send)/.test(message)) return 'typing';
  if (/^(Prompt submitted|Following|Waiting)/.test(message)) return 'drawing';
  if (/^Got \d+ (image|picture|video)/.test(message)) return 'saving';
  return undefined;
}

/** Limit each kind independently. Always show active jobs and keep their batches intact. */
function newest(jobs: readonly Job[], limit: number): Job[] {
  const seen = { image: 0, video: 0 };
  const batches = new Set<string>();
  const recent = [...jobs].reverse();
  for (const j of recent) {
    if (j.batchId && isActive(j)) batches.add(j.batchId);
  }
  return recent.filter((j) => {
    const keep = ++seen[j.request.kind ?? 'image'] <= limit || isActive(j);
    if (keep && j.batchId) batches.add(j.batchId);
    return keep || (j.batchId && batches.has(j.batchId));
  });
}

export class JobQueue {
  private readonly store: JsonStore<Job[]>;
  /** Oldest first. The file only follows it: this process is the only writer. */
  private jobs: Job[];
  private readonly runningJobs = new Map<string, { kind: MediaKind; channel?: ProviderName; batchId?: string; abort: AbortController }>();
  private stopping = false;

  constructor(private readonly deps: JobDeps) {
    this.store = new JsonStore<Job[]>(deps.file, []);
    this.jobs = structuredClone(this.store.read()) as Job[];
    for (const job of this.jobs) {
      if (!isActive(job)) continue;
      // The previous service ended (shutdown, power loss) in the middle of it.
      if (job.videoJob) this.queue(job); // It has been paid for: start() fetches it.
      else {
        const what = job.request.kind === 'video' ? '视频' : '图片';
        this.finish(job, 'failed', { code: 'INTERRUPTED', reason: '工作室服务中途退出，任务没有完成。', recovery: [`${what}可能已经在网页里生成，先到网页历史里看看，再决定是否重试。`] });
      }
    }
  }

  /** A running job works with this platform, or is about to. */
  uses(channel: ProviderName): boolean {
    return [...this.runningJobs].some(([id, r]) => (this.jobs.find((j) => j.id === id)?.provider ?? r.channel) === channel);
  }

  get active(): number {
    return this.jobs.filter(isActive).length;
  }

  list(limit = 60): Job[] {
    return newest(this.jobs, limit);
  }

  async submit({ count = 1, ...request }: Omit<GenerateRequest, 'paid'>): Promise<Job[]> {
    const batchId = count > 1 ? newId() : undefined;
    const added = Array.from({ length: count }, (): Job => ({ id: newId(), batchId, createdAt: Date.now(), status: 'queued', stage: 'queued', request, images: [] }));
    this.jobs.push(...added);
    await this.changed();
    this.start();
    return added;
  }

  async cancel(id: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === id);
    if (job?.status === 'queued') {
      this.finish(job, 'canceled');
      await this.leave(job);
      await this.changed();
    }
    this.runningJobs.get(id)?.abort.abort(new CancelledError());
  }

  private async leave(job: Job): Promise<void> {
    if (job.videoJob) job.note = await this.deps.cancelVideo(job.videoJob).catch(() => undefined);
  }

  /** Fetches a video that was paid for and not received. It stays the same job. */
  async resume(id: string): Promise<void> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job?.open) return;
    for (const old of ['open', 'error', 'startedAt', 'finishedAt'] as const) delete job[old];
    this.queue(job);
    await this.changed();
    this.start();
  }

  private queue(job: Job): void {
    job.status = 'queued';
    job.stage = 'queued';
  }

  /** Forget finished jobs. Their images stay in the library. */
  async remove(ids: readonly string[]): Promise<void> {
    const gone = new Set(ids);
    this.jobs = this.jobs.filter((j) => !gone.has(j.id) || isActive(j));
    await this.changed();
  }

  private route(job: Job): RouteRequest {
    const { kind, provider, allowFallback } = job.request;
    return { kind, provider, allowFallback };
  }

  /** Independent pages in a batch can draw together. Other batches wait until their platform is free. */
  start(): void {
    if (this.stopping) return;
    const serial = serialMode();
    let started = false;
    for (const job of this.jobs) {
      if (serial && this.runningJobs.size) break;
      if (job.status !== 'queued') continue;
      const running = [...this.runningJobs.values()];
      const { batchId, request: { kind = 'image' } } = job;
      if (running.filter((r) => r.kind === kind).length >= MAX_PARALLEL) continue;
      const channel = job.videoJob ? job.provider : this.deps.firstChannel(this.route(job));
      if (channel && this.deps.onHold?.(channel)) continue;
      // By kind: a video takes minutes, and pictures of the same platform need not wait for it.
      if (running.some((r) => r.kind === kind && r.channel === channel && (!batchId || r.batchId !== batchId))) continue;
      const abort = new AbortController();
      this.runningJobs.set(job.id, { kind, channel, batchId, abort });
      started = true;
      void this.run(job, abort.signal).finally(() => {
        this.runningJobs.delete(job.id);
        this.start();
      });
    }
    if (started) void this.changed();
  }

  private async run(job: Job, signal: AbortSignal): Promise<void> {
    job.status = 'running';
    job.startedAt ??= Date.now();
    if (job.videoJob) job.stage = 'drawing'; // It was sent before.
    const hooks: RunHooks = {
      signal,
      onProvider: (provider) => {
        job.provider = provider;
        delete job.videoJob; // That of a channel which has made nothing.
        this.deps.onChange();
      },
      onJob: (videoJob) => {
        job.videoJob = videoJob;
        void this.changed();
      },
      onProgress: (message) => {
        // The provider lock may still report its wait to the first job after
        // that job was canceled while other members of its batch are waiting.
        if (signal.aborted) return;
        const stage = stageOf(message);
        if (!stage || stage === job.stage) return;
        job.stage = stage;
        this.deps.onChange();
      },
    };
    try {
      const result = await (job.videoJob ? this.deps.fetch(job.videoJob, hooks) : this.deps.generate(this.route(job), job, hooks));
      job.provider = result.actualProvider;
      job.fallbackReason = result.fallbackReason;
      job.note = result.warning;
      this.finish(job, 'done');
      // A file already saved by the provider must never invite a second generation.
      try {
        job.images = this.deps.idsOf(result.savedFiles);
        this.deps.onDone?.(job);
      } catch (e) {
        log.warn(`job ${job.id} saved, but the library or previews could not be updated`, e);
      }
    } catch (e) {
      // It goes on without this service, and stays as it is for the next one.
      if (signal.reason instanceof ProcessEnds && job.videoJob) return;
      if (signal.aborted) {
        await this.leave(job);
        this.finish(job, 'canceled');
      } else {
        const report = this.deps.describe(e, job.provider);
        const { code, reason, platforms, recovery } = report;
        if (code !== 'INVALID_INPUT') log.error(`job ${job.id} failed`, e);
        if ((Object(e) as Partial<ProviderError>).jobId) job.open = true;
        this.finish(job, 'failed', { code, reason, platforms, recovery, credits: creditsZh(report) });
      }
    }
    await this.changed();
  }

  private finish(job: Job, status: Job['status'], error?: JobError): void {
    job.status = status;
    job.finishedAt = Date.now();
    delete job.stage;
    if (error) job.error = error;
  }

  private async changed(): Promise<void> {
    this.deps.onChange();
    if (this.jobs.length > HISTORY) this.jobs = newest(this.jobs, HISTORY).reverse();
    try {
      await this.store.update((saved) => {
        saved.splice(0, saved.length, ...this.jobs);
      });
    } catch (e) {
      log.warn('could not save the job history', e);
    }
  }

  /** Stop everything (the service is shutting down). Nobody has cancelled a video that is paid for. */
  abortAll(): void {
    this.stopping = true;
    for (const r of this.runningJobs.values()) r.abort.abort(new ProcessEnds());
  }
}
