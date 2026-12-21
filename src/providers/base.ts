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
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { APP_HOME, createLogger, type Logger } from '../utils/logger.js';
import { assertReadableFiles, detectImageExt, ImageSaver } from '../utils/image.js';
import { NetworkImageCapture } from './capture.js';
import { armDownload } from '../browser/downloads.js';
import { polishPrompt } from './polish.js';
import { QuotaWatcher, type QuotaConfig, type QuotaHit } from './quota.js';

export type ProviderName = 'gemini' | 'chatgpt';

export interface GenerateOptions {
  prompt: string;
  outputDir: string;
  filename?: string;
  /** Absolute paths of local reference images (image-to-image / edit). */
  referenceImages?: string[];
  /** e.g. "1:1", "16:9", "9:16", "4:3" */
  aspectRatio?: string;
  /** ChatGPT: "instant" | "thinking"; Gemini: model / style option label. */
  mode?: string;
  /** Default 240000ms. */
  timeoutMs?: number;
  /** Ask the web app to expand the prompt before drawing (polish.ts). */
  polish?: boolean;
}

export interface GenerateResult {
  provider: ProviderName;
  savedFiles: string[];
  durationMs: number;
  notes?: string;
}

export interface RunHooks {
  onProgress?: (message: string) => void;
}

export interface ProviderTimeouts {
  navigationMs: number;
  promptReadyMs: number;
  submitMs: number;
  uploadMs: number;
  generateMs: number;
  stableMs: number;
  pollMs: number;
  /** Accept images that stayed unchanged this long even if a busy indicator is still visible (stale indicator). */
  busyStaleMs?: number;
}

export interface ProviderConfig extends QuotaConfig {
  url: string;
  timeouts: ProviderTimeouts;
  loggedOutIndicators: string[];
  /** Signed-out signals that are trusted even when a prompt box is visible (sites with a guest mode). */
  loggedOutStrongIndicators?: string[];
  /** Human-verification pages (captcha / Cloudflare challenge): visible selectors, URL and title regexes. */
  captchaIndicators?: string[];
  captchaUrlPatterns?: string[];
  captchaTitlePatterns?: string[];
  promptInput: string[];
  sendButton: string[];
  busyIndicators: string[];
  /** Positive "finished" signals (matched by presence, not visibility — they are often screen-reader-only). */
  doneIndicators?: string[];
  uploadStrategy?: ('input' | 'chooser')[];
  fileInput: string[];
  uploadSteps: string[][];
  uploadArea?: string[];
  uploadPreview?: string[];
  uploadPendingIndicators: string[];
  uploadBlockers?: string[];
  responseContainer: string[];
  /** ChatGPT: sidebar links to conversations; a new one after submit is followed. */
  conversationLinks?: string[];
  generatedImage: string[];
  /** Images inside any of these ancestors are ignored (e.g. user-uploaded references). */
  excludeAncestors?: string[];
  /** Regexes; images whose src matches are ignored (avatars, gallery, icons). */
  imageSrcExclude?: string[];
  networkImagePatterns?: string[];
  networkImageExclude?: string[];
  nativeDownload?: boolean;
  downloadContainer?: string[];
  downloadButton: string[];
  /** Multi-step native download, e.g. [["overflow menu button"], ["download menu item"]]. Step 0 is scoped to the image container. */
  downloadSteps?: string[][];
  fullSizeUrlRewrite: { pattern: string; replace: string }[];
  errorTexts: string[];
  modeSwitch?: { openButton: string[]; option: string[] };
  modeAliases?: Record<string, string[]>;
  /** Real aspect-ratio menu ({ratio} placeholder in option selectors). Falls back to the prompt template. */
  aspectRatioControl?: { openButton: string[]; option: string[] };
  aspectRatioPromptTemplate?: string;
}

export type ProviderErrorCode =
  | 'AUTH_REQUIRED'
  | 'CAPTCHA_REQUIRED'
  | 'QUOTA_EXCEEDED'
  | 'PROMPT_NOT_FOUND'
  | 'SUBMIT_FAILED'
  | 'UPLOAD_FAILED'
  | 'TIMEOUT'
  | 'REFUSED'
  | 'NO_IMAGES'
  | 'DOWNLOAD_FAILED';

export type LoginState = 'logged_in' | 'logged_out' | 'captcha_required' | 'unknown';

export class ProviderError extends Error {
  constructor(
    public readonly code: ProviderErrorCode,
    message: string,
    public debugDir?: string,
    /** QUOTA_EXCEEDED: recovery time stated by the site, e.g. "约 1 小时 24 分钟后". */
    public retryHint?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(here, '..', '..');

let cachedConfig: Record<string, ProviderConfig> | null = null;
export function loadSelectors(): Record<string, ProviderConfig> {
  if (cachedConfig) return cachedConfig;
  const file = process.env.WIB_SELECTORS || path.join(PROJECT_ROOT, 'config', 'selectors.json');
  const raw = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
  cachedConfig = JSON.parse(raw);
  return cachedConfig!;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ImageCandidate {
  src: string;
  width: number;
  height: number;
  complete: boolean;
  index: number;
  /** Detected only via network capture (no matching DOM node). */
  fromNetwork?: boolean;
}

/** Returns the first visible locator among candidates, polling until timeout. */
export async function firstVisible(page: Page | Locator, selectors: string[], timeoutMs: number, pollMs = 300): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.isVisible()) return loc;
      } catch {
        /* invalid selector or detached: ignore */
      }
    }
    if (timeoutMs <= 0) break;
    await sleep(pollMs);
  } while (Date.now() < deadline);
  return null;
}

export async function anyVisible(page: Page, selectors: string[]): Promise<boolean> {
  return (await firstVisible(page, selectors, 0)) !== null;
}

/** Max number of visible matches over the candidate selectors (max, not sum, so overlapping selectors don't double count). */
export async function countVisible(page: Page, selectors: string[] = []): Promise<number> {
  let best = 0;
  for (const sel of selectors) {
    try {
      const all = (await page.locator(sel).all()).slice(0, 50);
      let n = 0;
      for (const l of all) if (await l.isVisible().catch(() => false)) n++;
      best = Math.max(best, n);
    } catch {
      /* ignore */
    }
  }
  return best;
}

function isImage(buf: Buffer | undefined | null): buf is Buffer {
  return !!buf && buf.length > 2048 && !!detectImageExt(buf);
}

function cssAttrEscape(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// ---------------------------------------------------------------------------
// base provider
// ---------------------------------------------------------------------------

/** Failures that a limit message on the page can explain. */
const QUOTA_MAY_EXPLAIN: ReadonlySet<ProviderErrorCode> = new Set(['PROMPT_NOT_FOUND', 'SUBMIT_FAILED', 'UPLOAD_FAILED', 'TIMEOUT', 'NO_IMAGES']);
/** Cloudflare's "Just a moment" page usually clears by itself; only a page that stays is reported. */
const CAPTCHA_GRACE_MS = 8000;

export abstract class BaseProvider {
  abstract readonly name: ProviderName;
  protected log!: Logger;
  protected cfg!: ProviderConfig;
  private quota?: QuotaWatcher;

  protected init(): void {
    this.log = createLogger(this.name);
    const all = loadSelectors();
    const c = all[this.name];
    if (!c) throw new Error(`selectors.json has no section "${this.name}"`);
    this.cfg = c;
  }

  get url(): string {
    return this.cfg.url;
  }

  // ----- public API ---------------------------------------------------------

  async generate(context: BrowserContext, page: Page, opts: GenerateOptions, hooks: RunHooks = {}): Promise<GenerateResult> {
    const started = Date.now();
    const notes: string[] = [];
    const progress = (m: string) => {
      this.log.info(m);
      hooks.onProgress?.(m);
    };
    const refs = assertReadableFiles(opts.referenceImages ?? []);
    const capture = new NetworkImageCapture(page, this.cfg.networkImagePatterns ?? [], this.cfg.networkImageExclude ?? [], this.log);
    const quota = (this.quota = new QuotaWatcher(page, this.cfg, opts.prompt, this.log));
    quota.start();

    try {
      progress(`Opening ${this.cfg.url}`);
      await this.openFresh(page);
      const input = await this.waitForPromptOrLogin(page);
      const already = await quota.before();
      if (already) throw this.quotaError(already);

      if (opts.mode) {
        const ok = await this.applyMode(page, opts.mode);
        notes.push(ok ? `mode "${opts.mode}" selected` : `mode "${opts.mode}" could not be selected (UI not found); used default`);
      }

      let ratioApplied = false;
      if (opts.aspectRatio && this.cfg.aspectRatioControl) {
        ratioApplied = await this.applyAspectRatio(page, opts.aspectRatio, input);
        notes.push(ratioApplied ? `aspect ratio ${opts.aspectRatio} selected in UI` : `aspect ratio ${opts.aspectRatio} passed via prompt (UI option not found)`);
      }

      if (refs.length) {
        progress(`Uploading ${refs.length} reference image(s)`);
        const note = await this.uploadReferences(page, refs);
        if (note) notes.push(note);
      }

      const prompt = this.buildPrompt(opts, ratioApplied);
      if (opts.polish) notes.push('提示词已由网页模型润色');
      progress('Typing prompt');
      await this.typePrompt(page, input, prompt);

      const baseline = new Set((await this.collectImages(page)).map((i) => i.src));
      capture.start();
      await this.submit(page, input);
      progress('Prompt submitted, waiting for images');

      const timeoutMs = opts.timeoutMs ?? this.cfg.timeouts.generateMs ?? 240_000;
      const images = await this.waitForImages(page, baseline, timeoutMs, progress, capture);
      progress(`Got ${images.length} image(s), downloading`);
      await capture.settle();

      const saver = new ImageSaver(opts.outputDir, this.name, opts.prompt, opts.filename);
      const savedFiles: string[] = [];
      for (const img of images) {
        const buf = await this.downloadImage(context, page, img, capture, images.length);
        const file = saver.save(buf);
        if (file) savedFiles.push(file);
      }
      if (!savedFiles.length) throw new ProviderError('DOWNLOAD_FAILED', 'Images were detected but none could be saved');

      if (process.env.WIB_DEBUG === '1') {
        const dir = await this.saveDebugArtifacts(page, null, capture).catch(() => undefined);
        if (dir) notes.push(`debug: ${dir}`);
      }
      await page.goto('about:blank').catch(() => undefined);
      return { provider: this.name, savedFiles, durationMs: Date.now() - started, notes: notes.join('; ') || undefined };
    } catch (caught) {
      // Whatever failed, a verification page in front of it is the real cause.
      let e = caught;
      const code = caught instanceof ProviderError ? caught.code : null;
      if (code !== 'AUTH_REQUIRED' && code !== 'CAPTCHA_REQUIRED' && code !== 'QUOTA_EXCEEDED' && code !== 'REFUSED') {
        const limit = code && QUOTA_MAY_EXPLAIN.has(code) ? await quota.explain() : null;
        if (await this.detectCaptcha(page)) {
          e = new ProviderError('CAPTCHA_REQUIRED', `${this.name}: the site shows a human-verification page (${page.url().slice(0, 100)}).`);
        } else if (limit) {
          e = this.quotaError(limit);
        }
      }
      const debugDir = await this.saveDebugArtifacts(page, e, capture).catch(() => undefined);
      const suffix = debugDir ? `\n(debug artifacts: ${debugDir})` : '';
      if (e instanceof ProviderError) {
        e.debugDir = debugDir;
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

  private quotaError(hit: QuotaHit): ProviderError {
    return new ProviderError('QUOTA_EXCEEDED', `${this.name}: image quota reached (${hit.source}): ${hit.message}`, undefined, hit.retryHint);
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

  protected async openFresh(page: Page): Promise<void> {
    await page.goto(this.cfg.url, { waitUntil: 'domcontentloaded', timeout: this.cfg.timeouts.navigationMs });
  }

  protected async waitForPromptOrLogin(page: Page): Promise<Locator> {
    const deadline = Date.now() + this.cfg.timeouts.promptReadyMs;
    let captchaSince = 0;
    let guestSince = 0;
    while (Date.now() < deadline) {
      const input = await firstVisible(page, this.cfg.promptInput, 0);
      if (input) {
        // ChatGPT shows the prompt box to signed-out visitors too, next to its login button.
        if (!(await anyVisible(page, this.cfg.loggedOutStrongIndicators ?? []))) return input;
        guestSince ||= Date.now();
        if (Date.now() - guestSince >= 1500) throw new ProviderError('AUTH_REQUIRED', `${this.name}: not logged in (guest page).`);
        await sleep(500);
        continue;
      }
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
    let p = opts.polish ? polishPrompt(opts.prompt, !!opts.referenceImages?.length) : opts.prompt.trim();
    if (opts.aspectRatio && !ratioApplied && this.cfg.aspectRatioPromptTemplate) {
      p += this.cfg.aspectRatioPromptTemplate.replace('{ratio}', opts.aspectRatio);
    }
    return p;
  }

  protected async applyMode(page: Page, mode: string): Promise<boolean> {
    const ms = this.cfg.modeSwitch;
    if (!ms) return false;
    const labels = this.cfg.modeAliases?.[mode.toLowerCase()] ?? [mode];
    const opener = await firstVisible(page, ms.openButton, 3000);
    if (!opener) return false;
    await opener.click();
    await sleep(400);
    for (const label of labels) {
      const opt = await firstVisible(
        page,
        ms.option.map((s) => s.replaceAll('{mode}', label)),
        1500,
      );
      if (opt) {
        await opt.click();
        await sleep(500);
        await page.keyboard.press('Escape').catch(() => undefined);
        return true;
      }
    }
    await page.keyboard.press('Escape').catch(() => undefined);
    return false;
  }

  protected async applyAspectRatio(page: Page, ratio: string, input?: Locator): Promise<boolean> {
    const c = this.cfg.aspectRatioControl;
    if (!c) return false;
    // Gemini keeps the option chips in a zero-height row until the composer is focused, and focus
    // right after load may not "take" yet — so focus + look, repeatedly, for a bounded time.
    let opener: Locator | null = null;
    const deadline = Date.now() + 10_000;
    while (!opener && Date.now() < deadline) {
      if (input) await input.click().catch(() => undefined);
      opener = await firstVisible(page, c.openButton, 1200);
      if (!opener) await sleep(500);
    }
    if (!opener) {
      this.log.warn('aspect ratio control not found');
      return false;
    }
    await opener.click().catch(() => undefined);
    await sleep(400);
    const opt = await firstVisible(
      page,
      c.option.map((s) => s.replaceAll('{ratio}', ratio)),
      2000,
    );
    if (opt) {
      await opt.click().catch(() => undefined);
      await sleep(400);
      await page.keyboard.press('Escape').catch(() => undefined); // close the menu if it stayed open
      this.log.info(`aspect ratio ${ratio} selected`);
      return true;
    }
    this.log.warn(`aspect ratio option "${ratio}" not in menu; falling back to prompt text`);
    await page.keyboard.press('Escape').catch(() => undefined);
    return false;
  }

  // ----- upload ----------------------------------------------------------------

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
      await chooser.setFiles(files);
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
        await loc.setInputFiles(files);
        this.log.debug(`setInputFiles via ${sel}`);
        return true;
      } catch (e) {
        this.log.debug(`setInputFiles failed on ${sel}`, e);
      }
    }
    return false;
  }

  /** Uploads references and waits until previews are present and no scoped spinner is visible. Returns an optional note. */
  protected async uploadReferences(page: Page, files: string[]): Promise<string | undefined> {
    const t = this.cfg.timeouts.uploadMs;
    const previewsBefore = await countVisible(page, this.cfg.uploadPreview);
    const pendingBefore = await countVisible(page, this.cfg.uploadPendingIndicators);

    let uploaded = false;
    for (const strategy of this.cfg.uploadStrategy ?? ['chooser', 'input']) {
      uploaded = strategy === 'chooser' ? await this.uploadViaChooser(page, files) : await this.uploadViaInput(page, files);
      if (uploaded) {
        this.log.info(`reference upload via ${strategy}`);
        break;
      }
    }
    if (!uploaded) {
      if (await anyVisible(page, this.cfg.uploadBlockers ?? [])) {
        throw new ProviderError('UPLOAD_FAILED', `${this.name}: a dialog is blocking uploads. Run once with SHOW_BROWSER=1 and confirm it manually.`);
      }
      throw new ProviderError('UPLOAD_FAILED', `${this.name}: could not find an upload control for reference images`);
    }

    const start = Date.now();
    let previewSeen = false;
    await sleep(1500);
    while (Date.now() - start < t) {
      if (await anyVisible(page, this.cfg.uploadBlockers ?? [])) {
        throw new ProviderError('UPLOAD_FAILED', `${this.name}: a dialog appeared after upload. Run once with SHOW_BROWSER=1 and confirm it manually.`);
      }
      const previews = await countVisible(page, this.cfg.uploadPreview);
      const pending = await countVisible(page, this.cfg.uploadPendingIndicators);
      previewSeen ||= previews > previewsBefore;
      // Only a spinner count ABOVE the idle baseline means "still uploading".
      const idle = pending <= pendingBefore;
      if (previewSeen && idle) {
        await sleep(1000);
        return undefined;
      }
      if (!previewSeen && idle && Date.now() - start > 20_000) {
        this.log.warn('upload preview not detected (selectors may be stale); continuing');
        return 'reference upload could not be confirmed by preview detection';
      }
      await sleep(700);
    }
    throw new ProviderError('UPLOAD_FAILED', `${this.name}: reference image upload did not finish within ${t}ms`);
  }

  // ----- prompt + submit ---------------------------------------------------------

  protected async readInput(input: Locator): Promise<string> {
    const t = await input.innerText({ timeout: 1000 }).catch(() => null);
    if (t !== null) return t.trim();
    return ((await input.inputValue({ timeout: 1000 }).catch(() => '')) || '').trim();
  }

  protected async typePrompt(page: Page, input: Locator, prompt: string): Promise<void> {
    await input.click();
    try {
      await input.fill(prompt);
    } catch {
      await page.keyboard.insertText(prompt);
    }
    const probe = prompt.trim().slice(0, 12);
    if (!(await this.readInput(input)).includes(probe)) {
      this.log.warn('fill() did not stick, retrying with insertText');
      await input.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(prompt);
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
      if (page.url() !== urlBefore) return true;
      if (await anyVisible(page, this.cfg.busyIndicators)) return true;
      if ((await this.responseCount(page)) > responsesBefore) return true;
      if ((await this.readInput(input)) === '') return true;
      await this.throwIfQuotaExceeded();
      await sleep(300);
    }
    return false;
  }

  /** The send button only appears after text is entered: wait for it, click, verify; fall back to Enter. */
  protected async submit(page: Page, input: Locator): Promise<void> {
    const urlBefore = page.url();
    const responsesBefore = await this.responseCount(page);
    const btn = await firstVisible(page, this.cfg.sendButton, this.cfg.timeouts.submitMs ?? 10_000);
    if (btn) {
      await btn.click().catch((e) => this.log.warn('send click failed', e));
    } else {
      this.log.warn('send button did not appear, pressing Enter');
      await input.click().catch(() => undefined);
      await page.keyboard.press('Enter');
    }
    if (await this.waitSubmitted(page, input, urlBefore, responsesBefore, 8000)) return;

    this.log.warn('submission not confirmed, pressing Enter');
    await input.click().catch(() => undefined);
    await page.keyboard.press('Enter');
    if (await this.waitSubmitted(page, input, urlBefore, responsesBefore, 8000)) return;
    throw new ProviderError('SUBMIT_FAILED', `${this.name}: prompt was typed but could not be submitted (send button / Enter had no effect)`);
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
            const img = n as HTMLImageElement;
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
            out.push({ src, width: img.naturalWidth, height: img.naturalHeight, complete: img.complete, index: idx++ });
          });
        }
        return out;
      },
      { selectors: this.cfg.generatedImage, exclude: this.cfg.excludeAncestors ?? [], srcExclude: this.cfg.imageSrcExclude ?? [] },
    );
  }

  /** Is this candidate a finished, full image (not a thumbnail / avatar / blurred preview)? */
  protected isFinalImage(img: ImageCandidate): boolean {
    return img.complete && img.width >= 256 && img.height >= 256;
  }

  protected async lastResponseText(page: Page): Promise<string> {
    for (const sel of this.cfg.responseContainer) {
      const loc = page.locator(sel);
      const n = await loc.count().catch(() => 0);
      if (n > 0) return (await loc.nth(n - 1).innerText().catch(() => '')) || '';
    }
    return '';
  }

  protected async waitForImages(
    page: Page,
    baseline: Set<string>,
    timeoutMs: number,
    progress: (m: string) => void,
    capture: NetworkImageCapture,
  ): Promise<ImageCandidate[]> {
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
    const doneCount = async () => {
      let n = 0;
      for (const sel of this.cfg.doneIndicators ?? []) n = Math.max(n, await page.locator(sel).count().catch(() => 0));
      return n;
    };
    const doneBefore = await doneCount();

    const fromNetwork = (): ImageCandidate[] =>
      capture.list().map((c, i) => ({ src: c.url, width: 0, height: 0, complete: true, index: i, fromNetwork: true }));

    while (Date.now() < deadline) {
      const busy = await anyVisible(page, this.cfg.busyIndicators);
      sawBusy ||= busy;
      const fresh = (await this.collectImages(page)).filter((i) => !baseline.has(i.src) && this.isFinalImage(i));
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
      if (fresh.length && !busy && stableFor >= stableMs) return fresh;
      if (fresh.length && busy && stableFor >= stableMs) {
        // 1b) the site explicitly says it is done (e.g. Gemini "你的图片已准备就绪")
        if (this.cfg.doneIndicators?.length && (await doneCount()) > doneBefore) {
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
        if (capture.size && (sawBusy || elapsed > 60_000) && idleFor >= stableMs * 2 && Date.now() - netStableSince >= stableMs && Date.now() - started > 15_000) {
          this.log.warn('DOM image selectors matched nothing; using network-captured images');
          return fromNetwork();
        }
        // 3) Generation seems to have stopped without images: refusal / error?
        if (idleFor > 15_000 && Date.now() - started > 20_000) {
          const text = await this.lastResponseText(page);
          const hit = this.cfg.errorTexts.find((t) => text.toLowerCase().includes(t.toLowerCase()));
          if (hit) throw new ProviderError('REFUSED', `${this.name} declined or failed: ${text.slice(0, 600)}`);
          if (idleFor > 45_000 && text.trim()) {
            throw new ProviderError('NO_IMAGES', `${this.name} replied without images: ${text.slice(0, 600)}`);
          }
        }
      } else {
        idleSince = 0;
      }

      if (Date.now() - lastReport > 10_000) {
        lastReport = Date.now();
        progress(`Waiting... ${Math.round((Date.now() - started) / 1000)}s elapsed, busy=${busy}, dom=${fresh.length}, net=${capture.size}`);
      }
      await sleep(pollMs);
    }

    const partial = (await this.collectImages(page)).filter((i) => !baseline.has(i.src) && this.isFinalImage(i));
    if (partial.length) {
      this.log.warn('timeout reached, returning images found so far');
      return partial;
    }
    if (capture.size) {
      this.log.warn('timeout reached, returning network-captured images');
      return fromNetwork();
    }
    throw new ProviderError('TIMEOUT', `${this.name}: no image produced within ${timeoutMs}ms`);
  }

  // ----- download ------------------------------------------------------------------

  protected rewriteFullSize(src: string): string | null {
    for (const r of this.cfg.fullSizeUrlRewrite ?? []) {
      const re = new RegExp(r.pattern);
      if (re.test(src)) return src.replace(re, r.replace);
    }
    return null;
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

    const steps = this.cfg.downloadSteps?.length ? this.cfg.downloadSteps : [this.cfg.downloadButton];
    let scope: Page | Locator = page;
    const tags = this.cfg.downloadContainer ?? [];
    if (tags.length) {
      const container = imgLoc.locator(`xpath=ancestor::*[${tags.map((t) => `self::${t}`).join(' or ')}][1]`);
      if ((await container.count()) > 0) scope = container;
      else if (total > 1) throw new Error('image container not found'); // a page-wide button would be ambiguous
    }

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
      for (let i = 0; i < steps.length; i++) {
        const btn = await firstVisible(i === 0 ? scope : page, steps[i], i === 0 ? 2000 : 3000);
        if (!btn) {
          await page.keyboard.press('Escape').catch(() => undefined);
          throw new Error(`step ${i + 1}/${steps.length} not found`);
        }
        await btn.click({ timeout: 10_000 });
        await sleep(400);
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

  protected async downloadImage(
    context: BrowserContext,
    page: Page,
    img: ImageCandidate,
    capture: NetworkImageCapture,
    total: number,
  ): Promise<Buffer> {
    if (img.fromNetwork) {
      const b = capture.get(img.src);
      if (isImage(b)) return b;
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
        await sleep(2000);
      }
    }

    const get = async (u: string): Promise<Buffer | null> => {
      if (!/^https?:/.test(u)) return null;
      try {
        const res = await context.request.get(u, { timeout: 60_000, headers: { Referer: page.url() } });
        return res.ok() ? await res.body() : null;
      } catch (e) {
        this.log.debug(`request.get failed for ${u.slice(0, 120)}`, e);
        return null;
      }
    };

    const full = this.rewriteFullSize(img.src);
    if (full) {
      const b = await get(full);
      if (isImage(b)) {
        this.log.info('saved via full-size URL');
        return b;
      }
    }
    const captured = capture.get(img.src);
    if (isImage(captured)) {
      this.log.info('saved via captured network response');
      return captured;
    }
    const direct = await get(img.src);
    if (isImage(direct)) return direct;

    try {
      const b64 = await page.evaluate(async (src: string) => {
        const r = await fetch(src, { credentials: 'include' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const bytes = new Uint8Array(await r.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(s);
      }, img.src);
      const b = Buffer.from(b64, 'base64');
      if (isImage(b)) return b;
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
        return b;
      }
    }

    const loc = page.locator(`img[src="${cssAttrEscape(img.src)}"]`).first();
    if ((await loc.count()) > 0) {
      this.log.warn('falling back to element screenshot (lossy)');
      await this.saveDebugArtifacts(page, new Error('download fell back to element screenshot'), capture).catch(() => undefined);
      return loc.screenshot({ type: 'png' });
    }
    throw new ProviderError('DOWNLOAD_FAILED', `${this.name}: could not download ${img.src.slice(0, 120)}`);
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

/** Strip scripts/styles/svg paths and long attribute values so the DOM is small enough to read. */
export async function simplifiedDom(page: Page, maxChars = 400_000): Promise<string> {
  const html = await page.evaluate(() => {
    const clone = document.documentElement.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('script, style, noscript, link[rel="stylesheet"], meta, path, defs, symbol').forEach((n) => n.remove());
    clone.querySelectorAll('*').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const keep = /^(id|class|role|aria-[\w-]+|data-testid|data-test-id|data-message-author-role|type|name|placeholder|data-placeholder|contenteditable|alt|src|href|disabled|accept|title)$/i.test(attr.name);
        if (!keep) el.removeAttribute(attr.name);
        else if (attr.value.length > 160) el.setAttribute(attr.name, attr.value.slice(0, 160) + '…');
      }
    });
    return '<!DOCTYPE html>\n' + clone.outerHTML;
  });
  return html.length > maxChars ? html.slice(0, maxChars) + '\n<!-- truncated -->' : html;
}
