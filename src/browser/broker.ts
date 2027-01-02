/**
 * Shared-browser broker.
 *
 * Every platform has one browser (profiles.ts), shared by every web-image-bridge process (CLI runs in
 * parallel, the MCP server, inspect ...). The first caller spawns a detached *keeper* process which starts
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
import { readJson, writeJsonAtomic } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { platformOf, profileDirFor } from './profiles.js';
import { locksOn, waitForBrowser } from './queue.js';
import { pidAlive, withFileLock } from '../utils/file-lock.js';
import { satisfies, type Visibility } from './visibility.js';

const log = createLogger('broker');

export const RUN_DIR = path.join(APP_HOME, 'run');
/** A picture is done by then. A client does not wait much longer for an answer. */
const SWITCH_MS = 180_000;

/** BROWSER_IDLE_CLOSE_MS, called BROWSER_IDLE_MS up to 0.11, for all browsers. By default Flow's closes sooner than the others. */
export function idleTimeoutMs(browserId: string): number {
  const usual = platformOf(browserId) === 'flow' ? 120_000 : 300_000;
  const ms = Number(process.env.BROWSER_IDLE_CLOSE_MS || process.env.BROWSER_IDLE_MS || usual);
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647 ? ms : usual;
}

export interface RunInfo {
  keeperPid: number;
  browserPid: number;
  port: number;
  browserId: string;
  profileDir: string;
  visibility: string;
  startedAt: string;
  /** The keeper holds the download folder (since 0.7.0). */
  keepsDownloads?: boolean;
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function withLaunchLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  return withFileLock(launchLockFile(id), fn);
}

export async function cdpAlive(port: number, endpoint?: string): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    const version = (await res.json()) as { webSocketDebuggerUrl?: string };
    if (!res.ok || !version.webSocketDebuggerUrl) return false;
    const url = new URL(version.webSocketDebuggerUrl);
    return url.origin === `ws://127.0.0.1:${port}` &&
      url.pathname.startsWith('/devtools/browser/') && (!endpoint || url.pathname === endpoint);
  } catch {
    return false;
  }
}

export function readRunInfo(id: string): RunInfo | null {
  try {
    const info = readJson(runFile(id)) as RunInfo;
    if (info.browserId !== id || info.profileDir !== profileDirFor(id)) return null;
    return info;
  } catch {
    return null;
  }
}

export function writeRunInfo(info: RunInfo): void {
  writeJsonAtomic(runFile(info.browserId), info);
}

export function removeRunInfo(id: string, onlyIfKeeper?: number): void {
  const cur = readRunInfo(id);
  if (onlyIfKeeper !== undefined && cur?.keeperPid !== onlyIfKeeper) return;
  fs.rmSync(runFile(id), { force: true });
}

/** The running shared browser with this id, or null. */
export async function liveRunInfo(id: string): Promise<RunInfo | null> {
  const info = readRunInfo(id);
  if (!info || !pidAlive(info.keeperPid) || !pidAlive(info.browserPid)) return null;
  // A stale run file may refer to a port reused by an unrelated browser.
  try {
    const [port, endpoint] = fs.readFileSync(path.join(info.profileDir, 'DevToolsActivePort'), 'utf-8').split(/\r?\n/);
    if (Number(port) === info.port && endpoint && (await cdpAlive(info.port, endpoint))) return info;
  } catch {
    // Profile is no longer active.
  }
  return null;
}

/** All that run, also those of another program that was the default before. */
export async function runningBrowsers(): Promise<RunInfo[]> {
  const files = fs.existsSync(RUN_DIR) ? fs.readdirSync(RUN_DIR) : [];
  const ids = files.map((f) => /^browser-(.+)\.json$/.exec(f)?.[1]).filter((id) => id !== undefined);
  return (await Promise.all(ids.map(liveRunInfo))).filter((info) => info !== null);
}

export const cdpUrlFor = (info: RunInfo) => `http://127.0.0.1:${info.port}`;

/** Call inside the launch lock. A task that starts after unpublication must
 * wait for that lock, and an earlier task has already published its task lock. */
export function unpublishIfIdle(info: RunInfo, ownLocks: readonly string[] = []): boolean {
  removeRunInfo(info.browserId, info.keeperPid);
  if (!locksOn(info.browserId).some((l) => !l.waiting && (l.pid !== process.pid || !ownLocks.includes(l.key)))) return true;
  writeRunInfo(info);
  return false;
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
  child.once('error', (error) => log.error('could not start browser keeper', error));
  child.unref();
  return child.pid;
}

/**
 * The shared browser, started (via the keeper) when needed. Call it while holding a task lock
 * (`ownLocks` = keys held by the calling task).
 *
 * `wanted` = visibility the task needs; undefined = whatever is running (headless when starting).
 * A browser running in another mode is restarted as soon as no other task is using it. The run
 * file is taken away BEFORE looking at the locks: a task that locks later finds no browser and
 * waits for the launch lock, a task that locked earlier is seen here — so none is ever cut off.
 * Two tasks that both wait do not wait for each other: their locks say so. That is changed only
 * inside the launch lock, so a browser is never closed under a task that has just stopped waiting.
 */
export async function ensureSharedBrowser(
  target: KeeperTarget, wanted: Visibility | undefined, ownLocks: readonly string[] = [], patienceMs = SWITCH_MS,
): Promise<RunInfo> {
  const live = await liveRunInfo(target.id);
  if (live && satisfies(live.visibility, wanted)) return live;
  const visibility = wanted ?? 'headless';
  try {
    for (const started = Date.now(); ; await sleep(1000)) {
      const { info, busy } = await startOrSwitch(target, wanted, visibility, ownLocks);
      if (info) return info;
      const problem = `The shared browser is busy in ${busy} mode; requested ${visibility}`;
      const waited = Date.now() - started;
      if (waited >= patienceMs) throw new Error(problem);
      if (waited < 1000) log.info(`${problem}. Waiting for the other tasks`);
    }
  } finally {
    waitForBrowser(ownLocks, false);
  }
}

/** `busy`: other tasks use it in this mode, which is not the wanted one. */
function startOrSwitch(
  target: KeeperTarget, wanted: Visibility | undefined, visibility: Visibility, ownLocks: readonly string[],
): Promise<{ info?: RunInfo; busy?: string }> {
  return withLaunchLock(target.id, async () => {
    const again = await liveRunInfo(target.id);
    const other = !!again && !satisfies(again.visibility, wanted);
    if (other && !unpublishIfIdle(again, ownLocks)) {
      waitForBrowser(ownLocks, true);
      return { busy: again.visibility };
    }
    waitForBrowser(ownLocks, false);
    if (again) {
      if (!other) return { info: again };
      log.info(`restarting the idle shared browser: ${again.visibility} -> ${visibility}`);
      await closeBrowser(again);
    }
    // An entry that is left stays until the new browser writes its own. It may belong to one that only was too slow to
    // answer: without it, that one would hold the profile, and nobody could find it any more (2027-01-02).
    fs.rmSync(keeperErrorFile(target.id), { force: true });

    const keeperPid = spawnKeeper({ WIB_KEEPER_TARGET: JSON.stringify(target), WIB_KEEPER_VISIBILITY: visibility });
    log.info(`Starting shared browser (keeper pid=${keeperPid}, visibility=${visibility})`);

    const deadline = Date.now() + 90_000; // keeper may retry the launch once (2 x 30 s)
    while (Date.now() < deadline) {
      await sleep(400);
      const info = await liveRunInfo(target.id);
      if (info && satisfies(info.visibility, wanted)) return { info };
      if (fs.existsSync(keeperErrorFile(target.id))) {
        throw new Error(fs.readFileSync(keeperErrorFile(target.id), 'utf-8'));
      }
      if (!pidAlive(keeperPid)) throw new Error('The browser keeper process exited unexpectedly (see ~/.web-image-bridge/logs).');
    }
    throw new Error('Timed out waiting for the shared browser to start');
  });
}

async function stopUnderLaunchLock(id: string, force: boolean, ownLocks?: readonly string[]): Promise<boolean> {
  const info = await liveRunInfo(id);
  if (!info) return false;
  if (force) removeRunInfo(id, info.keeperPid);
  else if (!unpublishIfIdle(info, ownLocks)) throw new Error('The shared browser is busy');
  await closeBrowser(info);
  return true;
}

/** Only an explicit CLI stop can interrupt a task. */
export async function stopSharedBrowser(id: string, { force = false } = {}): Promise<boolean> {
  return withLaunchLock(id, () => stopUnderLaunchLock(id, force));
}

/** Keep the profile reserved from idle shutdown until the native login process exits.
 * A competing keeper or login window must wait for the browser to flush its cookies. */
export function withLoginWindow<T>(id: string, fn: (stopped: boolean) => Promise<T>, ownLocks?: readonly string[]): Promise<T> {
  return withLaunchLock(id, async () => fn(await stopUnderLaunchLock(id, false, ownLocks)));
}

/** Ask the verified browser to flush cookies and exit. Only its keeper owns a
 * child process handle; never terminate a PID taken from an old JSON file. */
async function closeBrowser(info: RunInfo): Promise<void> {
  try {
    const { connect } = await import('./cdp.js');
    const browser = await connect(cdpUrlFor(info), 10_000);
    try {
      const s = await browser.newBrowserCDPSession();
      await s.send('Browser.close');
    } finally {
      await browser.close().catch(() => undefined);
    }
  } catch (e) {
    // Closing the browser can disconnect CDP before the reply arrives.
    log.debug('CDP close ended', e);
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && pidAlive(info.browserPid)) await sleep(300);
  if (pidAlive(info.browserPid)) {
    if (pidAlive(info.keeperPid)) writeRunInfo(info);
    throw new Error('The shared browser is busy and did not close within 10 seconds');
  }
}
