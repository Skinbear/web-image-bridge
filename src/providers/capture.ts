/**
 * Network image capture: records image response bodies whose URL matches the provider's
 * patterns while a generation is running. Gives us the exact bytes the page received
 * (no re-download, no CORS), and a last-resort source when DOM detection fails.
 */
import type { Page, Response } from 'playwright-core';
import { detectImageExt } from '../utils/image.js';
import type { Logger } from '../utils/logger.js';

export interface CapturedImage {
  url: string;
  bytes: number;
  contentType: string;
  at: number;
}

export class NetworkImageCapture {
  private readonly bodies = new Map<string, Buffer>();
  private readonly meta = new Map<string, CapturedImage>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly include: RegExp[];
  private readonly exclude: RegExp[];
  private listener?: (r: Response) => void;

  constructor(
    private readonly page: Page,
    include: string[],
    exclude: string[],
    private readonly log: Logger,
    private readonly minBytes = 30 * 1024,
  ) {
    this.include = include.map((p) => new RegExp(p, 'i'));
    this.exclude = exclude.map((p) => new RegExp(p, 'i'));
  }

  start(): void {
    if (this.listener || !this.include.length) return;
    this.listener = (res) => {
      const url = res.url();
      if (!this.include.some((r) => r.test(url)) || this.exclude.some((r) => r.test(url))) return;
      const p = this.handle(res, url).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    };
    this.page.on('response', this.listener);
  }

  stop(): void {
    if (this.listener) this.page.off('response', this.listener);
    this.listener = undefined;
  }

  private async handle(res: Response, url: string): Promise<void> {
    try {
      if (res.status() < 200 || res.status() >= 300) return;
      const ct = (await res.headerValue('content-type')) || '';
      if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return;
      const body = await res.body();
      if (body.length < this.minBytes || !detectImageExt(body)) return;
      this.bodies.set(url, body);
      this.meta.set(url, { url, bytes: body.length, contentType: ct, at: Date.now() });
      this.log.debug(`captured image ${Math.round(body.length / 1024)}KB ${url.slice(0, 120)}`);
    } catch {
      /* body unavailable (redirect / cache / page closed) */
    }
  }

  /** Wait for in-flight body reads to finish. */
  async settle(timeoutMs = 5000): Promise<void> {
    if (!this.inflight.size) return;
    await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  /** Forget everything captured so far (e.g. after navigating to the conversation page). */
  clear(): void {
    this.bodies.clear();
    this.meta.clear();
  }

  get(url: string): Buffer | undefined {
    return this.bodies.get(url);
  }

  /** Captured images, largest first. */
  list(): CapturedImage[] {
    return [...this.meta.values()].sort((a, b) => b.bytes - a.bytes);
  }

  get size(): number {
    return this.bodies.size;
  }
}
