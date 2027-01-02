/**
 * Google Gemini: pictures on https://gemini.google.com/image, videos on https://gemini.google.com/videos
 *
 * Calibrated facts (inspect 2026-12-20, zh-CN):
 * - prompt: rich-textarea > div.ql-editor[contenteditable][role=textbox], aria-label "为 Gemini 输入提示",
 *   data-placeholder "描述你的图片"
 * - no send button while empty (mic button instead) -> base.submit waits for it
 * - "+" = button[aria-label="上传和工具"] (2027-01-02, "添加文件" before) -> menu "上传文件" -> filechooser
 * - an idle [role=progressbar] lives in a shadow root outside the composer, so upload-pending
 *   indicators are scoped to uploader-file-preview / input-area-v2 and compared to the idle baseline
 * - 宽高比 / 格式 / 分辨率 chips (input-companion-chip) sit in a zero-height row until the composer is focused;
 *   宽高比 menu = menuitemradio with aria-label "1:1" | "9:16" | "3:4" | "4:3" | "16:9" (others -> prompt text);
 *   分辨率 menu = "1K" | "2K"
 * - original resolution comes from the per-image "下载完整尺寸的图片" button (nativeDownload: true,
 *   scoped to <single-image>: overflow "更多选项" -> download item; verified 1512x2688 vs 756x1344 displayed), with =s0 URL rewrite and captured responses as fallback
 *
 * Videos (signed in, headless, zh-CN and en UI, plan "Pro", 2026-12-24):
 * - /videos is the chat with the video tool switched on, which shows as a chip in the composer. An introduction covers
 *   the page some 7 s after the first visit, and never again. Escape closes it.
 * - 宽高比 menu = "横向 (16:9)" | "纵向 (9:16)". It is switched off while a clip is attached. There is no choice of length.
 * - A 10 s clip (720p, with sound) takes 2.5 min, once it was 13. The address stays /videos for the first minute, then it
 *   is /app/<id>. The stop button is there all the time, and goes away in the moment in which the <video> comes.
 * - Gemini goes on without the page. That long one had heard nothing for ten minutes, not even the address of its chat,
 *   which was on top of the list in the side bar all the same. Pages closed 6 s after sending got their videos, too.
 * - The address of the <video> gives out the original file to whoever has the cookies: the same bytes as the download
 *   button, whose download the page never hears of (armDownload), so that button is of no use here.
 * - The chat keeps the clip: opened again it shows it within 4 s, or the stop button while the clip is being made.
 * - The words are no proof of anything: "我是一个语言模型，在这方面帮不上忙" has stood next to a finished clip, and it has
 *   refused a picture with a request that it carried out ten minutes later. Only the <video> counts.
 */
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { validateVideo } from '../utils/video.js';
import { anyVisible, BaseProvider, firstVisible, sleep, type GenerationWait, type Held, type ImageCandidate } from './base.js';
import type { NetworkImageCapture } from './capture.js';
import { ProviderError } from './types.js';

const VIDEO_DOWNLOAD_MS = 300_000;
/** An opened chat shows its clip by then, or that it is still at work. */
const CHAT_MS = 20_000;

/** The chats of the videos that this process has asked for. Those of one batch all begin with the same words. */
const taken = new Set<string>();
const chatId = (address: string): string | undefined => /^https?:\/\/[^/?#]+(?:\/u\/\d+)?\/app\/(\w+)/.exec(address)?.[1];
/** All that can be compared: the page adds a label to what has been typed, and has its own way with lines and signs. */
const letters = (text: string | null): string => (text ?? '').replace(/[^\p{L}\p{N}]+/gu, '');

export class GeminiProvider extends BaseProvider {
  /** It shows them late, once a script of 1.7 MB is there. Added again, they were in the composer three times (2027-01-02). */
  protected override readonly losesFiles = false;
  /** The address of the chat of this video, as soon as it is known. */
  private chat = '';
  /** For a page that never hears of it: the words that were sent, the chats there were before, how often it was looked for. */
  private words = '';
  private earlier: string[] = [];
  private looks = 0;

  constructor() {
    super('gemini', 384); // Skip the low-resolution placeholder.
  }

  /**
   * The start page never stops moving, and a hidden browser draws it as often as the screen could show it: 240 times a
   * second on some. Then the page has no idle moment, but only in one does it show a file, or carry out a click on "send".
   * Files seemed lost, and prompts went out 4 to 60 s late, or never (2027-01-02). Told to reduce motion, it stands still.
   */
  protected override async openFresh(page: Page): Promise<void> {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await super.openFresh(page);
  }

  /** Without the video tool Gemini would answer a prompt with words. */
  protected override async waitForPromptOrLogin(page: Page): Promise<Locator> {
    let input = await super.waitForPromptOrLogin(page);
    const { pageReady, introduction, timeouts } = this.cfg;
    if (this.kind !== 'video' || !pageReady?.length) return input;
    // Nothing has been sent yet, so a page that did not finish loading can be opened again.
    if (!await firstVisible(page, pageReady, timeouts.controlsMs)) {
      this.log.warn('the video tool did not load, opening the page again');
      await this.openFresh(page);
      input = await super.waitForPromptOrLogin(page);
      if (!await firstVisible(page, pageReady, timeouts.controlsMs)) {
        throw new ProviderError('PAGE_NOT_READY', `${this.name}: the page does not offer videos (${page.url().slice(0, 100)})`);
      }
    }
    // It may come at any moment from now on, and then covers what is to be clicked next.
    if (introduction?.length) {
      await page.addLocatorHandler(page.locator(introduction.join(',')).first(), () => page.keyboard.press('Escape'), { noWaitAfter: true });
    }
    return input;
  }

  // The introduction may take an open menu with it. It comes only once, so a second try is enough.

  protected override async applyAspectRatio(page: Page, ratio: string, input?: Locator): Promise<boolean> {
    return await super.applyAspectRatio(page, ratio, input) || (this.kind === 'video' && await super.applyAspectRatio(page, ratio, input));
  }

  protected override async uploadReferences(page: Page, files: string[]): Promise<void> {
    try {
      await super.uploadReferences(page, files);
    } catch (e) {
      // A ProviderError says that the files did not arrive. Anything else is a click that missed: no file was added.
      if (this.kind !== 'video' || e instanceof ProviderError || page.isClosed()) throw e;
      this.log.warn('the upload menu went away, opening it again', e);
      await super.uploadReferences(page, files);
    }
  }

  protected override async submitAndWait(page: Page, input: Locator, wait: GenerationWait): Promise<ImageCandidate[]> {
    if (this.kind === 'video') {
      this.words = letters(await this.readInput(input));
      this.earlier = await this.listChats(page);
    }
    return super.submitAndWait(page, input, wait);
  }

  protected override async whileWaiting(page: Page, elapsedMs: number): Promise<void> {
    if (this.kind !== 'video') return;
    this.learnChat(page);
    if (this.chat || elapsedMs < (this.looks + 1) * this.cfg.timeouts.chatAddressMs) return;
    await this.findChat(page).catch((e) => this.log.warn('could not look for the chat', e));
  }

  protected override async waitForImages(page: Page, baseline: Set<string>, wait: GenerationWait, doneBefore?: number): Promise<ImageCandidate[]> {
    const deadline = Date.now() + wait.timeoutMs;
    try {
      return await super.waitForImages(page, baseline, wait, doneBefore);
    } catch (e) {
      if (this.kind !== 'video' || !(e instanceof ProviderError) || !/^(REFUSED|NO_IMAGES|TIMEOUT)$/.test(e.code)) throw e;
      e.reply = (await this.lastResponseText(page)).replace(/\s+/g, ' ').trim().slice(0, 400);
      // The page may have lost touch with a video that Gemini still makes, or has finished, whatever its words are.
      const late = await this.reopenChat(page, deadline).catch(() => []);
      if (late.length) return late;
      throw e;
    }
  }

  /** Looks for the video for a while, and until the deadline as long as Gemini is at work. */
  private async reopenChat(page: Page, deadline: number): Promise<ImageCandidate[]> {
    this.learnChat(page);
    if (this.chat) {
      this.log.info('no video yet, opening the chat again');
      await this.load(page, this.chat);
    } else if (!await this.findChat(page)) return [];
    let patience = Date.now() + CHAT_MS;
    while (Date.now() < patience) {
      const found = await this.collectImages(page).catch(() => []);
      if (found.length) return found;
      if (Date.now() < deadline && await anyVisible(page, this.cfg.busyIndicators)) patience = Date.now() + CHAT_MS;
      await sleep(500);
    }
    return [];
  }

  /** The page goes to its chat by itself, usually within a minute. */
  private learnChat(page: Page): void {
    const id = chatId(page.url());
    if (this.chat || !id) return;
    this.chat = page.url();
    taken.add(id);
  }

  /** Opens the chat of this video by way of the list: a new one that begins with our words. */
  private async findChat(page: Page): Promise<boolean> {
    // Without a list there is nothing to compare, and the page may still get its answer.
    if (!this.words || !this.earlier.length) return false;
    this.looks++;
    this.log.warn('the page has not heard of its chat, looking for it in the list');
    try {
      await this.load(page, this.cfg.url);
      let chats: string[] = [];
      for (const end = Date.now() + CHAT_MS; !chats.length && Date.now() < end; await sleep(500)) chats = await this.newChats(page);
      for (const address of chats) {
        await this.load(page, address);
        const id = chatId(address)!;
        if (!await this.hasOurWords(page) || taken.has(id)) continue;
        taken.add(id);
        this.chat = address;
        this.log.info('found the chat');
        return true;
      }
      this.log.warn(`none of ${chats.length} new chat(s) is the one`);
      return false;
    } finally {
      // Never wait in the chat of somebody else, whose video would be taken for ours. A human verification stays, to be reported.
      if (!this.chat && (chatId(page.url()) || !await this.detectCaptcha(page))) await page.goto('about:blank').catch(() => undefined);
    }
  }

  private async listChats(page: Page): Promise<string[]> {
    const links = (this.cfg.conversationLinks ?? []).join(',');
    if (!links) return [];
    const all = await page.locator(links).evaluateAll((found) => found.map((a) => (a as HTMLAnchorElement).href)).catch(() => []);
    return all.filter((address) => chatId(address));
  }

  /** The list begins with the newest. An unknown one below all the known ones is old, and has only moved up into it. */
  private async newChats(page: Page): Promise<string[]> {
    const listed = await this.listChats(page);
    const known = listed.map((address) => this.earlier.includes(address));
    const newer = listed.filter((address, i) => i < known.lastIndexOf(true) && !known[i] && !taken.has(chatId(address)!));
    // Ours was the first after the known ones.
    return newer.reverse();
  }

  private async hasOurWords(page: Page): Promise<boolean> {
    const message = page.locator((this.cfg.userMessage ?? []).join(',')).first();
    for (let end = Date.now() + CHAT_MS, others = 0; Date.now() < end && others < 4; await sleep(500)) {
      const text = letters(await message.textContent({ timeout: 1000 }).catch(() => null));
      if (text.includes(this.words)) return true;
      if (text) others++;
    }
    return false;
  }

  protected override async downloadImage(context: BrowserContext, page: Page, media: ImageCandidate, capture: NetworkImageCapture, total: number): Promise<Buffer> {
    if (this.kind !== 'video') return super.downloadImage(context, page, media, capture, total);
    const ways = {
      'its address': () => this.fetchFile(context, page, media.src, VIDEO_DOWNLOAD_MS),
      'the page': () => this.fetchInPage(page, media.src),
    };
    let problem = '';
    for (const [name, way] of [...Object.entries(ways), ...Object.entries(ways)]) {
      try {
        const file = await way();
        if (file && validateVideo(file).ok) {
          this.log.info(`video saved via ${name}`);
          return file;
        }
        problem = `${name}: no usable file`;
      } catch (e) {
        problem = `${name}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
      }
      this.log.warn(problem);
      if (page.isClosed()) break;
      await sleep(1000);
    }
    throw new ProviderError('DOWNLOAD_FAILED', `${this.name}: could not download the video (${problem})`);
  }

  /** As the player loads it. */
  private async fetchInPage(page: Page, src: string): Promise<Buffer> {
    const size = await page.evaluate(async ({ src, ms }) => {
      const r = await fetch(src, { credentials: 'include', signal: AbortSignal.timeout(ms) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const file = (window as Held).wibFile = await r.blob();
      return file.size;
    }, { src, ms: VIDEO_DOWNLOAD_MS });
    return this.takeFile(page, size);
  }
}
