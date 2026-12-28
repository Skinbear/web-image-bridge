import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './json.js';
import { createLogger } from './logger.js';

const log = createLogger('file-lock');

const heldByMe = new Set<string>();

export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface LockInfo {
  pid: number;
  at: string;
  /** Its task waits for something else, and leaves alone what the lock protects. */
  waiting?: boolean;
}

export function readLock(file: string): LockInfo | null {
  try {
    const data = readJson(file) as LockInfo | number;
    // Launch locks have historically contained just the PID.
    return typeof data === 'number' ? { pid: data, at: '' } : data;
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

function stale(file: string, holder: ReturnType<typeof readLock>): boolean {
  if (holder) return !pidAlive(holder.pid);
  // A writer may have opened the file exclusively but not written its PID yet.
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return !!stat && Date.now() - stat.mtimeMs > 5000;
}

/** Task and launch locks share the same ownership, crash recovery and exit handling. */
async function acquireFileLock(file: string, deadline: number, onWait?: (pid?: number) => void, signal?: AbortSignal): Promise<() => void> {
  let lastNotice = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error(`Timed out waiting for lock: ${path.basename(file)}`);
    try {
      const data = file.endsWith('.launch.lock') ? String(process.pid) : JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
      fs.writeFileSync(file, data, { flag: 'wx', encoding: 'utf-8' });
      heldByMe.add(file);
      return () => {
        heldByMe.delete(file);
        if (readLock(file)?.pid === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const holder = readLock(file);
      if (stale(file, holder)) {
        // Two waiters can both see a dead owner. Serialize cleanup and re-read so
        // the slower waiter cannot unlink a replacement lock held by a live task.
        const release = await acquireFileLock(file + '.reap', deadline);
        try {
          if (stale(file, readLock(file))) {
            log.warn(`[${path.basename(file)}] removing stale lock (pid ${holder?.pid ?? '?'})`);
            fs.rmSync(file, { force: true });
          }
        } finally {
          release();
        }
        continue;
      }
      if (Date.now() - lastNotice > 10_000) {
        lastNotice = Date.now();
        onWait?.(holder?.pid);
      }
      const delay = Math.min(onWait ? 1000 : 100, deadline - Date.now());
      await new Promise((r) => setTimeout(r, Math.max(1, delay)));
    }
  }
}

/** Says so in a lock of this process. The file itself stays where it is, so nobody can take the lock meanwhile. */
export function markWaiting(file: string, waiting: boolean): void {
  const lock = heldByMe.has(file) && readLock(file);
  if (!lock || lock.pid !== process.pid || !!lock.waiting === waiting) return;
  fs.writeFileSync(file, JSON.stringify({ pid: lock.pid, at: lock.at, ...(waiting ? { waiting } : {}) }), 'utf-8');
}

/** Cross-process mutex. A wait timeout never breaks a live owner's lock. */
export async function withFileLock<T>(
  file: string,
  fn: () => Promise<T>,
  timeoutMs = 120_000,
  onWait?: (pid?: number) => void,
  /** Gives up waiting for the lock. It does not interrupt `fn`. */
  signal?: AbortSignal,
): Promise<T> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const unlock = await acquireFileLock(file, Date.now() + timeoutMs, onWait, signal);
  try {
    return await fn();
  } finally {
    unlock();
  }
}
