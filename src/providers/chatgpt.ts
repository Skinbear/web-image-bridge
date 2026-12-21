/**
 * ChatGPT web image generation: https://chatgpt.com/images/
 *
 * Calibrated facts (2026-12-20, zh-CN):
 * - prompt: form div.ProseMirror[contenteditable][role=textbox], aria-label "描述新图像"
 * - empty composer shows "开始语音" in the submit slot -> base.submit waits for the send button, Enter fallback
 * - <form> holds 4 hidden file inputs (拍照 / 附加照片或视频 / 添加照片 / 附加文件) -> target
 *   aria-label="添加照片" with .first() (no strict-mode clash); "+" menu filechooser as fallback
 * - after submit the URL STAYS on /images/: the page switches to the "我的" tab, whose first tile is
 *   button[aria-label="打开正在生成的图像"] > [aria-busy=true][aria-label="正在生成图像…"] with a "42%" badge,
 *   followed by the user's OLD images (estuary "#md" thumbnails). Those must never be taken as results,
 *   so we follow the new conversation (/c/<id>, appears in the sidebar immediately) and wait there,
 *   where only this generation's images exist.
 * - conversation ids are time-ordered: the first 8 hex digits grow by 1 per second (two submits 93 s apart
 *   differ by 0x5d). A conversation created by THIS submit must therefore have a larger prefix than every
 *   conversation that existed before. The sidebar history loads lazily, so we also wait for it before submit
 *   (otherwise the previous run's conversation looks "new" — seen on 2026-12-20).
 * - conversation page (2026-12-20): no data-message-author-role / <article>; results are
 *   [data-testid=generated-image-gallery] [data-testid=generated-image-preview] img[alt="已生成图像 N"] (blob: src)
 * - the Discover gallery uses images.openai.com/static-rsc-* -> excluded by imageSrcExclude
 * - model picker: button[aria-label="选择 ChatGPT 模型"] (shows "Instant"/"即时")
 */
import type { Locator, Page, Request } from 'playwright-core';
import { BaseProvider, sleep, type ImageCandidate } from './base.js';
import type { NetworkImageCapture } from './capture.js';

/** First 8 hex digits of a conversation id: a per-second, monotonically increasing counter. */
function idPrefix(id: string): number {
  const n = parseInt(id.slice(0, 8), 16);
  return Number.isFinite(n) ? n : 0;
}

const CONV_ID_RE = /\/(?:backend-api|backend-anon)\/(?:f\/)?conversation\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export class ChatGPTProvider extends BaseProvider {
  readonly name = 'chatgpt' as const;

  private convBefore = new Set<string>();
  private maxPrefixBefore = 0;
  private convFromNetwork = new Set<string>();
  private requestListener?: (r: Request) => void;

  constructor() {
    super();
    this.init();
  }

  /** ChatGPT streams a blurred low-res preview first; require a reasonably sized final image. */
  protected override isFinalImage(img: ImageCandidate): boolean {
    return img.complete && img.width >= 512 && img.height >= 512;
  }

  /** The /images page sometimes opens a "what's new" dialog over the composer. */
  protected override async openFresh(page: Page): Promise<void> {
    await super.openFresh(page);
    for (const sel of ["[role='dialog'] button[data-testid='close-button']", "[role='dialog'] button[aria-label='Close' i]", "[role='dialog'] button[aria-label='关闭']"]) {
      const b = page.locator(sel).first();
      if (await b.isVisible().catch(() => false)) await b.click().catch(() => undefined);
    }
  }

  private async conversationIds(page: Page): Promise<string[]> {
    const ids = new Set<string>();
    for (const sel of this.cfg.conversationLinks ?? []) {
      const hrefs = await page
        .locator(sel)
        .evaluateAll((els) => els.map((e) => e.getAttribute('href') || ''))
        .catch(() => [] as string[]);
      for (const h of hrefs) {
        const m = h.match(/\/c\/([0-9a-f-]{36})/i);
        if (m) ids.add(m[1]);
      }
    }
    return [...ids];
  }

  /** Wait (bounded) until the lazily loaded sidebar history is present and has stopped growing. */
  private async waitForHistory(page: Page, maxMs = 6000): Promise<string[]> {
    const deadline = Date.now() + maxMs;
    let last = await this.conversationIds(page);
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      await sleep(400);
      const cur = await this.conversationIds(page);
      if (cur.length !== last.length) {
        last = cur;
        stableSince = Date.now();
      } else if (cur.length > 0 && Date.now() - stableSince >= 1200) {
        break;
      }
    }
    return last;
  }

  /** Remember existing conversations and watch requests for the new conversation id, then submit. */
  protected override async submit(page: Page, input: Locator): Promise<void> {
    const before = await this.waitForHistory(page);
    this.convBefore = new Set(before);
    this.maxPrefixBefore = Math.max(0, ...before.map(idPrefix));
    this.log.debug(`conversations before submit: ${before.length}, newest prefix ${this.maxPrefixBefore.toString(16)}`);
    this.convFromNetwork = new Set();
    this.requestListener = (r: Request) => {
      const m = r.url().match(CONV_ID_RE);
      if (m && !this.convBefore.has(m[1])) this.convFromNetwork.add(m[1]);
    };
    page.on('request', this.requestListener);
    await super.submit(page, input);
  }

  /** Is this id plausibly created by our submit (unknown before, and newer than everything known)? */
  private isNewer(id: string): boolean {
    if (this.convBefore.has(id)) return false;
    return this.maxPrefixBefore === 0 || idPrefix(id) > this.maxPrefixBefore;
  }

  /** Find the conversation created by this submission (URL, sidebar, network), newest first. */
  private async findNewConversation(page: Page, timeoutMs: number): Promise<string | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const m = page.url().match(/\/c\/([0-9a-f-]{36})/i);
      if (m && this.isNewer(m[1])) return m[1];
      const candidates = [...(await this.conversationIds(page)), ...this.convFromNetwork].filter((id) => this.isNewer(id));
      if (candidates.length) {
        candidates.sort((a, b) => idPrefix(b) - idPrefix(a));
        return candidates[0];
      }
      await this.throwIfQuotaExceeded(true); // a rejected prompt never gets a conversation
      await sleep(500);
    }
    return null;
  }

  protected override async waitForImages(
    page: Page,
    baseline: Set<string>,
    timeoutMs: number,
    progress: (m: string) => void,
    capture: NetworkImageCapture,
  ): Promise<ImageCandidate[]> {
    const started = Date.now();
    try {
      const conv = await this.findNewConversation(page, 30_000);
      if (conv) {
        const alreadyThere = page.url().includes(`/c/${conv}`);
        if (!alreadyThere) {
          progress(`Following conversation /c/${conv}`);
          await page.goto(new URL(`/c/${conv}`, page.url()).toString(), {
            waitUntil: 'domcontentloaded',
            timeout: this.cfg.timeouts.navigationMs,
          });
        }
        // Everything captured on /images (old library thumbnails) is irrelevant now.
        capture.clear();
        const remaining = Math.max(30_000, timeoutMs - (Date.now() - started));
        // Fresh conversation page: every assistant image here belongs to this generation.
        return await super.waitForImages(page, alreadyThere ? baseline : new Set(), remaining, progress, capture);
      }
      // Fallback: stay on /images. The "我的" grid has loaded the user's old images by now —
      // treat everything currently present as baseline and forget earlier network captures.
      this.log.warn('new conversation not found; waiting on the /images page (results may be thumbnails)');
      const now = new Set([...baseline, ...(await this.collectImages(page)).map((i) => i.src)]);
      capture.clear();
      return await super.waitForImages(page, now, Math.max(30_000, timeoutMs - (Date.now() - started)), progress, capture);
    } finally {
      if (this.requestListener) page.off('request', this.requestListener);
      this.requestListener = undefined;
    }
  }
}
