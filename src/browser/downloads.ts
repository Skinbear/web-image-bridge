/**
 * Browser downloads that work with a SHARED browser.
 *
 * The folder is a setting of the whole browser, and the browser drops it as soon as the connection that set it
 * ends. A task that is done would send the file of another one, which starts later, to the user's own download
 * folder. So the keeper sets it once, for as long as the browser runs, and a task only listens to its own page.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { pieceProblem } from '../utils/video.js';

const log = createLogger('downloads');
export const DOWNLOAD_DIR = path.join(APP_HOME, 'run', 'downloads');

/** Holds for as long as this session stays open. */
export async function setDownloadFolder(session: CDPSession): Promise<void> {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  await session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DOWNLOAD_DIR });
}

const kept = new WeakSet<Browser>();
/** The keeper of this browser has set the folder. */
export const folderIsKept = (browser: Browser): void => void kept.add(browser);

/** The user's own browser, or a keeper of an older version: this process sets the folder while a task waits for a file. */
const held = new WeakMap<Browser, { users: number; session: Promise<CDPSession> }>();

async function useFolder(browser: Browser): Promise<() => Promise<void>> {
  if (kept.has(browser)) return async () => undefined;
  const hold = held.get(browser) ?? {
    users: 0,
    session: browser.newBrowserCDPSession().then(async (session) => {
      await setDownloadFolder(session).catch(async (e) => {
        await session.detach().catch(() => undefined);
        throw e;
      });
      return session;
    }),
  };
  held.set(browser, hold);
  hold.users++;
  const release = async () => {
    if (--hold.users) return;
    held.delete(browser);
    await hold.session.then((session) => session.detach()).catch(() => undefined);
  };
  try {
    await hold.session;
  } catch (e) {
    await release();
    throw e;
  }
  return release;
}

export interface ArmedDownload {
  /** Resolves with the downloaded bytes, or null (canceled / timed out / unsupported). */
  result: Promise<Buffer | null>;
  /** The site has started to send the file. */
  begun: () => boolean;
  dispose: () => Promise<void>;
}

async function readWhenReady(file: string, signal: AbortSignal): Promise<Buffer | null> {
  for (let i = 0; i < 20 && !signal.aborted; i++) {
    try {
      return await fs.promises.readFile(file, { signal });
    } catch {
      if (!signal.aborted) await new Promise((r) => setTimeout(r, 250));
    }
  }
  return null;
}

/** Call BEFORE the click that starts the download. */
export async function armDownload(page: Page, timeoutMs = 90_000): Promise<ArmedDownload> {
  const context = page.context();
  const browser = context.browser();
  if (!browser) throw new Error('Native download requires a CDP browser');
  const release = await useFolder(browser);
  let cdp: CDPSession | undefined;
  try {
    // The events of a page: Browser.download* need the setting above, and would drop it again.
    cdp = await context.newCDPSession(page);
    await cdp.send('Page.enable');
  } catch (error) {
    await cdp?.detach().catch(() => undefined);
    await release();
    throw error;
  }

  let guid: string | undefined;
  const controller = new AbortController();
  let finish!: (buf: Buffer | null) => void;
  const result = new Promise<Buffer | null>((resolve) => (finish = resolve));
  const timer = setTimeout(() => finish(null), timeoutMs);
  void result.then(() => {
    clearTimeout(timer);
    controller.abort();
  });
  cdp.on('Page.downloadWillBegin', (e) => {
    if (guid || !/^[a-zA-Z0-9_-]+$/.test(e.guid)) return;
    guid = e.guid;
    log.debug(`download started: ${e.suggestedFilename}`);
  });
  cdp.on('Page.downloadProgress', (e) => {
    if (!guid || e.guid !== guid || controller.signal.aborted) return;
    if (e.state === 'completed') {
      const file = path.join(DOWNLOAD_DIR, guid);
      void readWhenReady(file, controller.signal).then((buf) => {
        finish(buf);
        if (buf) void fs.promises.rm(file, { force: true }).catch(() => undefined);
      });
    } else if (e.state === 'canceled') {
      log.warn('download was canceled by the browser');
      finish(null);
    }
  });
  return {
    result,
    begun: () => guid !== undefined,
    dispose: async () => {
      finish(null);
      await cdp.detach().catch(() => undefined);
      await release();
    },
  };
}

/**
 * The whole file at an address, with the cookies of the browser, or an error. What the player of a page has loaded is
 * no use: it asks for pieces (206).
 */
export async function fetchWhole(context: BrowserContext, url: string, timeoutMs = 300_000): Promise<Buffer> {
  const response = await context.request.get(url, { timeout: timeoutMs });
  try {
    const body = await response.body();
    const problem = pieceProblem(response.status(), response.headers(), body.length);
    if (problem) throw new Error(`the server did not send the whole file: ${problem}`);
    return body;
  } finally {
    // Playwright keeps the body until then.
    await response.dispose().catch(() => undefined);
  }
}

/** A different browser/profile may still be downloading into this directory. */
export function pruneDownloads(): void {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cutoff = Date.now() - 60 * 60_000;
  for (const entry of fs.readdirSync(DOWNLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(DOWNLOAD_DIR, entry.name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
    } catch {
      // Already read or still open in another process.
    }
  }
}
