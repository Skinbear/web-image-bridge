/**
 * Browser discovery + persistent session management.
 *
 * Priority:
 *   1. BROWSER_CDP_URL  -> attach to an already running debug browser
 *      BROWSER_PATH     -> custom executable
 *      BROWSER_CHANNEL  -> named browser (msedge / chrome / brave)
 *   2. Windows default browser (HKCU ... UrlAssociations\http\UserChoice ProgId)
 *   3. Fallback probe: msedge -> chrome -> brave standard install paths
 *
 * Each platform gets its own browser on its own profile dir: ~/.web-image-bridge/profiles/<browserId>
 * (see profiles.ts). It never collides with your daily Edge/Chrome profile lock or cookie encryption.
 *
 * The browser on such a profile is SHARED by all processes (see broker.ts / keeper.ts):
 * every session connects over CDP and works in its own tab, so CLI runs can go in parallel.
 * It runs without a window by default; see visibility.ts for the modes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import type { ProviderName } from '../providers/types.js';
import { createLogger } from '../utils/logger.js';
import { cdpUrlFor, ensureSharedBrowser, idleTimeoutMs, readRunInfo, type KeeperTarget } from './broker.js';
import { connect, withCdp } from './cdp.js';
import { folderIsKept } from './downloads.js';
import { browserIdFor, profileDirFor, programOf } from './profiles.js';
import { satisfies, VIEWPORT, type Visibility } from './visibility.js';

const log = createLogger('session');

export interface BrowserTarget extends KeeperTarget {
  cdpUrl?: string;
  source: 'env' | 'default-browser' | 'probe';
}

export interface OpenSessionOptions {
  /** Whose browser. */
  provider: ProviderName;
  /** How the browser must be shown; omit to accept whatever is running (headless when starting it). */
  visibility?: Visibility;
  /** Task-lock keys the caller holds (see queue.ts): while another task works in it, the browser is never restarted. */
  heldKeys?: string[];
}

export interface Session {
  target: BrowserTarget;
  browser: Browser;
  context: BrowserContext;
  profileDir: string | null;
  keeperPid?: number;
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

type BrowserKind = keyof typeof WIN_PATHS;

function candidatePaths(kind: BrowserKind): string[] {
  if (process.platform === 'win32') return WIN_PATHS[kind];
  if (process.platform === 'darwin') return MAC_PATHS[kind];
  return LINUX_PATHS[kind];
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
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

function targetFor(kind: BrowserKind, source: BrowserTarget['source']): BrowserTarget | undefined {
  const exe = candidatePaths(kind).find(isFile);
  const label = { msedge: 'Microsoft Edge', chrome: 'Google Chrome', brave: 'Brave' }[kind];
  return exe ? { id: kind, label, executablePath: exe, channel: kind, source } : undefined;
}

/** Avoid returning credentials, debugger tokens or private URL paths in logs and reports. */
export function displayEndpoint(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname) return url.protocol + '//' + url.host;
  } catch {
    // Keep unrecognized proxy syntax private as well.
  }
  return '(configured)';
}

/** The program that all platforms use, with the browser of ChatGPT. See `browserFor`. */
export function resolveBrowser(): BrowserTarget {
  const env = process.env;
  if (env.BROWSER_CDP_URL) {
    return { id: 'cdp', label: `CDP ${displayEndpoint(env.BROWSER_CDP_URL)}`, cdpUrl: env.BROWSER_CDP_URL, source: 'env' };
  }
  if (env.BROWSER_PATH) {
    const p = env.BROWSER_PATH;
    if (!isFile(p)) throw new Error(`BROWSER_PATH must point to a browser executable: ${p}`);
    const base = path.basename(p).toLowerCase();
    const id = base.includes('msedge') ? 'msedge' : base.includes('brave') ? 'brave' : base.includes('chrome') ? 'chrome' : 'custom';
    return { id, label: `Custom (${p})`, executablePath: p, source: 'env' };
  }
  if (env.BROWSER_CHANNEL) {
    const ch = env.BROWSER_CHANNEL.trim().toLowerCase();
    if (ch !== 'msedge' && ch !== 'chrome' && ch !== 'brave') {
      throw new Error(`Unsupported BROWSER_CHANNEL=${ch}. Choose msedge, chrome or brave, or use BROWSER_PATH for other builds.`);
    }
    const target = targetFor(ch, 'env');
    if (!target) throw new Error(`Cannot find the executable for BROWSER_CHANNEL=${ch}; set BROWSER_PATH.`);
    return target;
  }

  const progId = readDefaultBrowserProgId();
  if (progId) {
    let kind: BrowserKind | undefined;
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

/** The browser of one platform. */
export function browserFor(provider: ProviderName, program = resolveBrowser()): BrowserTarget {
  return { ...program, id: browserIdFor(program.id, provider) };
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

/**
 * After a click in a page that stands still, a hidden browser gives it no idle moment (`requestIdleCallback`) until it is
 * drawn again, for 20 s and more (Edge 159, 2027-01-02). Gemini shows an added file, and sends a prompt, only in such a moment.
 */
const KEEP_DRAWING = 'if (top === window) setInterval(() => requestAnimationFrame(() => {}), 250);';

const isEdge = (target: KeeperTarget) => programOf(target.id) === 'msedge' || /msedge/i.test(target.executablePath ?? '');

/**
 * Edge starts itself again on the first run of a profile when a process without a window started it, and
 * the process we know ends at once. The new one never opens the DevTools port, and a login window looks
 * closed while the user is still signing in. Playwright passes the same switch.
 */
export function sameProcessArgs(target: KeeperTarget): string[] {
  return isEdge(target) ? ['--edge-skip-compat-layer-relaunch'] : [];
}

/**
 * When one window downloads a file, Edge prepares its downloads panel in all the others. There it is a page that
 * never answers, and a program that connects while another task still works waits for it in vain.
 */
export function noDownloadsPanelArgs(target: KeeperTarget): string[] {
  return isEdge(target) ? ['--disable-features=msDownloadsHub'] : [];
}

export async function minimizeWindow(context: BrowserContext, page: Page): Promise<void> {
  try {
    await withCdp(context.newCDPSession(page), async (cdp) => {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    });
  } catch (e) {
    log.debug('minimize failed (ignored):', e);
  }
}

const targetIds = new WeakMap<Page, string>();
async function targetIdOf(context: BrowserContext, page: Page): Promise<string | null> {
  const cached = targetIds.get(page);
  if (cached) return cached;
  try {
    const { targetInfo } = await withCdp(context.newCDPSession(page), (s) => s.send('Target.getTargetInfo'));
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
  return withCdp(browser.newBrowserCDPSession(), async (cdp) => {
    const { targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      newWindow: visibility !== 'minimized',
      background: visibility === 'offscreen',
    });
    const deadline = Date.now() + 15_000;
    while (browser.isConnected() && Date.now() < deadline) {
      for (const p of context.pages()) {
        if ((await targetIdOf(context, p)) === targetId) return p;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    await cdp.send('Target.closeTarget', { targetId }).catch(() => undefined);
    throw new Error('New browser window did not show up');
  });
}

const used = new Set<string>();
/** Ids of the shared browsers this process has worked in (MCP shutdown only stops what it used). */
export const browsersUsedHere = (): string[] => [...used];

export async function openSession(opts: OpenSessionOptions): Promise<Session> {
  const target = browserFor(opts.provider);

  // Either a browser the user runs themselves (BROWSER_CDP_URL) or the shared bridge browser of this platform.
  const shared = !target.cdpUrl;
  const run = target.cdpUrl ? null : await ensureSharedBrowser(target, opts.visibility, opts.heldKeys);
  const visibility = run ? (run.visibility as Visibility) : null;
  const cdpUrl = target.cdpUrl ?? cdpUrlFor(run!);
  log.info(`Browser of ${opts.provider}: ${target.label} [source=${target.source}] visibility=${visibility ?? 'yours (BROWSER_CDP_URL)'}`);
  const browser = await connect(cdpUrl);
  if (run?.keepsDownloads) folderIsKept(browser);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => undefined);
    throw new Error('No default browser context available over CDP');
  }
  if (shared) used.add(target.id);
  if (shared) await context.addInitScript(STEALTH_INIT).catch(() => undefined);

  const mine = new Set<Page>();
  return {
    target,
    browser,
    context,
    profileDir: shared ? profileDirFor(target.id) : null,
    keeperPid: run?.keeperPid,
    visibility,
    newPage: async () => {
      const page = await openTaskPage(browser, context, visibility);
      mine.add(page);
      page.once('close', () => mine.delete(page));
      try {
        if (visibility === 'minimized') await minimizeWindow(context, page);
        if (visibility === 'headless' || visibility === 'offscreen') {
          await page.setViewportSize({ ...VIEWPORT });
          await page.addInitScript(KEEP_DRAWING);
        }
        return page;
      } catch (error) {
        await page.close().catch(() => undefined);
        throw error;
      }
    },
    // For connectOverCDP(), Playwright's close() disconnects this client. Never
    // send the CDP Browser.close command here, which would shut down every client.
    close: async () => {
      for (const p of [...mine]) await p.close().catch(() => undefined);
      await browser.close().catch(() => undefined);
    },
  };
}

/**
 * Login launcher: start the browser as a PLAIN process (no CDP pipe, no Playwright
 * default flags such as --no-sandbox / --enable-automation). Google refuses sign-in
 * ("此浏览器或应用可能不安全") in automation-controlled browsers, so sign-in must
 * happen in an uncontrolled instance on the same profile dir. Resolves when the
 * user closes the browser and the process exits (cookies are flushed on exit).
 */
export async function launchNativeForLogin(url: string, target: BrowserTarget): Promise<{ profileDir: string; exited: Promise<number | null> }> {
  if (target.cdpUrl) {
    throw new Error('BROWSER_CDP_URL is set: sign in directly in that browser instead of using "login".');
  }
  const exe = target.executablePath;
  if (!exe) throw new Error(`Cannot find the executable for ${target.label}; set BROWSER_PATH.`);
  const profileDir = profileDirFor(target.id);
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window', ...sameProcessArgs(target)];
  const proxyServer = process.env.PROXY_SERVER?.trim();
  if (proxyServer) args.push(`--proxy-server=${proxyServer}`);
  args.push(url);

  const { spawn } = await import('node:child_process');
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false, detached: false });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  log.info(`Native login browser started: ${exe} pid=${child.pid}`);
  return { profileDir, exited };
}

// ---------------------------------------------------------------------------
// Shared long-lived sessions (MCP server and studio keep each browser warm between calls)
// ---------------------------------------------------------------------------

interface Warm {
  session: Promise<Session>;
  connected?: Session;
  users: number;
  idleTimer?: NodeJS.Timeout;
}
const warm = new Map<string, Warm>();

/** Whoever is still using the session loses it. */
async function drop(key: string, cur: Warm): Promise<void> {
  if (warm.get(key) === cur) warm.delete(key);
  clearTimeout(cur.idleTimer);
  await cur.session.then((s) => s.close()).catch(() => undefined);
}

export async function acquireSharedSession(opts: OpenSessionOptions): Promise<Session> {
  // A browser of the user's own is one for all platforms.
  const key = process.env.BROWSER_CDP_URL ? 'cdp' : opts.provider;
  const known = warm.get(key);
  // The keeper may already have unpublished this browser for shutdown, before
  // Playwright emits 'disconnected'. Never reuse that connection for a new task.
  if (known && known.users === 0) {
    const s = known.connected;
    if (
      !s?.browser.isConnected() ||
      (s.keeperPid && readRunInfo(s.target.id)?.keeperPid !== s.keeperPid) ||
      (s.visibility && !satisfies(s.visibility, opts.visibility))
    ) await drop(key, known);
  }
  const cur = warm.get(key) ?? { session: openSession(opts), users: 0 };
  if (!warm.has(key)) {
    warm.set(key, cur);
    const forget = () => {
      clearTimeout(cur.idleTimer);
      if (warm.get(key) === cur) warm.delete(key);
    };
    cur.session.then((s) => {
      cur.connected = s;
      s.context.once('close', forget);
      s.browser.once('disconnected', forget);
    }).catch(forget);
  }
  clearTimeout(cur.idleTimer);
  cur.users++;
  const session = await cur.session;
  if (session.visibility && !satisfies(session.visibility, opts.visibility)) {
    releaseSharedSession(session);
    throw new Error(`The shared browser is busy in ${session.visibility} mode; requested ${opts.visibility}`);
  }
  return session;
}

export function releaseSharedSession(session: Session): void {
  const [key, cur] = [...warm].find(([, w]) => w.connected === session) ?? [];
  // A disconnected task may finish after a replacement has already been acquired.
  if (!key || !cur || cur.users === 0) return;
  cur.users--;
  if (cur.users === 0) {
    cur.idleTimer = setTimeout(() => {
      if (warm.get(key) !== cur || cur.users > 0) return;
      void drop(key, cur);
      log.info('Disconnected from shared browser after idle timeout');
    }, idleTimeoutMs(session.target.id));
    cur.idleTimer.unref?.();
  }
}

export async function closeSharedSessions(): Promise<void> {
  await Promise.all([...warm].map(([key, cur]) => drop(key, cur)));
}
