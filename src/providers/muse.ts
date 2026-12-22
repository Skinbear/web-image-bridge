/**
 * Muse: https://muse.ai, Meta's personal agent. There is no picture or video page: both are made by
 * asking for them in a chat.
 *
 * Calibrated facts (signed in, headless, zh-CN and en UI, 2026-12-22):
 * - /thread/new is a side chat of its own. Its address becomes /thread/<id> a few seconds after sending, and the
 *   messages disappear for a moment. Several side chats work at the same time. Signed out: 401, then the start page.
 * - Labels are translated, the data-* hooks are not.
 * - The composer's <input type=file> takes pictures and clips. Each one is an <img src=blob:> once it is ready.
 * - A picture takes about 13 s (25 s with a reference). It arrives as a card in an answer, together with the text.
 * - A 4 s clip takes 1 to 1.5 min, 2 to 3 min when two are made at once. The answer ("I'll send it here") ends after
 *   10 s; the card comes with a new answer. In between only the status next to the avatar shows that Muse still works,
 *   so "no stop button" does not mean finished. That status belongs to the chat: while two pictures and two clips
 *   were made in others, a chat with nothing to do said "connected".
 * - A card shows a small preview. The original (WebP 1408×1760, MP4 1280×720 with sound) comes from the card's
 *   context menu, or from the viewer that a click opens. Muse sends 170 to 600 KB/s: 7 to 30 s for a clip.
 */
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { armDownload } from '../browser/downloads.js';
import { validateImage } from '../utils/image.js';
import { InvalidInputError } from '../utils/input.js';
import { validateVideo } from '../utils/video.js';
import { anyVisible, BaseProvider, firstVisible, sleep, type GenerationWait, type ImageCandidate } from './base.js';
import { ProviderError, type GenerateOptions, type MediaKind, type RunHooks } from './types.js';

/** The page hands a file over in pieces of this size. */
const PIECE = 3 * 1024 * 1024;
const DOWNLOAD_MS: Record<MediaKind, number> = { image: 90_000, video: 300_000 };

/** Where the page shows the user's own chats and tasks. */
const PRIVATE = '[data-message-item], [data-hatch-status-panel-card], [data-testid="hatch-side-chats-panel-shell"]';

type Held = { wibFile?: Blob };

export class MuseProvider extends BaseProvider {
  constructor() {
    super('muse', 1);
  }

  private get cards(): string[] {
    return (this.kind === 'video' ? this.cfg.generatedVideo : this.cfg.generatedImage) ?? [];
  }

  /** The prompt box is there before the page reacts to it. */
  protected override async waitForPromptOrLogin(page: Page): Promise<Locator> {
    const input = await super.waitForPromptOrLogin(page).catch(async (e) => {
      // First steps that are not finished, a country without Muse ...: only the page can tell.
      if (e instanceof ProviderError && e.code === 'PROMPT_NOT_FOUND' && !await page.locator(PRIVATE).count().catch(() => 1)) {
        e.reply = await this.textOf(page.locator('body'));
      }
      throw e;
    });
    const ready = this.cfg.pageReady?.join(',');
    if (ready) await page.locator(ready).first().waitFor({ state: 'attached', timeout: 10_000 }).catch(() => this.log.warn('the page did not report that it is ready'));
    return input;
  }

  protected override async selectModel(_page: Page, _input: Locator, _opts: GenerateOptions, hooks: RunHooks): Promise<string[]> {
    if (hooks.requireSelection) throw new InvalidInputError('Muse 会自己选用模型，没有模型或推理强度可选。请改为「跟随网页」。');
    return ['Muse chooses its model by itself; mode ignored'];
  }

  /** There is nothing to choose from. */
  override async listModels(): Promise<string[]> {
    return [];
  }

  protected override buildPrompt(opts: GenerateOptions): string {
    const t = this.cfg.taskPrompt;
    if (!t) return super.buildPrompt(opts);
    const details = [
      opts.durationSec && this.kind === 'video' ? t.duration.replace('{seconds}', String(opts.durationSec)) : '',
      opts.aspectRatio ? t.aspectRatio.replace('{ratio}', opts.aspectRatio) : '',
    ].join('');
    return opts.prompt.trim() + t[this.kind].replace('{files}', opts.referenceImages?.length ? t.files : '').replace('{details}', details);
  }

  /** The cards in the answers, in their order. `src` names a card for as long as the chat is open. */
  protected override async collectImages(page: Page): Promise<ImageCandidate[]> {
    return page.evaluate((selector) => {
      const inMessage = new Map<string, number>();
      return Array.from(selector ? document.querySelectorAll(selector) : []).map((card, index) => {
        const message = card.closest('[data-message-id]')?.getAttribute('data-message-id') ?? '';
        const n = inMessage.get(message) ?? 0;
        inMessage.set(message, n + 1);
        const preview = card.querySelector('img');
        return {
          src: `${message}#${n}`, index, width: preview?.naturalWidth ?? 0, height: preview?.naturalHeight ?? 0,
          complete: card.getAttribute('aria-busy') !== 'true',
        };
      });
    }, this.cards.join(','));
  }

  private async textOf(what: Locator): Promise<string> {
    const texts = await what.allInnerTexts().catch(() => []);
    return texts.join('\n').replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  protected override lastResponseText(page: Page): Promise<string> {
    return this.textOf(page.locator(this.cfg.responseContainer.join(',')));
  }

  protected override async submitAndWait(page: Page, input: Locator, wait: GenerationWait): Promise<ImageCandidate[]> {
    await this.submit(page, input);
    wait.progress(`Prompt submitted, waiting for ${this.kind === 'video' ? 'the video' : 'images'}`);

    const { pollMs, stableMs, idleMs, busyStaleMs = 8000 } = this.cfg.timeouts;
    const started = Date.now();
    const deadline = started + wait.timeoutMs;
    let shown = '';
    let shownSince = started;
    let accepted = false;
    /** The sign that Muse has nothing to do. */
    let quiet = '';
    let quietSince = started;
    let lastReport = started;
    while (Date.now() < deadline) {
      // Navigation briefly detaches the cards. A closed tab, including a canceled job, never comes back.
      if (page.isClosed()) throw new ProviderError('NO_IMAGES', 'muse: page closed after submit');
      const busy = await anyVisible(page, this.cfg.busyIndicators);
      accepted ||= busy;
      const cards = await this.collectImages(page).catch(() => []); // the page changes its address
      const now = Date.now();
      const list = cards.map((c) => c.src).join('|');
      if (list !== shown) {
        shown = list;
        shownSince = now;
      }
      if (cards.length) {
        // A card is a finished file. Muse may still add another one, or its last words.
        const settled = !busy && cards.every((c) => c.complete);
        if (now - shownSince >= (settled ? stableMs : busyStaleMs)) return cards;
        quiet = '';
      } else {
        await this.throwIfQuotaExceeded(busy);
        const usedUp = !busy && await anyVisible(page, this.cfg.quotaIndicators ?? []);
        const sign = usedUp ? 'used up' : !busy && await anyVisible(page, this.cfg.idleIndicators ?? []) ? 'idle' : '';
        if (sign !== quiet) {
          quiet = sign;
          quietSince = now;
        }
        // This request may have used up the quota. Then its file is still on the way.
        const patience = !usedUp ? idleMs : !accepted ? 5000 : this.kind === 'video' ? 180_000 : 60_000;
        if (quiet && now - quietSince >= patience) {
          const text = await this.lastResponseText(page);
          if (usedUp) throw this.onlyWords(''); // generate() finds the reason
          if (text) throw this.onlyWords(text);
        }
      }
      if (now - lastReport > 10_000) {
        lastReport = now;
        wait.progress(`Waiting... ${Math.round((now - started) / 1000)}s elapsed, busy=${busy}, status=${quiet || 'working'}, cards=${cards.length}`);
      }
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
    const late = await this.collectImages(page).catch(() => []);
    if (late.length) return late;
    const error = new ProviderError('TIMEOUT', `${this.name}: no ${this.kind} within ${wait.timeoutMs}ms`);
    error.reply = await this.lastResponseText(page);
    throw error;
  }

  /** Muse has finished with an answer that has no file. */
  private onlyWords(text: string): ProviderError {
    const refused = this.cfg.errorTexts.some((t) => text.toLowerCase().includes(t.toLowerCase()));
    const error = new ProviderError(refused ? 'REFUSED' : 'NO_IMAGES', `${this.name} replied without ${this.kind === 'video' ? 'a video' : 'images'}: ${text}`);
    error.reply = text;
    return error;
  }

  // ----- download ------------------------------------------------------------------

  private usable(buf: Buffer | null): buf is Buffer {
    return !!buf && (this.kind === 'video' ? validateVideo(buf) : validateImage(buf)).ok;
  }

  protected override async downloadImage(_context: BrowserContext, page: Page, card: ImageCandidate): Promise<Buffer> {
    const element = page.locator(this.cards.join(',')).nth(card.index);
    const ways = { 'download menu': () => this.fromMenu(page, element), viewer: () => this.fromViewer(page, element) };
    let problem = '';
    for (const [name, way] of [...Object.entries(ways), ...Object.entries(ways)]) {
      try {
        const buf = await way();
        if (this.usable(buf)) {
          this.log.info(`saved via ${name}`);
          return buf;
        }
        problem = `${name}: no usable file`;
      } catch (e) {
        problem = `${name}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
      }
      this.log.warn(problem);
      // Closes the menu or the viewer.
      await page.keyboard.press('Escape').catch(() => undefined);
      await sleep(700);
      if (page.isClosed()) break;
    }
    throw new ProviderError('DOWNLOAD_FAILED', `${this.name}: could not download the ${this.kind} (${problem})`);
  }

  private async fromMenu(page: Page, card: Locator): Promise<Buffer | null> {
    await card.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const armed = await armDownload(page, DOWNLOAD_MS[this.kind]);
    try {
      await card.click({ button: 'right', timeout: 10_000 });
      for (const step of this.cfg.downloadSteps ?? []) {
        const item = await firstVisible(page, step, 5000);
        if (!item) throw new Error('the menu has no download');
        await item.click({ timeout: 10_000 });
      }
      return await armed.result;
    } finally {
      await armed.dispose();
    }
  }

  /** The opened picture or clip is the original file, too. */
  private async fromViewer(page: Page, card: Locator): Promise<Buffer | null> {
    const viewer = this.cfg.viewerMedia ?? [];
    if (!viewer.length) return null;
    const preview = await card.locator('img').first().getAttribute('src', { timeout: 2000 }).catch(() => null);
    // The middle of a video card is its play button.
    await card.click({ position: { x: 48, y: 48 }, timeout: 10_000 });
    const deadline = Date.now() + DOWNLOAD_MS[this.kind];
    while (Date.now() < deadline) {
      const size = await page.evaluate(async ({ selectors, preview }) => {
        for (const selector of selectors) {
          const media = document.querySelector<HTMLImageElement | HTMLVideoElement>(selector);
          const src = media?.currentSrc || media?.src;
          if (!src?.startsWith('blob:') || src === preview) continue;
          const file = await fetch(src).then((r) => r.blob()).catch(() => null);
          if (!file) continue;
          (window as Held).wibFile = file;
          return file.size;
        }
        return 0;
      }, { selectors: viewer, preview });
      if (size) return await this.takeFile(page, size);
      await sleep(500);
    }
    return null;
  }

  private async takeFile(page: Page, size: number): Promise<Buffer> {
    const pieces: Buffer[] = [];
    for (let from = 0; from < size; from += PIECE) {
      const piece = await page.evaluate(async ([from, to]) => {
        const bytes = new Uint8Array(await (window as Held).wibFile!.slice(from, to).arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
      }, [from, Math.min(size, from + PIECE)]);
      pieces.push(Buffer.from(piece, 'base64'));
    }
    await page.evaluate(() => delete (window as Held).wibFile);
    return Buffer.concat(pieces);
  }
}
