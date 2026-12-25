import path from 'node:path';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core';

/** Attach to a running browser that other tasks use, too: none of its settings are changed. */
export function connect(url: string, timeout = 30_000): Promise<Browser> {
  // Playwright waits for every open page. One that never answers must not keep a new task out.
  // The option is missing in its types, but its own server uses it for the same reason.
  const options = { timeout, noDefaults: true, maxPageAttachTime: 5000 };
  return chromium.connectOverCDP(url, options);
}

/** One-shot CDP commands must detach even when the page disappears mid-command. */
export async function withCdp<T>(opening: Promise<CDPSession>, fn: (session: CDPSession) => Promise<T>): Promise<T> {
  const session = await opening;
  try {
    return await fn(session);
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** The browser reads the files from the disk by itself. `input`: what the page calls the file input. */
export async function giveFiles(page: Page, input: string, files: readonly string[]): Promise<void> {
  await withCdp(page.context().newCDPSession(page), async (cdp) => {
    const { result } = await cdp.send('Runtime.evaluate', { expression: input });
    await cdp.send('DOM.setFileInputFiles', { files: files.map((f) => path.resolve(f)), objectId: result.objectId });
  });
}
