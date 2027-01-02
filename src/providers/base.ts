/**
 * Provider base class: the whole generate pipeline is implemented here and driven by
 * config/selectors.json. Subclasses only override the parts that differ per site.
 *
 * Image acquisition is layered:
 *   detection : DOM new-<img> detection  ->  network-captured images (fallback)
 *   bytes     : native download button -> full-size URL -> captured response body
 *               -> URL with browser cookies -> in-page fetch -> element screenshot
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, ElementHandle, Locator, Page } from 'playwright-core';
import { APP_HOME, createLogger, type Logger } from '../utils/logger.js';
import { ImageSaver, validateImage } from '../utils/image.js';
import { VideoSaver } from '../utils/video.js';
import { anyVisible, firstVisible, loadPage, sleep } from './locators.js';
import { ModelPicker } from './picker.js';
import { InvalidInputError } from '../utils/input.js';
import { NetworkImageCapture } from './capture.js';
import { giveFiles } from '../browser/cdp.js';
import { armDownload } from '../browser/downloads.js';
import { QuotaWatcher, type QuotaHit } from './quota.js';
import { configFor, selectorsFor, type ProviderConfig } from './config.js';
import {
  PROVIDER_LABEL, ProviderError, type GenerateOptions, type GenerateResult, type LoginState, type MediaKind, type ProviderErrorCode, type ProviderName, type RunHooks,
} from './types.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export { anyVisible, firstVisible, sleep } from './locators.js';

/** A generated picture. For a video too: its size is not known before it plays. */
export interface ImageCandidate {
  src: string;
  width: number;
  height: number;
  complete: boolean;
  index: number;
  /** Detected only via network capture (no matching DOM node). */
  fromNetwork?: boolean;
}

export interface GenerationWait {
  timeoutMs: number;
  progress: (message: string) => void;
  capture: NetworkImageCapture;
  allowNetworkFallback: boolean;
}

/** Where a page keeps a file until takeFile() has read it, and the file input that is to be filled. */
export type Held = { wibFile?: Blob; wibInput?: unknown };
/** The page hands a file over in pieces of this size. */
const PIECE = 3 * 1024 * 1024;
/** From this size on, all files together, Playwright refuses to send them to a browser that it has only connected to. */
const PLAYWRIGHT_REFUSES = 50 * 1024 * 1024;

/** Compare each selector to its own baseline. A broad selector with many idle matches
 * must not hide a new spinner or preview reported by a different selector. */
function visibleCounts(page: Page, selectors: string[] = []): Promise<number[]> {
  return Promise.all(selectors.map((sel) => page.locator(sel).filter({ visible: true }).count().catch(() => 0)));
}

const areLarge = (files: string[]): boolean =>
  files.reduce((sum, f) => sum + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0) >= PLAYWRIGHT_REFUSES;

function isImage(buf: Buffer | undefined | null): buf is Buffer {
  return !!buf && validateImage(buf).ok;
}

function cssAttrEscape(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// ---------------------------------------------------------------------------
// base provider
// ---------------------------------------------------------------------------

/** Failures that a limit message on the page can explain. */
const QUOTA_MAY_EXPLAIN: ReadonlySet<ProviderErrorCode> = new Set(['PROMPT_NOT_FOUND', 'PAGE_NOT_READY', 'SUBMIT_FAILED', 'UPLOAD_FAILED', 'TIMEOUT', 'NO_IMAGES']);
/** Cloudflare's "Just a moment" page usually clears by itself; only a page that stays is reported. */
const CAPTCHA_GRACE_MS = 8000;
/** A page shows an attached file at once, at least as a spinner. One that shows nothing for this long has lost it. */
const UPLOAD_SILENCE_MS = 10_000;
const UPLOAD_TRIES = 3;

/** Saved when the site does not give out the original. */
const COPIES = { shown: '网页上显示的版本，通常比原图小', screenshot: '网页截图，没有原图清晰' };

export abstract class BaseProvider {
  protected readonly log: Logger;
  protected cfg: ProviderConfig;
  private quota?: QuotaWatcher;
  /** What the running task makes. */
  protected kind: MediaKind = 'image';
  private readonly copies = new Set<keyof typeof COPIES>();
  /** Files that the page shows no sign of are lost, not late: they are added again. */
  protected readonly losesFiles: boolean = true;

  protected constructor(readonly name: ProviderName, private readonly minImageSide: number) {
    this.log = createLogger(name);
    this.cfg = selectorsFor(name);
  }

  // ----- public API ---------------------------------------------------------

  async generate(context: BrowserContext, page: Page, opts: GenerateOptions, hooks: RunHooks = {}): Promise<GenerateResult> {
    const started = Date.now();
    const notes: string[] = [];
    const progress = (m: string) => {
      this.log.info(m);
      hooks.onProgress?.(m);
    };
    const refs = opts.referenceImages ?? [];
    this.kind = opts.kind ?? 'image';
    this.copies.clear();
    this.cfg = configFor(this.cfg, this.kind);
    const video = this.kind === 'video';
    // Only pictures are captured: next to a video they are its still, or a reference.
    const capture = new NetworkImageCapture(page, video ? [] : this.cfg.networkImagePatterns ?? [], this.cfg.networkImageExclude ?? [], this.log);
    const quota = (this.quota = new QuotaWatcher(page, this.cfg, opts.prompt, this.log, this.kind));
    quota.start();

    try {
      progress(`Opening ${this.cfg.url}`);
      await this.openFresh(page);
      const input = await this.waitForPromptOrLogin(page);
      const already = await quota.before();
      if (already) throw this.quotaError(already);

      if (opts.mode || opts.reasoning) notes.push(...await this.selectModel(page, input, opts, hooks));

      let ratioApplied = false;
      if (opts.aspectRatio && this.cfg.aspectRatioControl) {
        ratioApplied = await this.applyAspectRatio(page, opts.aspectRatio, input);
        notes.push(ratioApplied ? `aspect ratio ${opts.aspectRatio} selected in UI` : `aspect ratio ${opts.aspectRatio} passed via prompt (UI option not found)`);
      }

      if (refs.length) {
        progress(`Uploading ${refs.length} reference ${video ? 'file' : 'image'}(s)`);
        await this.uploadReferences(page, refs);
      }

      const prompt = this.buildPrompt(opts, ratioApplied);
      progress('Typing prompt');
      await this.typePrompt(page, input, prompt);

      const candidates = await this.submitAndWait(page, input, {
        timeoutMs: opts.timeoutMs ?? (video ? this.cfg.timeouts.videoMs : this.cfg.timeouts.generateMs),
        progress,
        capture,
        // ChatGPT serves attachments and results from the same endpoint. With references
        // only accept a network response when it matches a generated DOM image's URL.
        allowNetworkFallback: !refs.length || !!this.cfg.nativeDownload,
      });
      progress(`Got ${candidates.length} ${this.kind}(s), downloading`);
      await capture.settle();

      let made: Pick<GenerateResult, 'images' | 'videos'>;
      try {
        const args = [opts.outputDir, this.name, opts.prompt, opts.filename] as const;
        const saver = video ? new VideoSaver(...args) : new ImageSaver(...args);
        for (const img of candidates) {
          saver.save(await this.downloadImage(context, page, img, capture, candidates.length));
        }
        made = saver instanceof VideoSaver ? { images: [], videos: saver.saved } : { images: saver.saved };
      } catch (e) {
        // A generated result already exists. Never retry on another provider, even if a
        // challenge appeared during download or writing to the destination failed.
        if (e instanceof ProviderError && e.code === 'DOWNLOAD_FAILED') throw e;
        throw new ProviderError('DOWNLOAD_FAILED', `${this.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      const savedFiles = [...made.images, ...(made.videos ?? [])].map((file) => file.path);
      if (!savedFiles.length) throw new ProviderError('DOWNLOAD_FAILED', `The ${this.kind}s were detected but none could be saved`);

      if (process.env.WIB_DEBUG === '1') {
        const dir = await this.saveDebugArtifacts(page, null, capture).catch(() => undefined);
        if (dir) notes.push(`debug: ${dir}`);
      }
      return { provider: this.name, savedFiles, ...made, durationMs: Date.now() - started, notes: notes.join('; ') || undefined, warning: this.warning };
    } catch (caught) {
      // Only reinterpret failures before the result is obtained.
      let e = caught;
      const code = caught instanceof ProviderError ? caught.code : null;
      if (!code || QUOTA_MAY_EXPLAIN.has(code)) {
        if (await this.detectCaptcha(page)) {
          e = new ProviderError('CAPTCHA_REQUIRED', `${this.name}: the site shows a human-verification page (${page.url().slice(0, 100)}).`);
        } else if (code) {
          const limit = await quota.explain();
          if (limit) e = this.quotaError(limit);
        }
      }
      const debugDir = await this.saveDebugArtifacts(page, e, capture).catch(() => undefined);
      const suffix = debugDir ? `\n(debug artifacts: ${debugDir})` : '';
      if (e instanceof ProviderError) {
        e.debugDir = debugDir;
        e.kind = this.kind;
        e.message += suffix;
        throw e;
      }
      const err = e instanceof Error ? e : new Error(String(e));
      err.message += suffix;
      throw err;
    } finally {
      capture.stop();
      quota.stop();
      this.quota = undefined;
    }
  }

  /** Choose the model and reasoning level before anything is sent. Returns notes about the choice. */
  protected async selectModel(page: Page, input: Locator, opts: GenerateOptions, hooks: RunHooks): Promise<string[]> {
    const notes: string[] = [];
    const picker = new ModelPicker(page, input, this.cfg);
    // Nothing has been sent yet, so a page that did not finish loading can be opened again.
    if (!await picker.ready() && hooks.requireSelection) {
      this.log.warn('the model picker did not load, opening the page again');
      await this.openFresh(page);
      await this.waitForPromptOrLogin(page);
      if (!await picker.ready()) throw this.pickerMissing();
    }
    // Older pages and CLI clients used mode to express a ChatGPT reasoning choice.
    const legacy = this.name === 'chatgpt' && /^(instant|thinking)$/i.test(opts.mode ?? '');
    const level = opts.reasoning ?? (legacy ? (opts.mode!.toLowerCase() === 'instant' ? 'instant' : 'medium') : undefined);
    if (opts.mode && !legacy) {
      const ok = await picker.selectModel(opts.mode);
      if (!ok && hooks.requireSelection) throw new InvalidInputError('网页未提供所选模型。请刷新模型列表后重选，或选择「跟随网页」。');
      notes.push(ok ? `mode "${opts.mode}" selected` : `mode "${opts.mode}" could not be selected (UI not found); used default`);
    }
    if (level) {
      const ok = await picker.selectReasoning(level) || (legacy && !opts.reasoning && await picker.selectModel(opts.mode!));
      if (!ok && hooks.requireSelection) throw new InvalidInputError('当前网页模型不支持所选推理强度。请更换模型或将推理强度改为「跟随网页」。');
      notes.push(ok ? `reasoning "${level}" selected` : `reasoning "${level}" unavailable; used default`);
    }
    return notes;
  }

  private pickerMissing(): ProviderError {
    return new ProviderError('PAGE_NOT_READY', `${this.name}: the model picker did not load`);
  }

  private quotaError(hit: QuotaHit): ProviderError {
    return new ProviderError('QUOTA_EXCEEDED', `${this.name}: ${this.kind} quota reached (${hit.source}): ${hit.message}`, undefined, hit.retryHint);
  }

  /** Stop waiting as soon as the site rejects the generation for quota reasons. */
  protected async throwIfQuotaExceeded(busy = false): Promise<void> {
    const hit = await this.quota?.check(busy);
    if (hit) throw this.quotaError(hit);
  }

  /** Loads the page and reports the login state. */
  async checkLogin(page: Page): Promise<LoginState> {
    await this.openFresh(page);
    try {
      await this.waitForPromptOrLogin(page);
      return 'logged_in';
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'AUTH_REQUIRED') return 'logged_out';
      if (e instanceof ProviderError && e.code === 'CAPTCHA_REQUIRED') return 'captcha_required';
      this.log.warn(`login state unknown: ${e instanceof Error ? e.message : String(e)} [${page.url().slice(0, 100)} "${await page.title().catch(() => '')}"]`);
      return 'unknown';
    }
  }

  /** True when the page shows a human-verification challenge (never solved automatically). */
  async detectCaptcha(page: Page): Promise<boolean> {
    if (page.isClosed()) return false;
    const url = page.url();
    if ((this.cfg.captchaUrlPatterns ?? []).some((p) => new RegExp(p, 'i').test(url))) return true;
    const title = await page.title().catch(() => '');
    if ((this.cfg.captchaTitlePatterns ?? []).some((p) => new RegExp(p, 'i').test(title))) return true;
    return anyVisible(page, this.cfg.captchaIndicators ?? []).catch(() => false);
  }

  // ----- overridable steps -------------------------------------------------

  /** Opens an address of the site, again when the connection drops. */
  protected load(page: Page, url: string, deadline?: number): Promise<void> {
    return loadPage(page, url, { name: this.name, log: this.log, timeouts: this.cfg.timeouts, deadline });
  }

  protected async openFresh(page: Page): Promise<void> {
    await this.load(page, this.cfg.url);
    const dismiss = await firstVisible(page, this.cfg.dismissButtons ?? [], 0);
    if (dismiss) await dismiss.click({ timeout: 2000 }).catch(() => undefined);
  }

  protected async waitForPromptOrLogin(page: Page): Promise<Locator> {
    const deadline = Date.now() + this.cfg.timeouts.promptReadyMs;
    const guestIndicators = this.cfg.loggedOutStrongIndicators ?? [];
    let captchaSince = 0;
    let guestSince = 0;
    let readySince = 0;
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new ProviderError('PROMPT_NOT_FOUND', `${this.name}: page closed before prompt`);
      const input = await firstVisible(page, this.cfg.promptInput, 0);
      if (input) {
        captchaSince = 0;
        if (!guestIndicators.length) return input;
        // Both sites can render a guest composer before the login button. Conversely a
        // signed-in page may briefly show that button while restoring its session.
        const guest = await anyVisible(page, guestIndicators);
        const now = Date.now();
        if (guest) {
          readySince = 0;
          guestSince ||= now;
          if (now - guestSince >= 1500) throw new ProviderError('AUTH_REQUIRED', `${this.name}: not logged in (guest page).`);
        } else {
          guestSince = 0;
          readySince ||= now;
          // Leave enough time for a final poll with short custom promptReadyMs values.
          if (now - readySince >= 1000 || deadline - now < 200) return input;
        }
        await sleep(Math.min(500, Math.max(1, (deadline - now) / 2)));
        continue;
      }
      readySince = 0;
      guestSince = 0;
      if (await this.detectCaptcha(page)) {
        captchaSince ||= Date.now();
        if (Date.now() - captchaSince >= CAPTCHA_GRACE_MS) {
          throw new ProviderError('CAPTCHA_REQUIRED', `${this.name}: the site shows a human-verification page (${page.url().slice(0, 100)}).`);
        }
        await sleep(500);
        continue;
      }
      captchaSince = 0;
      if (await anyVisible(page, this.cfg.loggedOutIndicators)) {
        throw new ProviderError('AUTH_REQUIRED', `${this.name}: not logged in.`);
      }
      if (/accounts\.google\.com|auth\.openai\.com|\/auth\/login/.test(page.url())) {
        throw new ProviderError('AUTH_REQUIRED', `${this.name}: redirected to the login page (${page.url().slice(0, 100)}).`);
      }
      await sleep(500);
    }
    throw new ProviderError(
      'PROMPT_NOT_FOUND',
      `${this.name}: prompt input not found within ${this.cfg.timeouts.promptReadyMs}ms (site UI changed, or a dialog is blocking it).`,
    );
  }

  protected buildPrompt(opts: GenerateOptions, ratioApplied = false): string {
    let p = opts.prompt.trim();
    if (opts.aspectRatio && !ratioApplied && this.cfg.aspectRatioPromptTemplate) {
      p += this.cfg.aspectRatioPromptTemplate.replace('{ratio}', opts.aspectRatio);
    }
    return p + (this.cfg.freshStartPrompt ?? '');
  }

  private async selectOption(page: Page, opener: Locator, options: string[][], timeoutMs: number): Promise<boolean> {
    try {
      await opener.click({ timeout: 2000 });
      await sleep(400);
      for (const selectors of options) {
        const option = await firstVisible(page, selectors, timeoutMs);
        if (!option) continue;
        await option.click({ timeout: 2000 });
        await sleep(500);
        return true;
      }
    } catch (e) {
      this.log.debug('optional menu choice failed', e);
    } finally {
      await page.keyboard.press('Escape').catch(() => undefined);
    }
    return false;
  }

  /** Model discovery only opens menus. The runner closes this dedicated page afterwards. */
  async listModels(page: Page): Promise<string[]> {
    await this.openFresh(page);
    const input = await this.waitForPromptOrLogin(page);
    const picker = new ModelPicker(page, input, this.cfg);
    if (!await picker.ready()) throw this.pickerMissing();
    return picker.list();
  }

  protected async applyAspectRatio(page: Page, ratio: string, input?: Locator): Promise<boolean> {
    const c = this.cfg.aspectRatioControl;
    if (!c) return false;
    // Gemini keeps the option chips in a zero-height row until the composer is focused, and focus
    // right after load may not "take" yet — so focus + look, repeatedly, for a bounded time.
    let opener: Locator | null = null;
    let deadline = Date.now() + this.cfg.timeouts.controlsMs;
    let loaded = false;
    while (!opener && Date.now() < deadline) {
      if (input) await input.click({ timeout: 1200 }).catch(() => undefined);
      opener = await firstVisible(page, c.openButton, 1200);
      if (opener) break;
      // The controls arrive together: once the others are there, this one is not far behind.
      if (!loaded && await anyVisible(page, this.cfg.modeSwitch?.openButton ?? [])) {
        loaded = true;
        deadline = Math.min(deadline, Date.now() + 5000);
      }
      await sleep(500);
    }
    if (!opener) {
      this.log.warn('aspect ratio control not found');
      return false;
    }
    const options = c.option.map((s) => s.replaceAll('{ratio}', ratio));
    return this.selectOption(page, opener, [options], 2000);
  }

  // ----- upload ----------------------------------------------------------------

  private async putInto(page: Page, input: ElementHandle, files: string[]): Promise<void> {
    // As an argument it reaches the page's own world. The one of a file chooser lives in another.
    await page.evaluate((el) => { (window as Held).wibInput = el; }, input);
    await giveFiles(page, 'wibInput', files);
    await page.evaluate(() => { delete (window as Held).wibInput; });
  }

  private async uploadViaChooser(page: Page, files: string[]): Promise<boolean> {
    if (!this.cfg.uploadSteps.length) return false;
    const chooserP = page.waitForEvent('filechooser', { timeout: 12_000 });
    chooserP.catch(() => undefined);
    for (let i = 0; i < this.cfg.uploadSteps.length; i++) {
      let btn = await firstVisible(page, this.cfg.uploadSteps[i], 4000);
      if (!btn && i > 0) {
        // The first button may be a lazy placeholder that needs a second click once hydrated.
        const first = await firstVisible(page, this.cfg.uploadSteps[0], 1000);
        if (first) {
          await first.click().catch(() => undefined);
          await sleep(800);
          btn = await firstVisible(page, this.cfg.uploadSteps[i], 3000);
        }
      }
      if (!btn) {
        if (i === 0) return false;
        break; // the previous click may already have opened the chooser
      }
      this.log.debug(`upload step ${i + 1}: click`);
      await btn.click();
      await sleep(500);
    }
    try {
      const chooser = await chooserP;
      if (areLarge(files)) await this.putInto(page, chooser.element(), files);
      else await chooser.setFiles(files);
      return true;
    } catch (e) {
      this.log.debug('filechooser did not open', e);
      await page.keyboard.press('Escape').catch(() => undefined);
      return false;
    }
  }

  private async uploadViaInput(page: Page, files: string[]): Promise<boolean> {
    for (const sel of this.cfg.fileInput) {
      // .first() on a specific selector: pages with several file inputs never trip strict mode.
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) === 0) continue;
      try {
        if (areLarge(files)) await this.putInto(page, (await loc.elementHandle())!, files);
        else await loc.setInputFiles(files);
        this.log.debug(`setInputFiles via ${sel}`);
        return true;
      } catch (e) {
        this.log.debug(`setInputFiles failed on ${sel}`, e);
      }
    }
    return false;
  }

  /** False when the page has no control for it. */
  private async putFiles(page: Page, files: string[]): Promise<boolean> {
    for (const strategy of this.cfg.uploadStrategy ?? ['chooser', 'input']) {
      if (strategy === 'chooser' ? await this.uploadViaChooser(page, files) : await this.uploadViaInput(page, files)) {
        this.log.info(`reference upload via ${strategy}`);
        return true;
      }
    }
    return false;
  }

  /** Never submit a text-only prompt just because the upload UI took a long time. */
  protected async uploadReferences(page: Page, files: string[]): Promise<void> {
    const t = this.cfg.timeouts.uploadMs;
    const counts = () => Promise.all([visibleCounts(page, this.cfg.uploadPreview), visibleCounts(page, this.cfg.uploadPendingIndicators)]);
    const [previewsBefore, pendingBefore] = await counts();

    if (!await this.putFiles(page, files)) {
      if (await anyVisible(page, this.cfg.uploadBlockers ?? [])) {
        throw new ProviderError('UPLOAD_FAILED', `${this.name}: a dialog is blocking uploads. Run once with SHOW_BROWSER=1 and confirm it manually.`);
      }
      throw new ProviderError('UPLOAD_FAILED', `${this.name}: could not find an upload control for reference images`);
    }

    const more = (now: number[], before: number[]) => now.some((n, i) => n > before[i]);
    const start = Date.now();
    let readySince = 0;
    let silentSince = start;
    let tries = 1;
    while (Date.now() - start < t) {
      if (await anyVisible(page, this.cfg.uploadBlockers ?? [])) {
        throw new ProviderError('UPLOAD_FAILED', `${this.name}: a dialog appeared after upload. Run once with SHOW_BROWSER=1 and confirm it manually.`);
      }
      const [previews, pending] = await counts();
      // Custom configs without preview selectors can only check the pending indicators.
      const complete = previews.length ? previews.some((n, i) => n - previewsBefore[i] >= files.length) : Date.now() - start >= 20_000;
      const loading = more(pending, pendingBefore);
      if (complete && !loading) {
        readySince ||= Date.now();
        if (Date.now() - readySince >= 1000) return;
      } else {
        readySince = 0;
      }
      // The composer can be there before the page reacts to it, or be drawn again: files added too early are gone
      // without a trace (ChatGPT, 2026-12-23). Without preview selectors nobody can tell.
      if (!this.losesFiles || loading || !previews.length || more(previews, previewsBefore)) {
        silentSince = Date.now();
      } else if (Date.now() - silentSince >= UPLOAD_SILENCE_MS) {
        if (tries === UPLOAD_TRIES) throw new ProviderError('UPLOAD_FAILED', `${this.name}: the page did not take the reference files (${tries} tries)`);
        tries++;
        this.log.warn('the page shows no sign of the reference files, adding them again');
        await this.putFiles(page, files).catch((e) => this.log.warn('could not add the reference files again', e));
        silentSince = Date.now();
      }
      await sleep(Math.min(500, t - (Date.now() - start)));
    }
    throw new ProviderError('UPLOAD_FAILED', `${this.name}: reference image upload did not finish within ${t}ms`);
  }

  // ----- prompt + submit ---------------------------------------------------------

  protected async readInput(input: Locator): Promise<string | null> {
    // innerText on textarea returns the initial text, not the edited value. A detached
    // composer is unknown, not evidence that submission cleared the prompt.
    return input.evaluate((el) => ('value' in el ? String(el.value) : (el as HTMLElement).innerText).trim(), undefined, { timeout: 1000 })
      .catch(() => null);
  }

  protected async typePrompt(page: Page, input: Locator, prompt: string): Promise<void> {
    await input.click();
    await input.fill(prompt).catch(() => undefined);
    const probe = prompt.trim().replace(/\s+/g, ' ').slice(0, 12);
    const hasPrompt = async () => (await this.readInput(input))?.replace(/\s+/g, ' ').includes(probe);
    if (!(await hasPrompt())) {
      this.log.warn('fill() did not stick, retrying with insertText');
      await input.click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(prompt);
      if (!(await hasPrompt())) throw new ProviderError('SUBMIT_FAILED', `${this.name}: prompt could not be entered`);
    }
    await sleep(300);
  }

  private async responseCount(page: Page): Promise<number> {
    for (const sel of this.cfg.responseContainer) {
      const n = await page.locator(sel).count().catch(() => 0);
      if (n > 0) return n;
    }
    return 0;
  }

  private async waitSubmitted(page: Page, input: Locator, urlBefore: string, responsesBefore: number, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (page.isClosed()) throw new ProviderError('SUBMIT_FAILED', `${this.name}: page closed during submit`);
      if (page.url() !== urlBefore) return true;
      if (await anyVisible(page, this.cfg.busyIndicators)) return true;
      if ((await this.responseCount(page)) > responsesBefore) return true;
      if ((await this.readInput(input)) === '') return true;
      await this.throwIfQuotaExceeded();
      await sleep(300);
    }
    return false;
  }

  /**
   * Sends once. A page may carry out the click much later, when it has time, or has all files: a second click would then
   * cancel it, and Enter on top of it has sent the prompt twice (Gemini, 2027-01-02). Enter is for pages without a button,
   * which only appears after text is entered, and for one that something covers: that click never reached the page.
   */
  protected async submit(page: Page, input: Locator): Promise<void> {
    const { submitMs, sentMs } = this.cfg.timeouts;
    const urlBefore = page.url();
    const responsesBefore = await this.responseCount(page);
    const button = await firstVisible(page, this.cfg.sendButton, submitMs);
    const clicked = await button?.click({ noWaitAfter: true }).then(() => true, (e) => this.log.warn('send click failed', e));
    if (!clicked) {
      this.log.warn(`${button ? 'send button could not be clicked' : 'send button did not appear'}, pressing Enter`);
      await input.press('Enter');
    }
    if (await this.waitSubmitted(page, input, urlBefore, responsesBefore, sentMs)) return;
    throw new ProviderError('SUBMIT_FAILED', `${this.name}: the page did not take the prompt within ${sentMs} ms after ${clicked ? 'a click on the send button' : 'Enter'}`);
  }

  // ----- detection -----------------------------------------------------------------

  protected async collectImages(page: Page): Promise<ImageCandidate[]> {
    return page.evaluate(
      ({ selectors, exclude, srcExclude }: { selectors: string[]; exclude: string[]; srcExclude: string[] }) => {
        const res = srcExclude.map((p) => new RegExp(p, 'i'));
        // Ordered priority: the FIRST selector that yields any image wins. A union would let
        // generic fallbacks (e.g. any estuary <img>) pull in user-uploaded references.
        let out: { src: string; width: number; height: number; complete: boolean; index: number }[] = [];
        for (const sel of selectors) {
          if (out.length) break;
          out = [];
          const seen = new Set<string>();
          let idx = 0;
          let nodes: NodeListOf<Element>;
          try {
            nodes = document.querySelectorAll(sel);
          } catch {
            continue;
          }
          nodes.forEach((n) => {
            const img = n as HTMLImageElement | HTMLVideoElement;
            const src = img.currentSrc || img.src;
            if (!src || seen.has(src)) return;
            if (res.some((r) => r.test(src))) return;
            if (
              exclude.some((x) => {
                try {
                  return !!img.closest(x);
                } catch {
                  return false;
                }
              })
            )
              return;
            seen.add(src);
            out.push('videoWidth' in img
              ? { src, width: img.videoWidth, height: img.videoHeight, complete: true, index: idx++ }
              : { src, width: img.naturalWidth, height: img.naturalHeight, complete: img.complete, index: idx++ });
          });
        }
        return out;
      },
      {
        selectors: (this.kind === 'video' ? this.cfg.generatedVideo : this.cfg.generatedImage) ?? [],
        exclude: this.cfg.excludeAncestors ?? [], srcExclude: this.cfg.imageSrcExclude ?? [],
      },
    );
  }

  /** Is this candidate a finished, full image (not a thumbnail / avatar / blurred preview)? A player with a file is finished. */
  protected isFinalImage(img: ImageCandidate): boolean {
    return this.kind === 'video' || (img.complete && img.width >= this.minImageSide && img.height >= this.minImageSide);
  }

  /** "images", or "a video": for the messages. */
  protected get results(): string {
    return this.kind === 'video' ? 'a video' : 'images';
  }

  protected async lastResponseText(page: Page): Promise<string> {
    for (const sel of this.cfg.responseContainer) {
      const loc = page.locator(sel);
      const n = await loc.count().catch(() => 0);
      if (n > 0) return (await loc.nth(n - 1).innerText().catch(() => '')) || '';
    }
    return '';
  }

  private async doneCount(page: Page): Promise<number> {
    const counts = await Promise.all((this.cfg.doneIndicators ?? []).map((sel) => page.locator(sel).count().catch(() => 0)));
    return Math.max(0, ...counts);
  }

  protected async submitAndWait(page: Page, input: Locator, wait: GenerationWait): Promise<ImageCandidate[]> {
    // Capture the baseline *before* submit. A fast result may already be marked done
    // when the send button's click resolves.
    const baseline = new Set((await this.collectImages(page)).map((i) => i.src));
    const doneBefore = await this.doneCount(page);
    wait.capture.start();
    await this.submit(page, input);
    wait.progress(`Prompt submitted, waiting for ${this.results}`);
    return this.waitForImages(page, baseline, wait, doneBefore);
  }

  /** Called again and again until something has been made. */
  protected async whileWaiting(_page: Page, _elapsedMs: number): Promise<void> {}

  protected async waitForImages(page: Page, baseline: Set<string>, wait: GenerationWait, doneBefore = 0): Promise<ImageCandidate[]> {
    const { timeoutMs, progress, capture, allowNetworkFallback } = wait;
    const { pollMs, stableMs } = this.cfg.timeouts;
    const started = Date.now();
    const deadline = started + timeoutMs;
    let lastSig = '';
    let stableSince = Date.now();
    let idleSince = 0;
    let lastReport = 0;
    let lastNetSize = 0;
    let netStableSince = Date.now();
    let sawBusy = false;
    const busyStaleMs = this.cfg.timeouts.busyStaleMs ?? 30_000;
    const currentImages = async () => (await this.collectImages(page)).filter((i) => !baseline.has(i.src) && this.isFinalImage(i));
    const fromNetwork = (): ImageCandidate[] => {
      if (!allowNetworkFallback || (!sawBusy && Date.now() - started < 60_000)) return [];
      return capture.list().filter((c) => !baseline.has(c.url))
        .map((c, i) => ({ src: c.url, width: 0, height: 0, complete: true, index: i, fromNetwork: true }));
    };

    while (Date.now() < deadline) {
      await this.whileWaiting(page, Date.now() - started);
      const busy = await anyVisible(page, this.cfg.busyIndicators);
      sawBusy ||= busy;
      const fresh = await currentImages();
      const sig = fresh.map((i) => i.src).join('|');
      if (sig !== lastSig) {
        lastSig = sig;
        stableSince = Date.now();
      }
      if (capture.size !== lastNetSize) {
        lastNetSize = capture.size;
        netStableSince = Date.now();
      }

      // A limit message next to finished images ("that was your last one") is not a failure.
      if (!fresh.length) await this.throwIfQuotaExceeded(busy);

      const stableFor = Date.now() - stableSince;
      // 1) DOM: new final images, generation finished, set unchanged for stableMs
      if (fresh.length && stableFor >= stableMs) {
        if (!busy) return fresh;
        // 1b) the site explicitly says it is done (e.g. Gemini "你的图片已准备就绪")
        if (this.cfg.doneIndicators?.length && (await this.doneCount(page)) > doneBefore) {
          this.log.info('done indicator present; ignoring busy indicator');
          return fresh;
        }
        // 1c) busy indicator is stale: images unchanged for a long time
        if (stableFor >= busyStaleMs) {
          this.log.warn(`busy indicator still visible but images unchanged for ${Math.round(stableFor / 1000)}s; accepting`);
          return fresh;
        }
      }

      if (!busy && !fresh.length) {
        if (!idleSince) idleSince = Date.now();
        const idleFor = Date.now() - idleSince;
        // 2) Network fallback: images arrived over the wire but DOM selectors missed them.
        //    Only after generation was actually observed (or a long time passed) — otherwise
        //    unrelated images loading right after submit (galleries, history) get picked up.
        const elapsed = Date.now() - started;
        if (capture.size && idleFor >= stableMs * 2 && Date.now() - netStableSince >= stableMs && elapsed > 15_000) {
          const found = fromNetwork();
          if (found.length) {
            this.log.warn('DOM image selectors matched nothing; using network-captured images');
            return found;
          }
        }
        // 3) Generation seems to have stopped without images: refusal / error?
        if (idleFor > 15_000 && elapsed > 20_000) {
          const text = await this.lastResponseText(page);
          const hit = this.cfg.errorTexts.find((t) => text.toLowerCase().includes(t.toLowerCase()));
          if (hit) throw new ProviderError('REFUSED', `${this.name} declined or failed: ${text.slice(0, 600)}`);
          if (idleFor > 45_000 && text.trim() && (!allowNetworkFallback || !capture.size || elapsed >= 60_000)) {
            throw new ProviderError('NO_IMAGES', `${this.name} replied without ${this.results}: ${text.slice(0, 600)}`);
          }
        }
      } else {
        idleSince = 0;
      }

      if (Date.now() - lastReport > 10_000) {
        lastReport = Date.now();
        progress(`Waiting... ${Math.round((Date.now() - started) / 1000)}s elapsed, busy=${busy}, dom=${fresh.length}, net=${capture.size}`);
      }
      await sleep(Math.min(pollMs, deadline - Date.now()));
    }

    const partial = await currentImages();
    if (partial.length) {
      this.log.warn('timeout reached, returning images found so far');
      return partial;
    }
    const found = fromNetwork();
    if (found.length) {
      this.log.warn('timeout reached, returning network-captured images');
      return found;
    }
    throw new ProviderError('TIMEOUT', `${this.name}: no ${this.kind} produced within ${timeoutMs}ms`);
  }

  // ----- download ------------------------------------------------------------------

  protected rewriteFullSize(src: string): string | null {
    for (const r of this.cfg.fullSizeUrlRewrite) {
      const re = new RegExp(r.pattern);
      if (re.test(src)) return src.replace(re, r.replace);
    }
    return null;
  }

  /** A direct download button is an alternative to the menu, not its first step.
   * Trying to find a menu item after clicking it used to discard a successful download. */
  protected async downloadControls(scope: Page | Locator): Promise<{ trigger: Locator; steps: string[][] }> {
    const [menu, ...steps] = this.cfg.downloadSteps ?? [];
    if (menu) {
      const trigger = await firstVisible(scope, menu, 2000);
      if (trigger) return { trigger, steps };
    }
    const direct = await firstVisible(scope, this.cfg.downloadButton, menu ? 0 : 2000);
    if (!direct) throw new Error('download button not found');
    return { trigger: direct, steps: [] };
  }

  /**
   * Use the site's own download flow for this image. Step 0 is searched inside the image's
   * container (hover first); later steps (menus in overlays) are searched page-wide.
   *
   * The bytes are taken from whichever arrives first: the full-size response the site fetches
   * for the download (network capture), or the browser download itself. The capture path matters
   * with a shared browser, where another connected process may own the download directory.
   */
  protected async nativeDownload(page: Page, img: ImageCandidate, total: number, capture: NetworkImageCapture): Promise<Buffer | null> {
    const imgLoc = page.locator(`img[src="${cssAttrEscape(img.src)}"]`).first();
    if ((await imgLoc.count()) === 0) throw new Error('image element is gone (src changed)');
    await imgLoc.scrollIntoViewIfNeeded().catch(() => undefined);
    await imgLoc.hover().catch(() => undefined);
    await sleep(500);

    let scope: Page | Locator = page;
    const tags = this.cfg.downloadContainer ?? [];
    if (tags.length) {
      const container = imgLoc.locator(`xpath=ancestor::*[${tags.map((t) => `self::${t}`).join(' or ')}][1]`);
      if ((await container.count()) > 0) scope = container;
      else if (total > 1) throw new Error('image container not found'); // a page-wide button would be ambiguous
    }

    const { trigger, steps } = await this.downloadControls(scope);
    await capture.settle();
    const before = new Set(capture.list().map((c) => c.url));
    const armed = await armDownload(page, 90_000);
    let downloaded: Buffer | null = null;
    let downloadDone = false;
    armed.result.then((b) => {
      downloaded = b;
      downloadDone = true;
    });

    try {
      await trigger.click({ timeout: 10_000 });
      for (const step of steps) {
        await sleep(400);
        const btn = await firstVisible(page, step, 3000);
        if (!btn) throw new Error('download menu item not found');
        await btn.click({ timeout: 10_000 });
      }
      return await this.awaitNativeBytes(capture, before, () => (downloadDone ? { buf: downloaded } : null));
    } finally {
      await armed.dispose();
    }
  }

  /** Wait for the browser download, or a new full-size image response, whichever comes first. */
  private async awaitNativeBytes(
    capture: NetworkImageCapture,
    before: Set<string>,
    download: () => { buf: Buffer | null } | null,
  ): Promise<Buffer> {
    const deadline = Date.now() + 90_000;
    let lastCount = 0;
    let changedAt = Date.now();
    while (Date.now() < deadline) {
      const d = download();
      if (d?.buf) return d.buf;
      if (d && !d.buf && !capture.list().some((c) => !before.has(c.url))) throw new Error('the browser download failed or was canceled');
      await capture.settle(500);
      const fresh = capture.list().filter((c) => !before.has(c.url));
      if (fresh.length !== lastCount) {
        lastCount = fresh.length;
        changedAt = Date.now();
      }
      if (fresh.length && Date.now() - changedAt > 1500) {
        const buf = capture.get(fresh[0].url); // list() is sorted largest first
        if (isImage(buf)) return buf;
      }
      await sleep(300);
    }
    throw new Error('clicked download, but no file or full-size response arrived within 90 s');
  }

  /** What the user has to know about the files of this task. */
  protected get warning(): string | undefined {
    const copies = [...this.copies].map((copy) => COPIES[copy]);
    return copies.length ? `没能下载原图，保存的是${copies.join('，还有')}。需要原图时，可以到 ${PROVIDER_LABEL[this.name]} 网页的历史对话里找。` : undefined;
  }

  protected async downloadImage(
    context: BrowserContext,
    page: Page,
    img: ImageCandidate,
    capture: NetworkImageCapture,
    total: number,
  ): Promise<Buffer> {
    // Where the site has a download for the original, its page shows a smaller copy.
    const shown = (b: Buffer): Buffer => {
      if (this.cfg.nativeDownload) this.copies.add('shown');
      return b;
    };
    if (img.fromNetwork) {
      const b = capture.get(img.src);
      if (isImage(b)) return shown(b);
    }

    if (this.cfg.nativeDownload && !img.fromNetwork) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const b = await this.nativeDownload(page, img, total, capture);
          if (isImage(b)) {
            this.log.info('saved via native download button');
            return b;
          }
          this.log.warn(`native download attempt ${attempt}: file is not an image`);
        } catch (e) {
          this.log.warn(`native download attempt ${attempt} failed: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
        }
        // reset hover / menus before retrying
        await page.keyboard.press('Escape').catch(() => undefined);
        await page.mouse.move(5, 5).catch(() => undefined);
        if (attempt === 1) await sleep(2000);
      }
    }

    const get = (u: string) => this.fetchFile(context, page, u);
    const full = this.rewriteFullSize(img.src);
    if (full && full !== img.src) {
      const b = await get(full);
      if (isImage(b)) {
        this.log.info('saved via full-size URL');
        return b;
      }
    }
    const captured = capture.get(img.src);
    if (isImage(captured)) {
      this.log.info('saved via captured network response');
      return shown(captured);
    }
    const direct = await get(img.src);
    if (isImage(direct)) return shown(direct);

    try {
      const b64 = await page.evaluate(async (src: string) => {
        const r = await fetch(src, { credentials: 'include', signal: AbortSignal.timeout(60_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const bytes = new Uint8Array(await r.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
      }, img.src);
      const b = Buffer.from(b64, 'base64');
      if (isImage(b)) return shown(b);
    } catch (e) {
      this.log.debug('in-page fetch failed', e);
    }

    // Single result: the generated image the page fetched while generating (display size, still
    // far better than a screenshot). Only for nativeDownload providers (Gemini), whose
    // networkImagePatterns match generated images only — ChatGPT serves uploads from the same URLs.
    if (total === 1 && this.cfg.nativeDownload) {
      const best = capture.list()[0];
      const b = best ? capture.get(best.url) : undefined;
      if (isImage(b)) {
        this.log.warn('saved via captured network image (display size, not the full-size download)');
        return shown(b);
      }
    }

    const loc = page.locator(`img[src="${cssAttrEscape(img.src)}"]`).first();
    if ((await loc.count()) > 0) {
      this.log.warn('falling back to element screenshot (lossy)');
      await this.saveDebugArtifacts(page, new Error('download fell back to element screenshot'), capture).catch(() => undefined);
      this.copies.add('screenshot');
      return loc.screenshot({ type: 'png' });
    }
    throw new ProviderError('DOWNLOAD_FAILED', `${this.name}: could not download ${img.src.slice(0, 120)}`);
  }

  /** With the cookies of the browser. null when the site does not give it out. */
  protected async fetchFile(context: BrowserContext, page: Page, url: string, timeout = 60_000): Promise<Buffer | null> {
    if (!/^https?:/.test(url)) return null;
    try {
      const res = await context.request.get(url, { timeout, headers: { Referer: page.url() } });
      try {
        return res.ok() ? await res.body() : null;
      } finally {
        // The shared context may survive many tasks. Playwright retains these bodies
        // in memory until the response (or the entire context) is disposed.
        await res.dispose().catch(() => undefined);
      }
    } catch (e) {
      this.log.debug(`request.get failed for ${url.slice(0, 120)}`, e);
      return null;
    }
  }

  /** The file that the page holds (Held), however large it is. */
  protected async takeFile(page: Page, size: number): Promise<Buffer> {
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

  // ----- diagnostics ---------------------------------------------------------------

  async saveDebugArtifacts(page: Page, error?: unknown, capture?: NetworkImageCapture): Promise<string | undefined> {
    if (page.isClosed()) return undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(APP_HOME, 'debug', `${stamp}-${this.name}${error ? '' : '-ok'}`);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'page.png'), fullPage: false, timeout: 10_000 }).catch(() => undefined);
    const dom = await simplifiedDom(page).catch((e) => `<!-- failed: ${e} -->`);
    fs.writeFileSync(path.join(dir, 'dom.html'), dom, 'utf-8');
    const images = await this.collectImages(page).catch(() => []);
    const meta = {
      provider: this.name,
      url: page.url(),
      time: new Date().toISOString(),
      error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : error ? String(error) : null,
      domImages: images,
      networkImages: capture?.list() ?? [],
      busyNow: await anyVisible(page, this.cfg.busyIndicators).catch(() => null),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
    this.log.warn(`debug artifacts saved to ${dir}`);
    return dir;
  }
}

/** The beginning and the end: what lies on top of the page is at its very end. */
export function shorten(html: string, max: number): string {
  if (html.length <= max) return html;
  const head = Math.round(max * 0.7);
  return `${html.slice(0, head)}\n<!-- ${html.length - max} characters left out -->\n${html.slice(head - max)}`;
}

/** Strip scripts/styles/svg paths and long attribute values so the DOM is small enough to read. */
export async function simplifiedDom(page: Page, maxChars = 400_000): Promise<string> {
  const html = await page.evaluate(() => {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('script, style, noscript, link[rel="stylesheet"], meta, path, defs, symbol').forEach((n) => n.remove());
    clone.querySelectorAll('*').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const keep = /^(id|class|role|aria-[\w-]+|data-testid|data-test-id|data-message-(?:author-)?role|data-pel-click|data-hatch-[\w-]+|type|name|placeholder|data-placeholder|contenteditable|alt|src|href|disabled|accept|title)$/i.test(attr.name);
        if (!keep) el.removeAttribute(attr.name);
        else if (attr.value.length > 160) el.setAttribute(attr.name, attr.value.slice(0, 160) + '…');
      }
    });
    return '<!DOCTYPE html>\n' + clone.outerHTML;
  });
  return shorten(html, maxChars);
}
