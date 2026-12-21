/**
 * Browser downloads that work with a SHARED browser.
 *
 * Playwright points the browser's (global) download directory at its own temp dir when it
 * connects, so with several processes attached the LAST one to connect owns every download —
 * and its dir is deleted when it exits (Playwright's download.path() then gives ENOENT).
 *
 * armDownload() re-points the download directory, right before the click, at a fixed shared
 * dir (~/.web-image-bridge/run/downloads) through this process's own browser CDP session, and
 * follows the Browser.download* events of that session. Native downloads are serialized by the
 * per-provider lock, so the next download that begins is ours.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CDPSession, Page } from 'playwright-core';
import { APP_HOME, createLogger } from '../utils/logger.js';

const log = createLogger('downloads');
export const DOWNLOAD_DIR = path.join(APP_HOME, 'run', 'downloads');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ArmedDownload {
  /** Resolves with the downloaded bytes, or null (canceled / timed out / unsupported). */
  result: Promise<Buffer | null>;
  dispose: () => Promise<void>;
}

async function readWhenReady(file: string): Promise<Buffer | null> {
  for (let i = 0; i < 20; i++) {
    try {
      const buf = fs.readFileSync(file);
      fs.rmSync(file, { force: true });
      return buf;
    } catch {
      await sleep(250);
    }
  }
  return null;
}

/** Call BEFORE the click that starts the download. */
export async function armDownload(page: Page, timeoutMs = 90_000): Promise<ArmedDownload> {
  const browser = page.context().browser();
  if (!browser) {
    // Not a CDP-connected browser: Playwright's own download handling is reliable there.
    const result = page
      .waitForEvent('download', { timeout: timeoutMs })
      .then((d) => d.path())
      .then((f) => (f ? fs.readFileSync(f) : null))
      .catch(() => null);
    return { result, dispose: async () => undefined };
  }

  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp: CDPSession = await browser.newBrowserCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DOWNLOAD_DIR, eventsEnabled: true });

  let guid: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const result = new Promise<Buffer | null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    cdp.on('Browser.downloadWillBegin', (e: { guid: string; url: string; suggestedFilename: string }) => {
      if (guid) return;
      guid = e.guid;
      log.debug(`download started: ${e.suggestedFilename} (${e.url.slice(0, 100)})`);
    });
    cdp.on('Browser.downloadProgress', (e: { guid: string; state: string }) => {
      if (!guid || e.guid !== guid) return;
      if (e.state === 'completed') readWhenReady(path.join(DOWNLOAD_DIR, guid)).then(resolve);
      else if (e.state === 'canceled') {
        log.warn('download was canceled by the browser');
        resolve(null);
      }
    });
  });
  return {
    result,
    dispose: async () => {
      if (timer) clearTimeout(timer);
      await cdp.detach().catch(() => undefined);
    },
  };
}

/** Remove leftovers of interrupted downloads (called by the keeper on start). */
export function clearDownloadDir(): void {
  fs.rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
}
