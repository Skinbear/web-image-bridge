/**
 * Network image capture: records image response bodies whose URL matches the provider's
 * patterns while a generation is running. Gives us the exact bytes the page received
 * (no re-download, no CORS), and a last-resort source when DOM detection fails.
 */
import type { Page, Request, Response } from 'playwright-core';
import { detectImageExt } from '../utils/image.js';
import type { Logger } from '../utils/logger.js';

export interface CapturedImage {
  url: string;
  bytes: number;
  contentType: string;
  at: number;
}

export class NetworkImageCapture {
  private readonly images = new Map<string, { body: Buffer; meta: CapturedImage }>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly include: RegExp[];
  private readonly exclude: RegExp[];
  private unsubscribe?: () => void;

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
    if (this.unsubscribe || !this.include.length) return;
    // A response can arrive long after a navigation. Only requests initiated while
    // recording belong to this generation, not ones still loading from the old page.
    const requests = new WeakSet<Request>();
    const onRequest = (req: Request) => {
      const url = req.url();
      if (this.include.some((r) => r.test(url)) && !this.exclude.some((r) => r.test(url))) requests.add(req);
    };
    const onResponse = (res: Response) => {
      if (!requests.has(res.request())) return;
      const p = this.handle(res, res.url()).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
    };
    this.page.on('request', onRequest);
    this.page.on('response', onResponse);
    this.unsubscribe = () => {
      this.page.off('request', onRequest);
      this.page.off('response', onResponse);
    };
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private async handle(res: Response, url: string): Promise<void> {
    try {
      if (res.status() < 200 || res.status() >= 300) return;
      const ct = (await res.headerValue('content-type'))?.toLowerCase() || '';
      if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return;
      const body = await res.body();
      if (body.length < this.minBytes || !detectImageExt(body)) return;
      this.images.set(url, { body, meta: { url, bytes: body.length, contentType: ct, at: Date.now() } });
      this.log.debug(`captured image ${Math.round(body.length / 1024)}KB ${url.slice(0, 120)}`);
    } catch {
      /* body unavailable (redirect / cache / page closed) */
    }
  }

  /** Wait for in-flight body reads to finish. */
  async settle(timeoutMs = 5000): Promise<void> {
    if (!this.inflight.size) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.allSettled(this.inflight), new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  get(url: string): Buffer | undefined {
    return this.images.get(url)?.body;
  }

  /** Captured images, largest first. */
  list(): CapturedImage[] {
    return Array.from(this.images.values(), (i) => i.meta).sort((a, b) => b.bytes - a.bytes);
  }

  get size(): number {
    return this.images.size;
  }
}
