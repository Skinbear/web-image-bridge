import type { Locator, Page } from 'playwright-core';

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
