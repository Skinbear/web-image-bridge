/**
 * Browser downloads that work with a SHARED browser.
 *
 * The download directory and Browser.download* events are browser-wide. Attach with
 * noDefaults to keep other clients from changing the directory mid-download, and only
 * accept a download initiated by a frame belonging to this page.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { withCdp } from './cdp.js';

const log = createLogger('downloads');
export const DOWNLOAD_DIR = path.join(APP_HOME, 'run', 'downloads');

export interface ArmedDownload {
  /** Resolves with the downloaded bytes, or null (canceled / timed out / unsupported). */
  result: Promise<Buffer | null>;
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
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await browser.newBrowserCDPSession();
  const frames = new Set<string>();
  try {
    const { frameTree } = await withCdp(context.newCDPSession(page), (s) => s.send('Page.getFrameTree'));
    const add = (tree: typeof frameTree) => {
      frames.add(tree.frame.id);
      tree.childFrames?.forEach(add);
    };
    add(frameTree);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DOWNLOAD_DIR, eventsEnabled: true });
  } catch (error) {
    await cdp.detach().catch(() => undefined);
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
  cdp.on('Browser.downloadWillBegin', (e) => {
    if (guid || !frames.has(e.frameId) || !/^[a-zA-Z0-9_-]+$/.test(e.guid)) return;
    guid = e.guid;
    log.debug(`download started: ${e.suggestedFilename}`);
  });
  cdp.on('Browser.downloadProgress', (e) => {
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
    dispose: async () => {
      finish(null);
      await cdp.detach().catch(() => undefined);
    },
  };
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
