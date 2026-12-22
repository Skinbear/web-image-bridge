import { chromium, type Browser, type CDPSession } from 'playwright-core';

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
