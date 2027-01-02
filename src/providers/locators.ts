import type { Locator, Page } from 'playwright-core';
import type { Logger } from '../utils/logger.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Nobody takes the same time twice: up to 25 % less or more. */
export const jitter = (ms: number): number => Math.round(ms * (0.75 + Math.random() * 0.5));

/** Returns the first visible locator among candidates, polling until timeout. */
export async function firstVisible(page: Page | Locator, selectors: string[], timeoutMs: number, pollMs = 300): Promise<Locator | null> {
  if (!selectors.length) return null;
  const deadline = Date.now() + timeoutMs;
  do {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).filter({ visible: true }).first();
        if (await loc.isVisible()) return loc;
      } catch {
        /* invalid selector or detached: ignore */
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(remaining, pollMs));
  } while (Date.now() < deadline);
  return null;
}

export async function anyVisible(page: Page, selectors: string[]): Promise<boolean> {
  return (await firstVisible(page, selectors, 0)) !== null;
}

/**
 * A pause that ends as soon as the page is closed: that is how a task is cancelled (runner.ts). A load that is cut off by
 * it fails some ms earlier, with net::ERR_ABORTED, so isClosed() alone cannot tell when the pause begins.
 */
function restOn(page: Page, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (page.isClosed()) return resolve();
    const end = () => {
      clearTimeout(timer);
      page.off('close', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    page.on('close', end);
  });
}

export interface PageLoad {
  /** The platform, for the message. */
  name: string;
  log: Logger;
  timeouts: { navigationMs: number; pauseMs: number };
  /** All tries together end by then. */
  deadline?: number;
}

/**
 * Opens an address. Behind a proxy the connection drops now and then (2026-12-27): then the same address is loaded again,
 * three times at most. Loading sends nothing, so it may also be used to get back to a chat whose prompt has gone out.
 */
export async function loadPage(page: Page, url: string, { name, log, timeouts, deadline = Infinity }: PageLoad): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      // 0 would mean that there is no limit.
      const timeout = Math.max(1, Math.min(timeouts.navigationMs, deadline - Date.now()));
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      return;
    } catch (e) {
      const problem = /net::ERR_\w+/.exec(String(e))?.[0];
      if (!problem) throw e;
      const rest = jitter(6 * tries * timeouts.pauseMs);
      if (tries === 4 || Date.now() + rest >= deadline) throw new Error(`${name}: the page cannot be loaded: ${problem}`, { cause: e });
      // The browser would load its error page again by itself, a second later, and cut off the next try (2026-12-27).
      await page.goto('about:blank').catch(() => undefined);
      await restOn(page, rest);
      // Of a closed page the next load says at once that it is closed.
      if (!page.isClosed()) log.warn(`${problem}: loading the page again`);
    }
  }
}
