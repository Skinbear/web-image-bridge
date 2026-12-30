/**
 * Google Flow: https://flow.google.com/
 *
 * Pictures cost no credits and come from generate(), like those of the other platforms. Videos cost credits: jobs
 * (src/jobs) decide what is sent and remember it, with this class as their driver.
 *
 * Everything happens in one project that is used again and again. flow-page.ts knows the page up to the click that
 * sends a request, flow-results.ts what follows it, flow-rules.ts what may be asked for.
 */
import type { BrowserContext, Page } from 'playwright-core';
import { withSubmitLock } from '../browser/queue.js';
import type { Look, Prepared, VideoDriver } from '../jobs/manager.js';
import type { VideoJob } from '../jobs/store.js';
import { CancelledError } from '../utils/cancel.js';
import { ImageSaver, validateImage } from '../utils/image.js';
import { InvalidInputError } from '../utils/input.js';
import { BaseProvider } from './base.js';
import { FlowPage, matches, readPicture, trouble, type Setup } from './flow-page.js';
import { flowPause } from './flow-pause.js';
import { bestFreeSize, exactSize, FlowResults, type Wish } from './flow-results.js';
import { checkFlowImage, checkFlowVideo, flowProjectOf, flowProjectUrl, planFlowVideo } from './flow-rules.js';
import { FlowMemory, type FlowCredits } from './flow-state.js';
import { jitter, sleep } from './locators.js';
import { ProviderError, type GenerateOptions, type GenerateResult, type GenerateVideoOptions, type LoginState, type MediaKind, type RunHooks } from './types.js';

/** A project of ours has this name. */
const PROJECT_NAME = 'web-image-bridge';
const CREDITS_MS = 10 * 60_000;
/** A page that has been open for long may have stopped listening. The addresses of files in it expire after ten minutes. */
const REOPEN_MS = 5 * 60_000;
/** The least that a picture of this size has: 1K is about a million pixels, whatever its shape. */
const PIXELS: Record<string, number> = { '1k': 500_000, '2k': 2_500_000, '4k': 10_000_000, '8k': 40_000_000 };

type Progress = RunHooks['onProgress'];

/** What belongs to one page. */
interface Desk {
  ui: FlowPage;
  results: FlowResults;
  /** What has been set up in it, and is sent next. */
  wish?: Wish & { requestedAt: number };
}

export class FlowProvider extends BaseProvider implements VideoDriver {
  readonly provider = 'flow' as const;
  private readonly desks = new WeakMap<Page, Desk>();

  constructor(private readonly memory = new FlowMemory()) {
    super('flow', 512);
  }

  private desk(page: Page): Desk {
    let desk = this.desks.get(page);
    if (!desk) {
      const ui = new FlowPage(page, this.cfg, this.log);
      this.desks.set(page, (desk = { ui, results: new FlowResults(ui, (size) => this.takeFile(page, size), (e) => this.saveDebugArtifacts(page, e)) }));
    }
    return desk;
  }

  // ----- login, project and credits ----------------------------------------------------

  /** Also finds the project and reads the credits, for `status`. It never makes a project. */
  override async checkLogin(page: Page): Promise<LoginState> {
    const { ui } = this.desk(page);
    try {
      await ui.open(this.cfg.url);
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'AUTH_REQUIRED') return 'logged_out';
      if (e instanceof ProviderError && e.code === 'CAPTCHA_REQUIRED') return 'captcha_required';
      throw e;
    }
    try {
      await ui.dismissOverlays();
      await this.readFlowCredits(page);
      if (!flowProjectOf() && !this.memory.read().projectUrl) {
        const projectUrl = await ui.findProject(PROJECT_NAME);
        if (projectUrl) await this.memory.save({ projectUrl: this.projectAddress(projectUrl) });
      }
    } catch (e) {
      this.log.warn('signed in, but the credits or the project could not be read', e);
    }
    return 'logged_in';
  }

  /** What is left on the account. Reading it is free, but takes a few clicks: an answer is good for ten minutes. */
  async readFlowCredits(page: Page): Promise<FlowCredits | undefined> {
    const { credits: last } = this.memory.read();
    const age = last ? Date.now() - Date.parse(last.at) : Infinity;
    if (age >= 0 && age < CREDITS_MS) return last;
    const seen = await this.desk(page).ui.credits();
    const credits = seen && { amount: seen.credits, ...(seen.plan ? { plan: seen.plan } : {}), at: new Date().toISOString() };
    await this.memory.save({ credits });
    return credits;
  }

  /** Only at Google, or where a selector file of the user's own (or a test) says that Flow is. */
  private projectAddress(value: string): string {
    const { origin } = new URL(this.cfg.url);
    const url = URL.canParse(value) ? new URL(value) : undefined;
    const id = url?.origin === origin && origin !== 'https://flow.google.com' && /^\/project\/[\w-]+/.exec(url.pathname)?.[0];
    return id ? origin + id : flowProjectUrl(value);
  }

  /** The project that the user has named, else the one of the last time, else ours in the list, else a new one. */
  private async enterProject({ ui, ui: { page } }: Desk, named?: string): Promise<string> {
    const given = named ?? flowProjectOf();
    const known = given ?? this.memory.read().projectUrl;
    if (known) {
      const url = this.projectAddress(known);
      if (await ui.open(url) === 'project') return url;
      if (given) {
        throw new InvalidInputError(`打不开这个 Flow 项目：${url}`, ['它可能已被删除，或者属于另一个 Google 账号。换一个项目地址，或去掉 projectUrl 和环境变量 FLOW_PROJECT_URL，让工具自己选择项目。']);
      }
      this.log.warn('the project of the last time is gone');
      await this.memory.save({ projectUrl: undefined });
    }
    if (await ui.open(this.cfg.url) !== 'home') throw trouble('PROMPT_NOT_FOUND', 'the list of projects did not open');
    await ui.dismissOverlays();
    const ours = await ui.findProject(PROJECT_NAME);
    if (!ours) await ui.createProject();
    else if (await ui.open(ours) !== 'project') throw trouble('PROMPT_NOT_FOUND', 'the project does not open');
    const projectUrl = this.projectAddress(page.url());
    // First of all: whatever goes wrong now, there will be no second one.
    await this.memory.save({ projectUrl });
    if (!ours) {
      this.log.info('made a new project');
      await ui.nameProject(PROJECT_NAME).catch((e) => this.log.warn('the new project could not be renamed', e));
    }
    return projectUrl;
  }

  // ----- a request ---------------------------------------------------------------------

  /** Everything up to the click. Costs nothing. */
  private async setUp(page: Page, requestedAt: number, setup: Setup, prompt: string, files: { path: string; frame?: 0 | 1 }[], projectUrl?: string, onProgress?: Progress): Promise<Prepared> {
    const desk = this.desk(page);
    const { ui, results } = desk;
    for (const { path } of files) await readPicture(path);
    onProgress?.('Opening the project in Flow');
    const project = await this.enterProject(desk, projectUrl);
    await ui.dismissOverlays();
    await ui.ensureManualMode();
    onProgress?.('Choosing the options');
    const model = await ui.choose(setup);
    await ui.removeFiles();
    for (const [i, { path, frame }] of files.entries()) {
      onProgress?.(`Uploading picture ${i + 1} of ${files.length}`);
      await ui.attach(path, frame, requestedAt);
    }
    await ui.typePrompt(prompt);
    const baselineMediaKeys = await results.baseline();
    const estimatedCredits = await ui.check(setup, model);
    desk.wish = { requestedAt, kind: setup.kind, prompt, count: setup.count, before: baselineMediaKeys, ids: [] };
    const settings = [model, setup.resolution, setup.ratio, ...(setup.seconds ? [`${setup.seconds} s`] : []), `x${setup.count}`].join(', ');
    onProgress?.(`Ready to send (${settings}): ${estimatedCredits ?? 'unknown'} credits`);
    return { projectUrl: project, estimatedCredits, baselineMediaKeys, notes: settings };
  }

  /** What goes wrong is told with a picture of the page. */
  private async explained<T>(page: Page, kind: MediaKind, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (caught) {
      let e = caught instanceof Error ? caught : new Error(String(caught));
      if (page.isClosed() || e instanceof CancelledError || e instanceof InvalidInputError) throw e;
      if (e instanceof ProviderError && e.code === 'FLOW_PAUSED') throw Object.assign(e, { kind });
      // A specific rejection must never become a generic challenge that permits fallback.
      if (!(e instanceof ProviderError && e.code === 'RECAPTCHA_UNUSUAL_ACTIVITY') && await this.detectCaptcha(page)) {
        const { charged } = e as ProviderError;
        e = Object.assign(new ProviderError('CAPTCHA_REQUIRED', 'flow: the site shows a human-verification page'), charged ? { charged } : {});
      }
      const debugDir = (e as ProviderError).debugDir ?? await this.saveDebugArtifacts(page, e).catch(() => undefined);
      if (debugDir && !e.message.includes(debugDir)) e.message += `\n(debug artifacts: ${debugDir})`;
      throw Object.assign(e, { kind, debugDir });
    }
  }

  // ----- pictures ----------------------------------------------------------------------

  override async generate(_context: BrowserContext, page: Page, opts: GenerateOptions, hooks: RunHooks = {}): Promise<GenerateResult> {
    const started = Date.now();
    checkFlowImage(opts);
    const { model = 'nano-banana-3', aspectRatio = '16:9', resolution = '1k', count = 1, prompt } = opts;
    const { results } = this.desk(page);
    const progress = (message: string) => {
      this.log.info(message);
      hooks.onProgress?.(message);
    };
    return this.explained(page, 'image', async () => {
      try {
        const setup: Setup = { kind: 'image', models: [model], ratio: aspectRatio, resolution: resolution === '1k' ? '1K' : '2K', count };
        const files = (opts.referenceImages ?? []).map((path) => ({ path }));
        const requestedAt = hooks.requestedAt ?? started;
        const { projectUrl, wish } = await withSubmitLock(this.name, () => flowPause.guard(requestedAt, async () => {
          const ready = await this.setUp(page, requestedAt, setup, prompt, files, undefined, progress);
          const { estimatedCredits: price } = ready;
          if (price !== 0) throw trouble('CREDIT_CAP_EXCEEDED', `nothing was sent, ${price ? `a picture takes ${price} credits here` : 'the page does not say that a picture is free'}`);
          const wish = this.desk(page).wish!;
          return { ...ready, wish: { ...wish, ids: await results.send(wish) } };
        }), progress, hooks.signal);
        progress('Prompt submitted, waiting for the picture...');
        const keys = await this.waitForPictures(results, wish, opts.timeoutMs ?? this.cfg.timeouts.generateMs, projectUrl, progress);
        progress(`Got ${keys.length} picture(s), downloading`);
        const saver = new ImageSaver(opts.outputDir, this.name, prompt, opts.filename);
        for (const key of keys) saver.save(await this.takePicture(results, key, resolution));
        if (!saver.saved.length) throw new ProviderError('DOWNLOAD_FAILED', 'flow: the picture is there, but it could not be saved');
        const small = saver.saved.filter(({ width, height }) => (width ?? 0) * (height ?? 0) < PIXELS[resolution]);
        const notes = [
          `project: ${projectUrl}`,
          ...(keys.length < count ? [`${keys.length} of ${count} pictures`] : []),
          ...(small.length ? [`${small.map(({ width, height }) => `${width}x${height}`).join(', ')}: the page has no free ${resolution.toUpperCase()} for this`] : []),
        ];
        return { provider: this.name, savedFiles: saver.saved.map((file) => file.path), images: saver.saved, durationMs: Date.now() - started, notes: notes.join('; ') };
      } catch (e) {
        // A picture is only sent when it is free.
        throw e instanceof ProviderError ? Object.assign(e, { charged: 'no' as const }) : e;
      }
    });
  }

  private async waitForPictures(results: FlowResults, wish: Wish, timeoutMs: number, projectUrl: string, progress: (message: string) => void): Promise<string[]> {
    const started = Date.now();
    for (let told = started; ; await sleep(jitter(this.cfg.timeouts.pollMs))) {
      const { ready, busy, failed } = await results.look(wish);
      const late = Date.now() - started > timeoutMs;
      if (ready.length === wish.count || (ready.length && (late || !busy))) return ready;
      if (failed && !busy) throw failed;
      if (late) throw Object.assign(new ProviderError('TIMEOUT', `flow: no picture within ${timeoutMs} ms`), { projectUrl });
      if (Date.now() - told < 10_000) continue;
      told = Date.now();
      progress(`Waiting... ${Math.round((told - started) / 1000)}s elapsed`);
    }
  }

  private async takePicture(results: FlowResults, key: string, wanted: string): Promise<Buffer> {
    const problems: string[] = [];
    const address = async () => {
      const shown = await results.address(key);
      if (matches(this.cfg.imageSrcExclude, shown)) throw new Error('the page shows only a small copy');
      return this.rewriteFullSize(shown) ?? shown;
    };
    for (const way of [
      () => results.fromMenu(key, (sizes) => bestFreeSize(sizes, wanted)),
      async () => results.fromAddress(await address()),
      async () => results.fromPage(await address()),
    ]) {
      try {
        const file = await way();
        const check = validateImage(file);
        if (check.ok) return file;
        throw new Error(check.reason);
      } catch (e) {
        if (results.closed) throw e;
        this.log.warn(`way ${problems.length + 1} to download the picture failed`, e);
        problems.push(e instanceof Error ? e.message.split('\n')[0] : String(e));
      }
    }
    throw new ProviderError('DOWNLOAD_FAILED', `flow: the picture is there, but it could not be saved: ${problems.join('; ')}`, results.debugDir);
  }

  // ----- videos, see VideoDriver -------------------------------------------------------

  prepare(page: Page, request: Readonly<GenerateVideoOptions>, { onProgress, requestedAt = Date.now() }: RunHooks): Promise<Prepared> {
    return this.explained(page, 'video', () => flowPause.guard(requestedAt, async () => {
      checkFlowVideo(request);
      const { files, ...plan } = planFlowVideo(request);
      if (request.resolution === '4k') await this.needUltra(page);
      const { aspectRatio: ratio = '16:9', count = 1, prompt, projectUrl } = request;
      return this.setUp(page, requestedAt, { kind: 'video', ...plan, ratio, count }, prompt, files, projectUrl, onProgress);
    }));
  }

  /** Who cannot have 4K has to hear it before the video is paid for. */
  private async needUltra(page: Page): Promise<void> {
    let { credits } = this.memory.read();
    if (!credits) {
      const { ui } = this.desk(page);
      await ui.open(this.cfg.url);
      await ui.dismissOverlays();
      credits = await this.readFlowCredits(page);
    }
    if (credits?.plan && !/ultra/i.test(credits.plan)) throw trouble('FEATURE_UNAVAILABLE', `4K is only for Google AI Ultra, and this account has ${credits.plan}`);
  }

  send(page: Page): Promise<string[]> {
    return this.explained(page, 'video', async () => {
      const { results, wish } = this.desk(page);
      const ids = await flowPause.guard(wish!.requestedAt, () => results.send(wish!));
      await this.memory.save({ credits: undefined }); // They are fewer now.
      return ids;
    });
  }

  async open(page: Page, { projectUrl }: Readonly<VideoJob>): Promise<void> {
    await this.explained(page, 'video', async () => {
      if (await this.desk(page).ui.open(this.projectAddress(projectUrl!)) !== 'project') {
        throw new ProviderError('FEATURE_UNAVAILABLE', 'flow: the project of this video does not open: it is deleted, or belongs to another Google account');
      }
    });
  }

  look(page: Page, job: Readonly<VideoJob>): Promise<Look> {
    const { ui, results } = this.desk(page);
    return this.explained(page, 'video', async () => {
      if (Date.now() - ui.openedAt > REOPEN_MS) await this.open(page, job);
      return results.look({
        kind: 'video', prompt: job.prompt, count: job.options.count ?? 1, before: job.baselineMediaKeys ?? [], ids: job.mediaIds ?? [],
      });
    });
  }

  copy(page: Page, e: ProviderError): Promise<string | undefined> {
    return this.saveDebugArtifacts(page, e);
  }

  readonly downloads: VideoDriver['downloads'] = [
    (page, key, { options: { resolution = '720p' } }, spend) =>
      this.desk(page).results.fromMenu(key, (sizes) => exactSize(sizes, resolution, resolution === '4k' && !flowPause.pausedAt ? spend : undefined)),
    (page, key, { options: { resolution = '720p' } }) => this.desk(page).results.fromMenu(key, (sizes) => bestFreeSize(sizes, resolution)),
    async (page, key) => {
      const { results } = this.desk(page);
      return results.fromAddress(await results.address(key));
    },
    async (page, key) => {
      const { results } = this.desk(page);
      return results.fromPage(await results.address(key));
    },
  ];
}
