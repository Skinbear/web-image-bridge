/**
 * Jobs that may cost credits: ~/.web-image-bridge/jobs. They outlive the process that has started them, so a video that
 * has been paid for is found again after a crash, an update or a restart.
 *
 *   <jobId>.json     all that is known about the job, never half a file
 *   <jobId>.lock     held by the process that works on it
 *   <jobId>.cancel   asks that process to stop
 *   new.lock         held while a request is compared with the jobs that exist
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDER_ERROR_CODES, ProviderError, type Charged, type GenerateVideoOptions, type GenerateVideoResult, type ProviderName, type VideoMeta } from '../providers/types.js';
import { pidAlive, readLock, withFileLock } from '../utils/file-lock.js';
import { InvalidInputError } from '../utils/input.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';

const log = createLogger('video-jobs');
const ID = /^[a-z0-9]{12,40}$/;
const KEEP_MS = 30 * 24 * 60 * 60_000;

export interface VideoJob {
  jobId: string;
  kind: 'video';
  provider: ProviderName;
  /** submitting: up to the click that sends it. running: the site makes it. */
  status: 'queued' | 'submitting' | 'running' | 'done' | 'failed' | 'canceled';
  idempotencyKey?: string;
  /** The same for requests that ask for the same video. */
  fingerprint: string;
  prompt: string;
  options: Omit<GenerateVideoOptions, 'prompt' | 'idempotencyKey'>;
  createdAt: string;
  updatedAt: string;
  submittedAt?: string;
  finishedAt?: string;
  projectUrl?: string;
  /** What the page asked for before anything was sent. */
  estimatedCredits?: number;
  /** What was paid on top of it for a larger file, by the key of the video. */
  paidExtras?: Record<string, number>;
  charged: Charged;
  /** What was in the project before. It is never taken for a result. */
  baselineMediaKeys?: string[];
  /** What the site calls the videos, when it has told. */
  mediaIds?: string[];
  /** The results on the page, in the order of savedFiles. */
  mediaKeys?: string[];
  savedFiles: string[];
  /** Of the first file. */
  mediaMeta?: VideoMeta;
  notes?: string;
  errorCode?: string;
  errorMessage?: string;
  /** What the site has said instead of a result. */
  errorReply?: string;
  debugDir?: string;
  /** There is no video: the site has said so, or its project no longer holds it. After any other failure one may be there: isOpen. */
  final?: boolean;
}

export const isActive = ({ status }: VideoJob): boolean => status === 'queued' || status === 'submitting' || status === 'running';
/** A video that has been sent may still come, or be there already: it is worth going back to its project. */
export const isOpen = (job: VideoJob): boolean => isActive(job) || (job.status === 'failed' && job.charged !== 'no' && !job.final);

/** For a job that is done. */
export function resultOf(job: VideoJob): GenerateVideoResult {
  const { provider, savedFiles, charged, projectUrl, mediaMeta, notes, createdAt, finishedAt = job.updatedAt } = job;
  const estimatedCredits = Object.values(job.paidExtras ?? {}).reduce((sum: number | undefined, extra) => (sum ?? 0) + extra, job.estimatedCredits);
  return { provider, actualProvider: provider, savedFiles, durationMs: Date.parse(finishedAt) - Date.parse(createdAt), estimatedCredits, charged, projectUrl, mediaMeta, notes };
}

/** For a job that has failed, also in an earlier process: describeError() explains it like a new error. */
export function errorOf(job: VideoJob): Error {
  const { errorCode, errorMessage = '', errorReply: reply, debugDir, charged, projectUrl, jobId } = job;
  if (errorCode === 'INVALID_INPUT') return new InvalidInputError(errorMessage);
  const code = PROVIDER_ERROR_CODES.find((c) => c === errorCode);
  // As long as a video can still come, one goes back to it instead of asking for another one.
  return Object.assign(code ? new ProviderError(code, errorMessage, debugDir) : new Error(errorMessage), {
    kind: 'video' as const, charged, projectUrl, ...(reply ? { reply } : {}), ...(isOpen(job) ? { jobId } : {}),
  });
}

export class JobStore {
  constructor(readonly dir = path.join(APP_HOME, 'jobs')) {}

  private file(jobId: string, kind: 'json' | 'lock' | 'cancel'): string {
    // It may have been typed by somebody, and becomes the name of a file.
    if (!ID.test(jobId)) throw new InvalidInputError(`任务编号无效：${jobId.slice(0, 60)}`, ['使用提交视频时返回的任务编号。']);
    return path.join(this.dir, `${jobId}.${kind}`);
  }

  read(jobId: string): VideoJob | undefined {
    const file = this.file(jobId, 'json');
    let job: VideoJob | undefined;
    try {
      job = readJson(file) as VideoJob;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      log.warn(`cannot read ${file}`, e);
    }
    if (job?.jobId === jobId) return job;
    throw new InvalidInputError(`无法读取 ${file}，已保留原文件。请检查它的 JSON 格式和读取权限。`);
  }

  /** The newest first. */
  list(): VideoJob[] {
    const jobs = this.files().filter((name) => name.endsWith('.json')).flatMap((name) => {
      try {
        return this.read(path.parse(name).name) ?? [];
      } catch {
        return []; // one damaged file does not stop all others
      }
    });
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** It is on the disk when this returns: after a power cut, too, it must be known what has been sent. */
  save(job: VideoJob): void {
    writeJsonAtomic(this.file(job.jobId, 'json'), job, undefined, true);
  }

  /** Some process works on it, this one or another. */
  taken(jobId: string): boolean {
    return pidAlive(readLock(this.file(jobId, 'lock'))?.pid);
  }

  /** Runs `work` as the only one that works on this job. false: somebody else does. */
  async take(jobId: string, work: () => Promise<void>): Promise<boolean> {
    let mine = false;
    try {
      await withFileLock(this.file(jobId, 'lock'), () => {
        mine = true;
        return work();
      }, 1000);
      return true;
    } catch (e) {
      if (mine || !this.taken(jobId)) throw e;
      return false;
    }
  }

  /** Two equal requests at the same time: the second one has to see the job of the first. */
  adding<T>(work: () => Promise<T>): Promise<T> {
    return withFileLock(path.join(this.dir, 'new.lock'), work);
  }

  askToCancel(jobId: string): void {
    fs.writeFileSync(this.file(jobId, 'cancel'), '', 'utf-8');
  }

  cancelAsked(jobId: string): boolean {
    return fs.existsSync(this.file(jobId, 'cancel'));
  }

  clearCancel(jobId: string): void {
    fs.rmSync(this.file(jobId, 'cancel'), { force: true });
  }

  /** Forgets the jobs of more than a month ago, and what a crash has left behind. The videos stay. */
  prune(now = Date.now()): void {
    for (const name of this.files()) {
      const file = path.join(this.dir, name);
      const { mtimeMs = now } = fs.statSync(file, { throwIfNoEntry: false }) ?? {};
      if (now - mtimeMs > KEEP_MS) fs.rmSync(file, { force: true });
    }
  }

  private files(): string[] {
    try {
      return fs.readdirSync(this.dir);
    } catch {
      return []; // no job so far
    }
  }
}
