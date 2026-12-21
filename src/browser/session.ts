/**
 * Browser discovery + persistent session management.
 *
 * Priority:
 *   1. BROWSER_CDP_URL  -> attach to an already running debug browser
 *      BROWSER_PATH     -> custom executable
 *      BROWSER_CHANNEL  -> playwright channel (msedge / chrome / chrome-beta ...)
 *   2. Windows default browser (HKCU ... UrlAssociations\http\UserChoice ProgId)
 *   3. Fallback probe: msedge -> chrome -> brave standard install paths
 *
 * Each browser gets its own profile dir: ~/.web-image-bridge/profiles/<browserId>
 * so it never collides with your daily Edge/Chrome profile lock or cookie encryption.
 *
 * The browser on that profile is SHARED by all processes (see broker.ts / keeper.ts):
 * every session connects over CDP and works in its own tab, so CLI runs can go in parallel.
 * It runs without a window by default; see visibility.ts for the modes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { cdpUrlFor, ensureSharedBrowser } from './broker.js';
import { satisfies, VIEWPORT, type Visibility } from './visibility.js';

const log = createLogger('session');

export interface BrowserTarget {
  /** Used as the profile directory name. */
  id: string;
  label: string;
  channel?: string;
  executablePath?: string;
  cdpUrl?: string;
  source: 'env' | 'default-browser' | 'probe';
}

export interface OpenSessionOptions {
  /** How the browser must be shown; omit to accept whatever is running (headless when starting it). */
  visibility?: Visibility;
  /** Task-lock keys the caller holds (see queue.ts): with any other lock held, the browser is never restarted. */
  heldKeys?: string[];
}

export interface Session {
  target: BrowserTarget;
  browser: Browser;
  context: BrowserContext;
  profileDir: string | null;
  /** Mode the browser is really running in (null: BROWSER_CDP_URL). */
  visibility: Visibility | null;
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const PF = process.env['ProgramFiles'] || 'C:\\Program Files';
const PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

const WIN_PATHS: Record<'msedge' | 'chrome' | 'brave', string[]> = {
  msedge: [
    path.join(PF86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(PF, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ],
  chrome: [
    path.join(PF, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(PF86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ],
  brave: [
    path.join(PF, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(PF86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(LOCALAPPDATA, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  ],
};

const MAC_PATHS: Record<'msedge' | 'chrome' | 'brave', string[]> = {
  msedge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  brave: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
};

const LINUX_PATHS: Record<'msedge' | 'chrome' | 'brave', string[]> = {
  msedge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
  chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  brave: ['/usr/bin/brave-browser'],
};

function candidatePaths(kind: 'msedge' | 'chrome' | 'brave'): string[] {
  if (process.platform === 'win32') return WIN_PATHS[kind];
  if (process.platform === 'darwin') return MAC_PATHS[kind];
  return LINUX_PATHS[kind];
}

function findExecutable(kind: 'msedge' | 'chrome' | 'brave'): string | undefined {
  return candidatePaths(kind).find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/** Read Windows default http handler ProgId, e.g. "MSEdgeHTM", "ChromeHTML", "BraveHTML". */
export function readDefaultBrowserProgId(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', '/v', 'ProgId'],
      { encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const m = out.match(/ProgId\s+REG_SZ\s+(\S+)/i);
    return m?.[1];
  } catch {
    return undefined;
  }
}

function targetFor(kind: 'msedge' | 'chrome' | 'brave', source: BrowserTarget['source']): BrowserTarget | undefined {
  const exe = findExecutable(kind);
  if (kind === 'brave') {
    return exe ? { id: 'brave', label: 'Brave', executablePath: exe, source } : undefined;
  }
  // For Edge/Chrome prefer the explicit path when we found one (works even when
  // playwright's channel lookup differs), otherwise fall back to the channel name.
  const label = kind === 'msedge' ? 'Microsoft Edge' : 'Google Chrome';
  if (exe) return { id: kind, label, executablePath: exe, channel: kind, source };
  return undefined;
}

export function resolveBrowser(): BrowserTarget {
  const env = process.env;
  if (env.BROWSER_CDP_URL) {
    return { id: 'cdp', label: `CDP ${env.BROWSER_CDP_URL}`, cdpUrl: env.BROWSER_CDP_URL, source: 'env' };
  }
  if (env.BROWSER_PATH) {
    const p = env.BROWSER_PATH;
    if (!fs.existsSync(p)) throw new Error(`BROWSER_PATH does not exist: ${p}`);
    const base = path.basename(p).toLowerCase();
    const id = base.includes('msedge') ? 'msedge' : base.includes('brave') ? 'brave' : base.includes('chrome') ? 'chrome' : 'custom';
    return { id, label: `Custom (${p})`, executablePath: p, source: 'env' };
  }
  if (env.BROWSER_CHANNEL) {
    const ch = env.BROWSER_CHANNEL;
    const id = ch.replace(/[^a-z0-9-]/gi, '_');
    return { id, label: `channel:${ch}`, channel: ch, source: 'env' };
  }

  const progId = readDefaultBrowserProgId();
  if (progId) {
    let kind: 'msedge' | 'chrome' | 'brave' | undefined;
    if (/^MSEdge/i.test(progId)) kind = 'msedge';
    else if (/^Chrome/i.test(progId)) kind = 'chrome';
    else if (/^Brave/i.test(progId)) kind = 'brave';
    if (kind) {
      const t = targetFor(kind, 'default-browser');
      if (t) return t;
      log.warn(`Default browser ProgId=${progId} but executable not found, probing others`);
    } else {
      log.info(`Default browser ProgId=${progId} is not a supported Chromium browser, probing`);
    }
  }

  for (const kind of ['msedge', 'chrome', 'brave'] as const) {
    const t = targetFor(kind, 'probe');
    if (t) return t;
  }
  throw new Error(
    'No Chromium-based browser found (Edge / Chrome / Brave). Install one, or set BROWSER_PATH / BROWSER_CHANNEL / BROWSER_CDP_URL.',
  );
}

export function profileDirFor(target: BrowserTarget): string {
  return path.join(APP_HOME, 'profiles', target.id);
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

export const STEALTH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
  // "Restore pages?" after a crash opens a bubble on screen even when the window is off-screen
  '--hide-crash-restore-bubble',
  // keep timers / rendering alive while off-screen, minimized or in background tabs
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
];

const STEALTH_INIT = `
try {
  Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true });
} catch (e) {}
`;

async function minimizeWindow(context: BrowserContext, page: Page): Promise<void> {
  try {
    const cdp = await context.newCDPSession(page);
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await cdp.detach().catch(() => undefined);
  } catch (e) {
    log.debug('minimize failed (ignored):', e);
  }
}

const targetIds = new WeakMap<Page, string>();
async function targetIdOf(context: BrowserContext, page: Page): Promise<string | null> {
  const cached = targetIds.get(page);
  if (cached) return cached;
  try {
    const cdp = await context.newCDPSession(page);
    const { targetInfo } = (await cdp.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
    await cdp.detach().catch(() => undefined);
    targetIds.set(page, targetInfo.targetId);
    return targetInfo.targetId;
  } catch {
    return null;
  }
}

/**
 * Open a page for one task and return exactly that page. Other processes connected to the same
 * browser see every new page too, so the page is matched by its CDP target id.
 *
 * Every task gets a window of its own (except in minimized mode, which keeps to one taskbar
 * button): a tab that shares its window is throttled as soon as another task's tab covers it.
 * Headless windows do not exist on screen; off-screen ones are created without activation, or
 * they would steal the focus from whatever the user is typing in.
 */
async function openTaskPage(browser: Browser, context: BrowserContext, visibility: Visibility | null): Promise<Page> {
  try {
    const cdp = await browser.newBrowserCDPSession();
    const { targetId } = (await cdp.send('Target.createTarget', {
      url: 'about:blank',
      newWindow: visibility !== 'minimized',
      background: visibility === 'offscreen',
    })) as { targetId: string };
    await cdp.detach().catch(() => undefined);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      for (const p of context.pages()) {
        if ((await targetIdOf(context, p)) === targetId) return p;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('new window did not show up');
  } catch (e) {
    log.debug('Target.createTarget failed, falling back to a tab', e);
    return context.newPage();
  }
}

let usedShared = false;
/** Whether this process has worked in the shared browser (MCP shutdown only stops what it used). */
export function sharedBrowserUsedHere(): boolean {
  return usedShared;
}

export async function openSession(opts: OpenSessionOptions = {}): Promise<Session> {
  const target = resolveBrowser();

  // Either a browser the user runs themselves (BROWSER_CDP_URL) or the shared bridge browser.
  const shared = !target.cdpUrl;
  if (shared) usedShared = true;
  const run = target.cdpUrl ? null : await ensureSharedBrowser(target, opts.visibility, opts.heldKeys);
  const visibility = run ? (run.visibility as Visibility) : null;
  const cdpUrl = target.cdpUrl ?? cdpUrlFor(run!);
  log.info(`Browser: ${target.label} [source=${target.source}] visibility=${visibility ?? 'yours (BROWSER_CDP_URL)'}`);
  const browser: Browser = await chromium.connectOverCDP(cdpUrl, { timeout: 30_000 });
  const context = browser.contexts()[0] ?? (await browser.newContext());
  if (shared) await context.addInitScript(STEALTH_INIT).catch(() => undefined);

  const mine = new Set<Page>();
  return {
    target,
    browser,
    context,
    profileDir: shared ? profileDirFor(target) : null,
    visibility,
    newPage: async () => {
      const page = await openTaskPage(browser, context, visibility);
      mine.add(page);
      page.once('close', () => mine.delete(page));
      if (visibility === 'minimized') await minimizeWindow(context, page);
      if (visibility === 'headless' || visibility === 'offscreen') await page.setViewportSize({ ...VIEWPORT });
      return page;
    },
    // Close only our own windows, then disconnect. The browser itself stays up for other
    // processes; the keeper closes it after the idle timeout (or `web-image-bridge stop`).
    close: async () => {
      for (const p of [...mine]) await p.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
    },
  };
}

/** Executable for a target (channel-only targets are mapped to known install paths). */
export function executableFor(target: BrowserTarget): string | undefined {
  if (target.executablePath) return target.executablePath;
  const ch = target.channel ?? '';
  if (ch.startsWith('msedge')) return findExecutable('msedge');
  if (ch.startsWith('chrome')) return findExecutable('chrome');
  return undefined;
}

/**
 * Login launcher: start the browser as a PLAIN process (no CDP pipe, no Playwright
 * default flags such as --no-sandbox / --enable-automation). Google refuses sign-in
 * ("此浏览器或应用可能不安全") in automation-controlled browsers, so sign-in must
 * happen in an uncontrolled instance on the same profile dir. Resolves when the
 * user closes the browser and the process exits (cookies are flushed on exit).
 */
export async function launchNativeForLogin(urls: string[]): Promise<{ target: BrowserTarget; profileDir: string; exited: Promise<number | null>; pid?: number }> {
  const target = resolveBrowser();
  if (target.cdpUrl) {
    throw new Error('BROWSER_CDP_URL is set: sign in directly in that browser instead of using "login".');
  }
  const exe = executableFor(target);
  if (!exe) throw new Error(`Cannot find the executable for ${target.label}; set BROWSER_PATH.`);
  const profileDir = profileDirFor(target);
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window'];
  const proxyServer = process.env.PROXY_SERVER?.trim();
  if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
  args.push(...urls);

  const { spawn } = await import('node:child_process');
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false, detached: false });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  log.info(`Native login browser started: ${exe} pid=${child.pid}`);
  return { target, profileDir, exited, pid: child.pid };
}

// ---------------------------------------------------------------------------
// Shared long-lived session (MCP server keeps one browser warm between calls)
// ---------------------------------------------------------------------------

let shared: { session: Promise<Session>; users: number; idleTimer?: NodeJS.Timeout } | null = null;
const IDLE_MS = Number(process.env.BROWSER_IDLE_MS || 5 * 60_000);

export async function acquireSharedSession(opts: OpenSessionOptions = {}): Promise<Session> {
  // An idle connection to a browser in the wrong mode is dropped; openSession then restarts it.
  if (shared && shared.users === 0) {
    const cur = shared;
    const s = await cur.session.catch(() => null);
    if (shared === cur && cur.users === 0 && s?.visibility && !satisfies(s.visibility, opts.visibility)) await closeSharedSession();
  }
  if (!shared) {
    const p = openSession(opts);
    shared = { session: p, users: 0 };
    p.then((s) => {
      const reset = () => {
        if (shared && shared.session === p) shared = null;
      };
      s.context.on('close', reset);
      s.browser.on('disconnected', reset);
    }).catch(() => {
      if (shared && shared.session === p) shared = null;
    });
  }
  const cur = shared;
  if (cur.idleTimer) clearTimeout(cur.idleTimer);
  cur.users++;
  try {
    return await cur.session;
  } catch (e) {
    cur.users--;
    throw e;
  }
}

export function releaseSharedSession(): void {
  const cur = shared;
  if (!cur) return;
  cur.users = Math.max(0, cur.users - 1);
  if (cur.users === 0) {
    cur.idleTimer = setTimeout(() => {
      if (shared === cur && cur.users === 0) {
        shared = null;
        cur.session.then((s) => s.close()).catch(() => undefined);
        log.info('Disconnected from shared browser after idle timeout');
      }
    }, IDLE_MS);
    cur.idleTimer.unref?.();
  }
}

export async function closeSharedSession(): Promise<void> {
  const cur = shared;
  shared = null;
  if (cur) {
    if (cur.idleTimer) clearTimeout(cur.idleTimer);
    await cur.session.then((s) => s.close()).catch(() => undefined);
  }
}
