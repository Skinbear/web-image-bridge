/**
 * Per-provider serial task lock — inside this process AND across processes.
 *
 * Tasks for the same provider run one at a time (parallel CLI runs queue up instead of
 * failing); different providers run in parallel. The cross-process part is a lock file
 * ~/.web-image-bridge/run/locks/<provider>.lock holding {pid}; a lock whose pid is dead is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { APP_HOME, createLogger } from '../utils/logger.js';

const log = createLogger('queue');
const LOCK_DIR = path.join(APP_HOME, 'run', 'locks');

const tails = new Map<string, Promise<unknown>>();
const pending = new Map<string, number>();
const heldByMe = new Set<string>();

function pidAlive(pid: number): boolean {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const lockPath = (key: string) => path.join(LOCK_DIR, `${key}.lock`);

function readLock(file: string): { pid: number; at: string } | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

// Release our locks even on process.exit (CLI converts Ctrl+C into an exit).
process.on('exit', () => {
  for (const file of heldByMe) {
    try {
      if (readLock(file)?.pid === process.pid) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
});

/** Locks currently held by live processes (used by status and by the keeper's idle check). */
export function heldLocks(): { key: string; pid: number; at: string }[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(LOCK_DIR).filter((f) => f.endsWith('.lock'));
  } catch {
    return [];
  }
  const out: { key: string; pid: number; at: string }[] = [];
  for (const f of files) {
    const l = readLock(path.join(LOCK_DIR, f));
    if (l && pidAlive(l.pid)) out.push({ key: f.replace(/\.lock$/, ''), pid: l.pid, at: l.at });
  }
  return out;
}

async function acquireFileLock(key: string, onWait?: (msg: string) => void): Promise<() => void> {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const file = lockPath(key);
  let lastNotice = 0;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx', encoding: 'utf-8' });
      heldByMe.add(file);
      return () => {
        heldByMe.delete(file);
        if (readLock(file)?.pid === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const holder = readLock(file);
      let age = 0;
      try {
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        continue; // vanished between attempts
      }
      if (!holder ? age > 5000 : !pidAlive(holder.pid)) {
        log.warn(`[${key}] removing stale lock (pid ${holder?.pid ?? '?'})`);
        fs.rmSync(file, { force: true });
        continue;
      }
      if (Date.now() - lastNotice > 10_000) {
        lastNotice = Date.now();
        const msg = `Queued: another ${key} task is running (pid ${holder?.pid ?? '?'}), waiting...`;
        log.info(msg);
        onWait?.(msg);
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/**
 * Lock key for a provider task. Default: one lock per provider (different providers run in
 * parallel in the shared browser). WIB_SERIAL=1: one lock for everything (strictly serial).
 */
export function lockKeyFor(provider: string): string {
  return /^(1|true|yes|on)$/i.test(process.env.WIB_SERIAL ?? '') ? 'all-providers' : provider;
}

export function queueDepth(key: string): number {
  return pending.get(key) ?? 0;
}

export async function runExclusive<T>(key: string, task: () => Promise<T>, onWait?: (msg: string) => void): Promise<T> {
  const prev = tails.get(key) ?? Promise.resolve();
  pending.set(key, (pending.get(key) ?? 0) + 1);
  if ((pending.get(key) ?? 0) > 1) {
    const msg = `Queued: waiting for ${pending.get(key)! - 1} ${key} task(s) in this process`;
    log.info(msg);
    onWait?.(msg);
  }

  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const tail = prev.catch(() => undefined).then(() => gate);
  tails.set(key, tail);

  try {
    await prev.catch(() => undefined);
    const unlock = await acquireFileLock(key, onWait);
    try {
      return await task();
    } finally {
      unlock();
    }
  } finally {
    release();
    const n = (pending.get(key) ?? 1) - 1;
    if (n <= 0) pending.delete(key);
    else pending.set(key, n);
    if (tails.get(key) === tail) tails.delete(key);
  }
}
