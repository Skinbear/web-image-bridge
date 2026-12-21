/**
 * Shared-browser broker.
 *
 * One browser per profile is shared by every web-image-bridge process (CLI runs in parallel,
 * the MCP server, inspect ...). The first caller spawns a detached *keeper* process which starts
 * the browser as a plain process with `--remote-debugging-port=0`, writes
 * ~/.web-image-bridge/run/browser-<id>.json, and closes the browser after it has been idle.
 * Everybody else just connects over CDP (127.0.0.1 only) and works in its own window.
 *
 * This module must not import session.ts (session imports us).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { heldLocks } from './queue.js';
import { satisfies, type Visibility } from './visibility.js';

const log = createLogger('broker');

export const RUN_DIR = path.join(APP_HOME, 'run');

export interface RunInfo {
  keeperPid: number;
  browserPid: number;
  port: number;
  browserId: string;
  profileDir: string;
  visibility: string;
  startedAt: string;
}

export interface KeeperTarget {
  id: string;
  label: string;
  channel?: string;
  executablePath?: string;
}

const runFile = (id: string) => path.join(RUN_DIR, `browser-${id}.json`);
const launchLockFile = (id: string) => path.join(RUN_DIR, `browser-${id}.launch.lock`);
export const keeperErrorFile = (id: string) => path.join(RUN_DIR, `browser-${id}.error.txt`);
export const runFilePath = runFile;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function cdpAlive(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

export function readRunInfo(id: string): RunInfo | null {
  try {
    return JSON.parse(fs.readFileSync(runFile(id), 'utf-8').replace(/^\uFEFF/, '')) as RunInfo;
  } catch {
    return null;
  }
}

export function writeRunInfo(info: RunInfo): void {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const tmp = runFile(info.browserId) + `.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), 'utf-8');
  fs.renameSync(tmp, runFile(info.browserId));
}

export function removeRunInfo(id: string, onlyIfKeeper?: number): void {
  const cur = readRunInfo(id);
  if (onlyIfKeeper !== undefined && cur && cur.keeperPid !== onlyIfKeeper) return;
  fs.rmSync(runFile(id), { force: true });
}

/** The running shared browser for this profile, or null. */
export async function liveRunInfo(id: string): Promise<RunInfo | null> {
  const info = readRunInfo(id);
  if (info && (await cdpAlive(info.port))) return info;
  return null;
}

export const cdpUrlFor = (info: RunInfo) => `http://127.0.0.1:${info.port}`;

/** Cross-process mutex around spawning the keeper (stale after 90 s or when the holder died). */
async function withLaunchLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const file = launchLockFile(id);
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', encoding: 'utf-8' });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let holder = 0;
      let age = 0;
      try {
        holder = Number(fs.readFileSync(file, 'utf-8'));
        age = Date.now() - fs.statSync(file).mtimeMs;
      } catch {
        /* vanished */
      }
      if (!pidAlive(holder) || age > 90_000) {
        fs.rmSync(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for another process to start the shared browser');
      await sleep(300);
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function keeperEntry(): { execArgv: string[]; script: string } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fromSource = import.meta.url.endsWith('.ts');
  return fromSource
    ? { execArgv: ['--import', 'tsx'], script: path.join(here, 'keeper.ts') }
    : { execArgv: [], script: path.join(here, 'keeper.js') };
}

function spawnKeeper(env: Record<string, string>): number | undefined {
  const { execArgv, script } = keeperEntry();
  const child = spawn(process.execPath, [...execArgv, script], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  child.unref();
  return child.pid;
}

/**
 * The shared browser, started (via the keeper) when needed. Call it while holding a task lock
 * (`ownLocks` = keys held by the calling task).
 *
 * `wanted` = visibility the task needs; undefined = whatever is running (headless when starting).
 * A browser running in another mode is restarted, unless some other task is using it. The run
 * file is taken away BEFORE looking at the locks: a task that locks later finds no browser and
 * waits for the launch lock, a task that locked earlier is seen here — so none is ever cut off.
 */
export async function ensureSharedBrowser(target: KeeperTarget, wanted: Visibility | undefined, ownLocks: readonly string[] = []): Promise<RunInfo> {
  const live = await liveRunInfo(target.id);
  if (live && satisfies(live.visibility, wanted)) return live;
  const visibility = wanted ?? 'headless';

  return withLaunchLock(target.id, async () => {
    const again = await liveRunInfo(target.id);
    if (again) {
      if (satisfies(again.visibility, wanted)) return again;
      removeRunInfo(target.id);
      const others = heldLocks().filter((l) => l.pid !== process.pid || !ownLocks.includes(l.key));
      if (others.length) {
        writeRunInfo(again);
        log.warn(`shared browser is ${again.visibility}, wanted ${visibility}; in use by another task, so it is used as it is`);
        return again;
      }
      log.info(`restarting the idle shared browser: ${again.visibility} -> ${visibility}`);
      await closeBrowser(again);
    }
    removeRunInfo(target.id);
    fs.rmSync(keeperErrorFile(target.id), { force: true });

    const keeperPid = spawnKeeper({ WIB_KEEPER_TARGET: JSON.stringify(target), WIB_KEEPER_VISIBILITY: visibility });
    log.info(`Starting shared browser (keeper pid=${keeperPid}, visibility=${visibility})`);

    const deadline = Date.now() + 90_000; // keeper may retry the launch once (2 x 30 s)
    while (Date.now() < deadline) {
      await sleep(400);
      const info = await liveRunInfo(target.id);
      if (info) return info;
      if (fs.existsSync(keeperErrorFile(target.id))) {
        throw new Error(fs.readFileSync(keeperErrorFile(target.id), 'utf-8'));
      }
      if (!pidAlive(keeperPid)) throw new Error('The browser keeper process exited unexpectedly (see ~/.web-image-bridge/logs).');
    }
    throw new Error('Timed out waiting for the shared browser to start');
  });
}

/** Gracefully close the shared browser and its keeper. */
export async function stopSharedBrowser(id: string): Promise<boolean> {
  const info = readRunInfo(id);
  if (!info) return false;
  await closeBrowser(info);
  removeRunInfo(id);
  return true;
}

/** Browser.close over CDP (cookies are flushed), then make sure browser and keeper are gone. */
async function closeBrowser(info: RunInfo): Promise<void> {
  if (await cdpAlive(info.port)) {
    try {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.connectOverCDP(cdpUrlFor(info), { timeout: 10_000 });
      const s = await browser.newBrowserCDPSession();
      await s.send('Browser.close').catch(() => undefined);
    } catch (e) {
      log.warn('graceful close failed', e);
    }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (pidAlive(info.browserPid) || (await cdpAlive(info.port)))) await sleep(300);
  if (pidAlive(info.browserPid)) {
    try {
      process.kill(info.browserPid);
    } catch {
      /* ignore */
    }
  }
  if (pidAlive(info.keeperPid)) {
    try {
      process.kill(info.keeperPid);
    } catch {
      /* ignore */
    }
  }
}
