/**
 * Per-provider serial task lock — inside this process AND across processes.
 *
 * Studio jobs from one submission share their provider lock. Other tasks for that
 * provider wait for them all. The cross-process part is a lock file
 * ~/.web-image-bridge/run/locks/<provider>.lock holding {pid}; a lock whose pid is dead is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS } from '../providers/types.js';
import { cancellable } from '../utils/cancel.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { markWaiting, pidAlive, readLock, withFileLock, type LockInfo } from '../utils/file-lock.js';
import { platformOf } from './profiles.js';

const log = createLogger('queue');
const LOCK_DIR = path.join(APP_HOME, 'run', 'locks');

const queues = new Map<string, { tail: Promise<void>; size: number }>();

const lockFile = (key: string) => path.join(LOCK_DIR, `${key}.lock`);

export interface HeldLock extends LockInfo {
  key: string;
}

/** Locks currently held by live processes. */
export function heldLocks(): HeldLock[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(LOCK_DIR).filter((f) => f.endsWith('.lock'));
  } catch {
    return [];
  }
  const out: HeldLock[] = [];
  for (const f of files) {
    const l = readLock(path.join(LOCK_DIR, f));
    if (l && pidAlive(l.pid)) out.push({ key: f.replace(/\.lock$/, ''), ...l });
  }
  return out;
}

/**
 * The locks of tasks that work in this browser. One that names no platform counts for every browser: WIB_SERIAL,
 * and the tasks of a version up to 0.9 that still runs, where all platforms shared ChatGPT's.
 */
export function locksOn(browserId: string): HeldLock[] {
  const mine = platformOf(browserId);
  return heldLocks().filter(({ key }) => {
    const platform = PROVIDERS.find((p) => key === p || key.startsWith(`${p}-`));
    return !platform || platform === mine;
  });
}

/** The task with these locks has no page in the browser: it waits until the browser can be started again in another mode. */
export function waitForBrowser(keys: readonly string[], waiting: boolean): void {
  for (const key of keys) markWaiting(lockFile(key), waiting);
}

/**
 * Lock key for a provider task. Default: one lock per provider (different providers run in
 * parallel, each in its own browser). WIB_SERIAL=1: one lock for everything (strictly serial).
 */
export function lockKeyFor(provider: string): string {
  return serialMode() ? 'all-providers' : provider;
}

/** The videos of a provider have a lock of their own: a video takes minutes, and must not hold up its pictures. */
export const videosOf = (provider: string): string => `${provider}-video`;
/** Pictures that are scaled in the browser of this provider. */
export const previewsOf = (provider: string): string => `${provider}-preview`;

/** Whatever is done on the page of a provider until a request has been sent: withSubmitLock. */
export const submitOf = (provider: string): string => `${provider}-submit`;

/** The locks of everything that uses a provider's login, in the order in which to take them (the longest wait first). */
export function loginLocks(provider: string): string[] {
  return [...new Set([videosOf(provider), provider, submitOf(provider)].map(lockKeyFor))];
}

export function serialMode(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.WIB_SERIAL ?? '');
}

/** `signal` ends the waiting. A task that has started has to watch it by itself. */
export async function runExclusive<T>(key: string, task: () => Promise<T>, onWait?: (msg: string) => void, signal?: AbortSignal): Promise<T> {
  const queue = queues.get(key) ?? { tail: Promise.resolve(), size: 0 };
  if (queue.size) {
    const msg = `Queued: waiting for ${queue.size} ${key} task(s) in this process`;
    log.info(msg);
    onWait?.(msg);
  }

  const prev = queue.tail;
  let release!: () => void;
  queue.tail = new Promise<void>((r) => (release = r));
  queue.size++;
  queues.set(key, queue);

  let queued = true;
  try {
    await cancellable(() => prev, signal);
    queued = false;
    return await withFileLock(lockFile(key), task, Infinity, (pid) => {
      const msg = `Queued: another ${key} task is running (pid ${pid ?? '?'}), waiting...`;
      log.info(msg);
      onWait?.(msg);
    }, signal);
  } finally {
    const leave = () => {
      release();
      if (--queue.size === 0) queues.delete(key);
    };
    // Cancelled while queued: the task before this one still runs, so the next one keeps waiting for it.
    if (queued) void prev.then(leave);
    else leave();
  }
}

/**
 * The short lock of a provider whose pictures and videos are made in the same place: opening the page, choosing the
 * options, handing over files, reading the price and the click that sends the request. Take it inside the lock of the
 * task (`flow`, `flow-video`), never the other way round, and leave it as soon as the request has been sent. Whatever
 * waits for a result does not hold it, so a video that takes minutes does not hold up a picture.
 */
export function withSubmitLock<T>(provider: string, task: () => Promise<T>, onWait?: (msg: string) => void, signal?: AbortSignal): Promise<T> {
  // With one lock for everything, the task holds it already.
  return serialMode() ? task() : runExclusive(submitOf(provider), task, onWait, signal);
}

/** Hold several locks. Always in the same order, or two tasks could wait for each other. */
export async function runExclusiveAll<T>(keys: readonly string[], task: () => Promise<T>): Promise<T> {
  const [key, ...rest] = keys;
  return key === undefined ? task() : runExclusive(key, () => runExclusiveAll(rest, task));
}

// A batch holds the same lock as the CLI, login checks and other batches. Individual
// jobs can finish, cancel or switch platforms without releasing their siblings' lock.
const batches = new Map<string, ReturnType<typeof holdProvider>>();

function holdProvider(key: string, onWait?: (msg: string) => void) {
  const stop = new AbortController();
  const drained = new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
  let done!: Promise<void>;
  const ready = new Promise<void>((resolve, reject) => {
    done = runExclusive(key, () => {
      resolve();
      return drained;
    }, onWait, stop.signal).catch(reject);
  });
  return { users: 0, stop, ready, done };
}

export async function runGeneration<T>(
  provider: string,
  batchId: string | undefined,
  task: () => Promise<T>,
  onWait?: (msg: string) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (!batchId || serialMode()) return runExclusive(lockKeyFor(provider), task, onWait, signal);
  signal?.throwIfAborted();
  const key = provider + ':' + batchId;
  const batch = batches.get(key) ?? holdProvider(provider, onWait);
  batches.set(key, batch);
  batch.users++;
  try {
    await cancellable(() => batch.ready, signal);
    signal?.throwIfAborted();
    return await task();
  } finally {
    if (--batch.users === 0) {
      batches.delete(key);
      batch.stop.abort();
      await batch.done;
    }
  }
}
