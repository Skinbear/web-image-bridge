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
import type { BrowserContext, Locator, Page, Request } from 'playwright-core';
import { ProviderError } from './types.js';
import { BaseProvider, sleep, type GenerationWait, type ImageCandidate } from './base.js';

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const CONV_PATH = new RegExp('/c/' + UUID + '(?:/|$)', 'i');
const CONV_REQUEST = new RegExp('/(?:backend-api|backend-anon)/(?:f/)?conversation/' + UUID + '(?:/|$)', 'i');

function currentConversation(page: Page): string | undefined {
  return new URL(page.url()).pathname.match(CONV_PATH)?.[1].toLowerCase();
}

/** The first 8 hex digits form a per-second counter. */
function idPrefix(id: string): number {
  return parseInt(id.slice(0, 8), 16);
}

// /images has a shared, lazily updated history. Claim one new conversation at a time
// per profile, retaining the last prefix even if another page has not seen it yet.
// The provider lock excludes submissions from other processes.
const lastSubmission = new WeakMap<BrowserContext, Promise<number>>();

export class ChatGPTProvider extends BaseProvider {
  constructor() {
    super('chatgpt', 512); // Skip blurred previews.
  }

  private async conversationIds(page: Page): Promise<string[]> {
    const ids = new Set<string>();
    for (const sel of this.cfg.conversationLinks ?? []) {
      const hrefs = await page
        .locator(sel)
        .evaluateAll((els) => els.map((e) => e.getAttribute('href') || ''))
        .catch(() => [] as string[]);
      for (const h of hrefs) {
        const id = h.split(/[?#]/, 1)[0].match(CONV_PATH)?.[1];
        if (id) ids.add(id.toLowerCase());
      }
    }
    return [...ids];
  }

  /** A virtualized sidebar can replace items without changing its length. Remember all
   * previously seen ids and wait for new ids to stop appearing. */
  private async waitForHistory(page: Page): Promise<Set<string>> {
    const deadline = Date.now() + 6000;
    const seen = new Set<string>();
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new ProviderError('SUBMIT_FAILED', 'chatgpt: page closed before submit');
      const previousSize = seen.size;
      for (const id of await this.conversationIds(page)) seen.add(id);
      if (seen.size !== previousSize) stableSince = Date.now();
      if (seen.size && Date.now() - stableSince >= 1200) break;
      await sleep(400);
    }
    return seen;
  }

  /** Only accept an id newer than all pre-submit history, from the URL, sidebar or API. */
  private async findNewConversation(page: Page, deadline: number, newestBefore: number, requests: Set<string>): Promise<string> {
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new ProviderError('NO_IMAGES', 'chatgpt: page closed after submit');
      const current = currentConversation(page);
      if (current && idPrefix(current) > newestBefore) return current;
      let newest: string | undefined;
      let prefix = newestBefore;
      for (const id of [...(await this.conversationIds(page)), ...requests]) {
        if (idPrefix(id) > prefix) {
          newest = id;
          prefix = idPrefix(id);
        }
      }
      if (newest) return newest;
      await this.throwIfQuotaExceeded(true);
      await sleep(Math.min(500, deadline - Date.now()));
    }
    throw new ProviderError('TIMEOUT', 'chatgpt: no new conversation found after submit');
  }

  private async submitForConversation(page: Page, input: Locator, wait: GenerationWait, previous: number) {
    const before = await this.waitForHistory(page);
    const newestBefore = Math.max(previous, ...Array.from(before, idPrefix));
    const requests = new Set<string>();
    const onRequest = (request: Request) => {
      const id = request.url().split(/[?#]/, 1)[0].match(CONV_REQUEST)?.[1];
      if (id) requests.add(id.toLowerCase());
    };

    page.on('request', onRequest);
    try {
      await this.submit(page, input);
      const deadline = Date.now() + wait.timeoutMs;
      wait.progress('Prompt submitted, waiting for a new conversation');
      const conversation = await this.findNewConversation(page, deadline, newestBefore, requests);
      return { conversation, deadline };
    } finally {
      page.off('request', onRequest);
    }
  }

  protected override async submitAndWait(page: Page, input: Locator, wait: GenerationWait): Promise<ImageCandidate[]> {
    const context = page.context();
    const previous = lastSubmission.get(context) ?? Promise.resolve(0);
    const submitted = previous.then((prefix) => this.submitForConversation(page, input, wait, prefix));
    // Release the next submit as soon as we know our id. A failed or canceled
    // submit must not poison the chain; drawing and downloading can overlap.
    lastSubmission.set(context, submitted.then(({ conversation }) => idPrefix(conversation), () => previous));
    const { conversation, deadline } = await submitted;

    // /images is a mixed gallery. Never collect there or use a late response from that
    // page as a result. Discovery, navigation and generation share a single deadline.
    if (currentConversation(page) !== conversation) {
      wait.progress('Following conversation /c/' + conversation);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ProviderError('TIMEOUT', 'chatgpt: timed out before opening the new conversation');
      try {
        await page.goto(new URL('/c/' + conversation, this.cfg.url).toString(), {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(this.cfg.timeouts.navigationMs, remaining),
        });
      } catch (e) {
        if (e instanceof Error && e.name === 'TimeoutError') throw new ProviderError('TIMEOUT', 'chatgpt: conversation navigation timed out');
        throw e;
      }
    }
    const assertConversation = () => {
      if (currentConversation(page) !== conversation) throw new ProviderError('NO_IMAGES', 'chatgpt: left the new conversation');
    };
    assertConversation();
    wait.capture.start();
    const images = await this.waitForImages(page, new Set(), { ...wait, timeoutMs: Math.max(0, deadline - Date.now()) });
    assertConversation();
    return images;
  }
}
