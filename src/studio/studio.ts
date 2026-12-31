/**
 * Everything the studio can do, as named operations with checked JSON parameters. The HTTP
 * service (server.ts) runs them for the pages; the MCP server passes them on.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { afterCancel, describeError } from '../errors.js';
import { resolveBrowser } from '../browser/session.js';
import { heldLocks, serialMode } from '../browser/queue.js';
import { flowPause } from '../providers/flow-pause.js';
import { checkFlowImage, checkFlowVideo } from '../providers/flow-rules.js';
import { FileQuotaStore, quotaKey, QUOTA_STATE_FILE } from '../providers/quota-state.js';
import { DEFAULT_ORDER, MAKES, PROVIDER_CHOICES, takesCredits, videoChoices } from '../providers/router.js';
import {
  ASPECT_RATIO, FLOW_IMAGE_MODELS, FLOW_VIDEO_MODELS, flowImageModel, flowVideoModel, hasModelPicker,
  MODEL_PROVIDERS, MAX_REFERENCES, PROVIDER_LABEL, ProviderError, PROVIDERS, VIDEO_LIMITS, VIDEO_SECONDS, type ProviderName, type RunHooks,
} from '../providers/types.js';
import { checkSwitchedOn, checkVideo, fetchVideo, finishedVideo, firstChannel, flowInfo, flowJobs, generate, listModels, makePreviews, profiles } from '../runner.js';
import { InvalidInputError, outputPath } from '../utils/input.js';
import { defaultOutputDir, defaultVideoDir, polishSetting, promptRule, readSettings, saveSettings, SETTINGS_FILE, TIMEOUT_MS, type Settings } from '../utils/settings.js';
import { VERSION } from '../utils/version.js';
import { Channels } from './channels.js';
import { JobQueue } from './jobs.js';
import { Library, newId, STUDIO_DIR } from './library.js';
import { Previews } from './previews.js';
import { openFile, openFolder, openUrl, revealFile } from './shell.js';
import { fileStamp, JsonStore } from './store.js';
import { Updates } from './updates.js';
import { MAX_SELECTION, REASONING, type Channel, type FlowVideos, type ImageSize, type ImageView, type LibraryItem, type OpName, type Ops, type SavedPrompt, type StudioSettings, type StudioState } from './types.js';

// ----- parameters ------------------------------------------------------------------------

const id = z.string().regex(/^[a-z0-9]{8,40}$/, '编号格式不对');
const ids = z.array(id).min(1).max(MAX_SELECTION);
const channel = z.enum(DEFAULT_ORDER);
const videoChannel = z.enum(DEFAULT_ORDER.filter((p) => MAKES[p].includes('video')));
const choice = z.enum(PROVIDER_CHOICES);
const ratio = z.string().regex(ASPECT_RATIO, '画面比例应为 16:9 这样的格式');
const tag = z.string().trim().min(1).max(30);
const nothing = z.object({});

const PARAMS: { [K in OpName]: z.ZodType<Ops[K][0]> } = {
  state: z.object({ since: z.string().max(100).optional(), waitMs: z.number().int().min(0).max(30_000).optional(), muse: z.boolean().optional(), flow: z.boolean().optional() }),
  list_images: z.object({
    ids: ids.optional(),
    query: z.string().max(200).optional(),
    filter: z.enum(['all', 'generated', 'imported', 'favorite', 'picture', 'video']).optional(),
    provider: channel.optional(),
    tag: z.string().max(30).optional(),
    sort: z.enum(['newest', 'oldest']).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  check_login: z.object({ provider: channel.optional() }),
  list_models: z.object({ provider: channel }),
  check_update: nothing,
  generate: z.object({
    kind: z.enum(['image', 'video']).optional(),
    durationSec: z.number().int().min(VIDEO_SECONDS.min).max(VIDEO_SECONDS.max).optional(),
    prompt: z.string().trim().min(1, '提示词不能为空').max(8000, '提示词最多 8000 个字符'),
    provider: choice.optional(),
    allowFallback: z.boolean().optional(),
    aspectRatio: ratio.optional(),
    mode: z.string().trim().max(40).optional(),
    model: z.enum([...FLOW_IMAGE_MODELS, ...FLOW_VIDEO_MODELS]).optional(),
    reasoning: z.enum(REASONING).optional(),
    polish: z.boolean().optional(),
    paid: z.boolean().optional(),
    references: z.array(id).max(MAX_REFERENCES, `最多 ${MAX_REFERENCES} 个参考文件`).optional(),
    count: z.number().int().min(1).max(4).optional(),
  }),
  cancel_job: z.object({ id }),
  resume_job: z.object({ id }),
  delete_jobs: z.object({ ids }),
  import_images: z.object({ files: z.array(z.object({ name: z.string().min(1).max(200), data: z.base64() })).min(1).max(20) }),
  update_images: z.object({
    ids,
    favorite: z.boolean().optional(),
    tags: z.array(tag).max(20).optional(),
    addTags: z.array(tag).max(20).optional(),
    name: z.string().trim().min(1).max(100).optional(),
  }),
  delete_images: z.object({ ids, keepFiles: z.boolean().optional() }),
  scan_folder: nothing,
  save_prompt: z.object({
    id: id.optional(),
    kind: z.enum(['image', 'video']).optional(),
    title: z.string().trim().max(60).optional(),
    text: z.string().trim().min(1, '提示词不能为空').max(8000),
    aspectRatio: ratio.optional(),
  }),
  delete_prompts: z.object({ ids }),
  save_settings: z.object({
    imageModels: z.partialRecord(z.enum(MODEL_PROVIDERS), z.string().trim().min(1).max(40).nullable())
      .refine((models) => !models.flow || !!flowImageModel(models.flow), '请选择支持的 Flow 图片模型').optional(),
    preferredProvider: choice.optional(),
    preferredVideoProvider: z.enum(videoChoices()).optional(),
    allowFallback: z.boolean().optional(),
    promptPolish: z.boolean().optional(),
    timeoutMs: z.number().int().min(TIMEOUT_MS.min).max(TIMEOUT_MS.max).nullable().optional(),
    outputDir: z.string().trim().min(1).max(400).nullable().optional(),
    enabled: z.partialRecord(channel, z.boolean()).optional(),
    enabledForVideo: z.partialRecord(videoChannel, z.boolean()).optional(),
  }),
  clear_cooldown: z.object({ provider: channel }),
  resume_flow: z.object({ pausedAt: z.union([z.iso.datetime(), z.literal('unknown')]) }),
  login: z.object({ provider: channel }),
  logout: z.object({ provider: channel }),
  open: z.object({ target: z.enum(['image', 'player', 'folder', 'studio']), id: id.optional(), videosOf: videoChannel.optional() }),
  update: z.object({ reopen: z.boolean().optional() }),
};

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
  // Browsers play the MP4 family, but refuse the name "quicktime".
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm',
};

export class Studio {
  private readonly library: Library;
  private readonly prompts: JsonStore<SavedPrompt[]>;
  private readonly previews: Previews;
  private readonly channels: Channels;
  private readonly jobs: JobQueue;
  private readonly updates: Updates;
  private readonly modelReads = new Map<Channel, Promise<string[]>>();
  private readonly secret = randomBytes(32);
  private changes = 0;
  /** The images that a page has been given last. */
  private listed: LibraryItem[] = [];
  private readonly waiting = new Set<() => void>();
  private updateTimer?: NodeJS.Timeout;
  /** Looked up once: it starts a program that reads the registry. */
  private readonly browser = browserInfo();

  /** `studioUrl` makes the one-time address of the page in the browser. */
  constructor(private readonly studioUrl: () => string, dir = STUDIO_DIR) {
    this.library = new Library(dir);
    this.prompts = new JsonStore<SavedPrompt[]>(path.join(dir, 'prompts.json'), []);
    this.updates = new Updates(path.join(dir, 'update.json'), VERSION, () => this.changed());
    this.channels = new Channels(path.join(dir, 'channels.json'), () => {
      this.changed();
      this.jobs.start();
    }, this.browser.program);
    this.previews = new Previews(path.join(dir, 'previews'), async (files, side, each) => {
      if (this.updates.running) throw new Error('the browser is unavailable during updates');
      return makePreviews(files, side, { shared: true, avoid: this.channels.signingIn }, each);
    });
    const onAttempt: RunHooks['onAttempt'] = (channel, error) => this.attempted(channel, error);
    this.jobs = new JobQueue({
      file: path.join(dir, 'jobs.json'),
      generate: (route, { id: idempotencyKey, batchId, request, createdAt }, hooks) => {
        const references = this.references(request).map((i) => i.path);
        const { kind, prompt, aspectRatio, durationSec, mode, reasoning } = request;
        const input = {
          kind, prompt, referenceImages: references, aspectRatio, durationSec, mode, reasoning,
          // Whoever asks for the same video again joins the one that is being paid for. In a batch each is one of its own.
          ...(kind === 'video' ? { flowVideo: { model: flowVideoModel(request.model), ...(batchId ? { idempotencyKey } : {}) } }
            : { model: flowImageModel(request.model) }),
        };
        return generate(route, input, { ...hooks, requestedAt: createdAt, requireSelection: true, onAttempt }, { shared: true, parallel: batchId });
      },
      fetch: (videoJob, hooks) => fetchVideo(videoJob, { ...hooks, onAttempt }, { shared: true }),
      cancelVideo: async (videoJob) => {
        const job = await flowJobs().cancel(videoJob);
        if (job.status !== 'done') return afterCancel(job);
        await finishedVideo(job);
        return '它在取消之前就已经做完了，视频已放进素材库。';
      },
      idsOf: (files) => this.library.byPath(files).map((i) => i.id),
      describe: describeError,
      firstChannel: (route) => firstChannel(route, this.browser.profileOf),
      onHold: (channel) => this.channels.changingSession(channel),
      onChange: this.changed,
      onDone: (job) => {
        // The browser is still running: have the small copies ready before a page asks for them.
        this.previews.prepare(this.library.get(job.images), 'thumb');
      },
    });
  }

  /** Goes on with the videos that are paid for. Images made before the library existed appear in it once. */
  async start(): Promise<void> {
    this.jobs.start();
    this.updates.checkIfDue();
    this.updateTimer ??= setInterval(() => this.updates.checkIfDue(), 3600_000).unref();
    await this.library.firstScan(defaultOutputDir());
    this.changed();
  }

  /** While it is busy, this service is not replaced by a newer one. */
  get busy(): boolean {
    return this.updates.running || this.working;
  }

  private get working(): boolean {
    return this.jobs.active > 0 || this.modelReads.size > 0 || this.channels.working;
  }

  stop(): void {
    clearInterval(this.updateTimer);
    this.jobs.abortAll();
    this.changed();
  }

  async call(op: string, params: unknown = {}): Promise<unknown> {
    if (!Object.hasOwn(PARAMS, op)) throw new InvalidInputError(`没有「${op}」这个操作。`);
    if (['generate', 'check_login', 'login', 'logout', 'list_models'].includes(op) && this.updates.running) {
      throw new InvalidInputError('正在更新程序，请等更新完成后再试。');
    }
    const parsed = PARAMS[op as OpName].safeParse(params);
    if (!parsed.success) {
      throw new InvalidInputError(parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}：` : '') + i.message).join('；'));
    }
    return (this.ops[op as OpName] as (p: unknown) => Promise<unknown>)(parsed.data);
  }

  // ----- images ----------------------------------------------------------------------------

  private keyOf(imageId: string): string {
    return createHmac('sha256', this.secret).update(imageId).digest('base64url').slice(0, 24);
  }

  validKey(imageId: string, key: string): boolean {
    const [a, b] = [Buffer.from(this.keyOf(imageId)), Buffer.from(key)];
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * File to send for an image. A picture that cannot be scaled is sent in full (`instead`), a video never in place of one.
   * 'later': the scaled copy is not ready. Never the original then: a page full of them stops everything.
   */
  async image(imageId: string, size: ImageSize, wait: boolean): Promise<{ file: string; mime: string; name: string; instead: boolean } | 'later' | null> {
    const [item] = this.library.get([imageId]);
    if (!item || !fs.existsSync(item.path)) return null;
    let file = item.path;
    if (size !== 'full') {
      const asked = this.previews.get(item, size, wait);
      // Somebody looks at this list: the others in it are next.
      if (size === 'thumb' && this.listed.some((i) => i.id === imageId)) this.previews.prepare(this.listed.splice(0), size);
      const scaled = await asked;
      if (scaled === undefined) return 'later';
      if (!scaled && item.kind === 'video') return null;
      file = scaled ?? file;
    }
    const mime = MIME[path.extname(file).toLowerCase()];
    return mime ? { file, mime, name: path.basename(item.path), instead: size !== 'full' && file === item.path } : null;
  }

  private view = (item: LibraryItem): ImageView => ({
    ...item,
    key: this.keyOf(item.id),
    ...(fs.existsSync(item.path) ? {} : { missing: true }),
  });

  async import(files: { name: string; bytes: Buffer }[]): Promise<ImageView[]> {
    const dir = outputPath(defaultOutputDir());
    const items: LibraryItem[] = [];
    for (const f of files) items.push(await this.library.import(f.name, f.bytes, dir));
    this.changed();
    return items.map(this.view);
  }

  /** Validate before accepting a request, then resolve again at execution in case a file was removed. */
  private references({ references = [], kind }: Ops['generate'][0]): LibraryItem[] {
    const items = this.library.get(references);
    if (items.length < new Set(references).size || items.some((i) => !fs.existsSync(i.path))) {
      throw new InvalidInputError('有参考图或视频已不在素材库里，或原文件已被移动，请重新选择。');
    }
    if (kind !== 'video' && items.some((i) => i.kind === 'video')) throw new InvalidInputError('图片不能用视频作参考。请移除参考里的视频，或改为生成视频。');
    if (items.some((i) => i.kind === 'video' && /\.webm$/i.test(i.path))) {
      throw new InvalidInputError('WebM 可以在素材库里播放。生成视频时请用图片、MP4 或 MOV 作参考。');
    }
    return items;
  }

  // ----- state -----------------------------------------------------------------------------

  private readonly changed = (): void => {
    this.changes++;
    for (const wake of this.waiting) wake();
  };

  private rev(): { rev: string; libraryRev: string } {
    const hash = (...parts: string[]) => createHash('sha1').update(parts.join('|')).digest('base64url').slice(0, 12);
    const libraryRev = hash(this.library.stamp(), this.prompts.stamp());
    // Files may also change in another process: a chat that draws, the setup menu, the CLI.
    return { libraryRev, rev: hash(libraryRev, String(this.changes), this.channels.stamp(), fileStamp(SETTINGS_FILE), fileStamp(QUOTA_STATE_FILE), fileStamp(flowPause.file), String(flowPause.pausedAt), fileStamp(this.updates.file), this.keyOf('')) };
  }

  private settings(): StudioSettings {
    const saved = readSettings();
    const env = process.env;
    const fixed = (name: string) => (env[name]?.trim() ? name : undefined);
    const outputDir = fixed('WEB_IMAGE_OUTPUT_DIR') ?? fixed('WIB_OUTPUT_DIR');
    const order = fixed('DEFAULT_IMAGE_PROVIDER_ORDER') ?? fixed('DEFAULT_PROVIDER_ORDER');
    const promptPolish = polishSetting(env, saved) ?? false;
    return {
      preferredProvider: saved.preferredProvider ?? 'auto',
      preferredVideoProvider: saved.preferredVideoProvider ?? 'auto',
      imageModels: saved.imageModels ?? {},
      allowFallback: saved.allowFallback ?? true,
      promptPolish,
      promptRule: promptRule(promptPolish),
      timeoutMs: saved.timeoutMs ?? null,
      outputDir: defaultOutputDir(saved),
      customOutputDir: !!saved.outputDir,
      fixedBy: {
        ...(fixed('DISABLED_PROVIDERS') ? { enabled: 'DISABLED_PROVIDERS' } : {}),
        ...(fixed('DISABLED_VIDEO_PROVIDERS') ? { enabledForVideo: 'DISABLED_VIDEO_PROVIDERS' } : {}),
        ...(order ? { preferredProvider: order } : {}),
        ...(fixed('DEFAULT_VIDEO_PROVIDER_ORDER') ? { preferredVideoProvider: 'DEFAULT_VIDEO_PROVIDER_ORDER' } : {}),
        ...(fixed('PROMPT_POLISH') ? { promptPolish: 'PROMPT_POLISH' } : {}),
        ...(outputDir ? { outputDir } : {}),
      },
    };
  }

  /** What a page has to tell about videos that take credits. A limit that makes no sense allows none. */
  private flowVideos(): FlowVideos {
    const info = flowInfo();
    const folder = defaultVideoDir('flow');
    if (typeof info === 'string') return { most: 0, folder };
    return { most: info.allowVideoSpend ? info.maxCreditsPerCall : 0, left: info.credits?.amount, folder };
  }

  /** Pages from before Muse (0.6.0) or Flow (0.11.1) stop working when they are given a channel they have no models for. */
  private snapshot({ muse, flow }: Ops['state'][0]): StudioState {
    const jobs = this.jobs.list();
    const settings = this.settings();
    const unknown: ProviderName[] = [...(muse ? [] : ['muse' as const]), ...(muse && flow ? [] : ['flow' as const])];
    for (const name of ['preferredProvider', 'preferredVideoProvider'] as const) if (unknown.some((p) => p === settings[name])) settings[name] = 'auto';
    const shown = this.library.get(jobs.flatMap((j) => [...j.images, ...(j.request.references ?? [])]));
    return {
      ...this.rev(),
      version: VERSION,
      serial: serialMode(),
      jobs,
      images: Object.fromEntries(shown.map((i) => [i.id, this.view(i)])),
      channels: this.channels.view().filter((c) => !unknown.includes(c.id)),
      ...(unknown.includes('flow') ? { videoChannel: this.videoChannel({}) } : {
        imageChannel: firstChannel({ kind: 'image' }, this.browser.profileOf),
        videoChannel: this.videoChannel({ paid: true }), clipChannel: this.videoChannel({ paid: true, clips: true }), flow: this.flowVideos(),
      }),
      settings,
      prompts: [...this.prompts.read()].reverse(),
      browser: this.browser.label,
      imageCount: this.library.size,
      update: this.updates.view(),
      ...(unknown.length ? { note: `这是给旧版页面的结果，没有列出 ${[...unknown].reverse().map((p) => PROVIDER_LABEL[p]).join(' 和 ')}，默认渠道是它们时也只显示 auto。在对话中查看请传 {"muse": true, "flow": true}。` } : {}),
    };
  }

  /** Who makes a video that names no channel. Not all of them do it without credits, or take a clip. */
  private videoChannel({ paid, clips }: { paid?: boolean; clips?: boolean }): Channel | undefined {
    const cannot = PROVIDERS.filter((p) => (!paid && takesCredits(p)) || (clips && VIDEO_LIMITS[p]?.references?.clips === 0));
    return firstChannel({ kind: 'video', cannot }, this.browser.profileOf);
  }

  /** A generation also shows whether the platform is signed in. */
  private attempted(channel: Channel, error?: unknown): void {
    const code = error instanceof ProviderError ? error.code : undefined;
    if (!error || code === 'QUOTA_EXCEEDED') void this.channels.seen(channel, 'logged_in');
    else if (code === 'AUTH_REQUIRED') void this.channels.seen(channel, 'logged_out');
    else if (code === 'CAPTCHA_REQUIRED') void this.channels.seen(channel, 'captcha_required');
  }

  // ----- operations ------------------------------------------------------------------------

  /** A sign-in or sign-out takes the browser of this channel away from whatever works in it. The others go on. */
  private requireFree(channel: Channel, what: string): void {
    if (this.modelReads.has(channel)) throw new InvalidInputError(`正在刷新模型列表，请稍后再${what}。`);
    if (this.jobs.uses(channel)) throw new InvalidInputError(`${PROVIDER_LABEL[channel]} 还有生成任务在运行。请等任务完成，或取消任务后再${what}。`);
  }

  private readonly ops: { [K in OpName]: (p: Ops[K][0]) => Promise<Ops[K][1]> } = {
    state: async ({ since, waitMs = 0, ...page }) => {
      const until = Date.now() + waitMs;
      while (since === this.rev().rev && Date.now() < until) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            this.waiting.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, Math.min(1000, until - Date.now()));
          this.waiting.add(wake);
        });
      }
      return this.snapshot(page);
    },
    list_images: async (query) => {
      const page = this.library.list(query);
      this.listed = [...page.items];
      return { ...page, items: page.items.map(this.view) };
    },
    check_login: async ({ provider }) => {
      this.channels.check(provider ? [provider] : undefined);
      return this.channels.view();
    },
    list_models: async ({ provider }) => {
      if (provider === 'flow') return [...FLOW_IMAGE_MODELS];
      if (!hasModelPicker(provider)) return [];
      if (this.channels.changingSession(provider)) throw new InvalidInputError('请等登录或退出完成后再刷新模型。');
      const reading = this.modelReads.get(provider);
      if (reading) return reading;
      const models = listModels(provider).finally(() => this.modelReads.delete(provider));
      this.modelReads.set(provider, models);
      return models;
    },
    check_update: async () => {
      await this.updates.look();
      return this.updates.view();
    },
    generate: async ({ paid, ...request }) => {
      const video = request.kind === 'video';
      // A page can still submit a stale draft or retry a channel that has been switched off since.
      checkSwitchedOn(request);
      const { provider = 'auto' } = request;
      if (request.durationSec && !video) throw new InvalidInputError('只有视频可以指定时长。');
      if (request.model && (provider !== 'flow' || !(video ? flowVideoModel(request.model) : flowImageModel(request.model)))) {
        throw new InvalidInputError('model 仅支持与当前任务类型匹配的 Flow 模型，请检查渠道和模型。');
      }
      if (request.mode || request.reasoning) {
        if (provider === 'flow') throw new InvalidInputError('Flow 请用 model 指定模型，不支持 mode 或推理强度。');
        if (video) throw new InvalidInputError('生成视频时由渠道自己选用模型，没有模型和推理强度可选。');
        if (provider !== 'auto' && !hasModelPicker(provider)) throw new InvalidInputError(`${PROVIDER_LABEL[provider]} 会自己选用模型，没有模型和推理强度可选。`);
      }
      if (request.reasoning && (!request.provider || request.provider === 'auto')) throw new InvalidInputError('请先选择推理强度对应的渠道。');
      if (request.provider === 'gemini' && (request.reasoning === 'instant' || request.reasoning === 'max')) {
        throw new InvalidInputError('Gemini 的推理强度可选低、中、高。');
      }
      const references = request.references?.length ? this.references(request) : [];
      if (references.length) request.references = references.map((item) => item.id);
      if (video) {
        const clips = references.filter((item) => item.kind === 'video').length;
        const auto = this.videoChannel({ paid });
        const channel = provider !== 'auto' ? provider : this.videoChannel({ paid, clips: clips > 0 }) ?? auto;
        if (!channel) {
          throw new InvalidInputError('现在启用的视频渠道只有 Flow，它的视频要用积分。', ['在生图工作室的「设置 → 渠道管理」里打开 Muse 或 Gemini 的视频开关并保存。']);
        }
        checkVideo(channel, { aspectRatio: request.aspectRatio, durationSec: request.durationSec, pictures: references.length - clips, clips });
        if (channel === 'flow') checkFlowVideo({
          model: flowVideoModel(request.model), durationSeconds: request.durationSec, mode: references.length > 1 ? 'ingredients' : undefined,
        });
        // A page that does not know of credits has shown this one to its user: no other one may take over later.
        if (!paid || (provider === 'auto' && channel !== auto)) request.provider = channel;
      } else if (provider === 'flow') checkFlowImage({ model: flowImageModel(request.model), aspectRatio: request.aspectRatio });
      return this.jobs.submit(request);
    },
    cancel_job: async ({ id: job }) => {
      await this.jobs.cancel(job);
      return null;
    },
    resume_job: async ({ id: job }) => {
      await this.jobs.resume(job);
      return null;
    },
    delete_jobs: async ({ ids: jobs }) => {
      await this.jobs.remove(jobs);
      return null;
    },
    import_images: async ({ files }) => this.import(files.map((f) => ({ name: f.name, bytes: Buffer.from(f.data, 'base64') }))),
    update_images: async ({ ids: images, favorite, tags, addTags, name }) => {
      const items = await this.library.update(images, (item) => {
        if (favorite !== undefined) item.favorite = favorite || undefined;
        if (tags || addTags) item.tags = [...new Set([...(tags ?? item.tags ?? []), ...(addTags ?? [])])];
        if (name) item.name = name;
      });
      this.changed();
      return items.map(this.view);
    },
    delete_images: async ({ ids: images, keepFiles }) => {
      try {
        return { deleted: await this.library.remove(images, keepFiles) };
      } finally {
        const left = new Set(this.library.get(images).map((i) => i.id));
        const gone = new Set(images.filter((i) => !left.has(i)));
        this.listed = this.listed.filter((i) => !gone.has(i.id));
        this.previews.remove([...gone]);
        this.changed();
      }
    },
    scan_folder: async () => {
      let added = 0;
      // Videos may have a folder of their own.
      for (const dir of new Set([defaultOutputDir(), defaultVideoDir(), defaultVideoDir('flow')])) added += await this.library.scan(dir);
      this.changed();
      return { added };
    },
    save_prompt: async ({ id: known, kind, ...rest }) => {
      const prompt: Omit<SavedPrompt, 'id' | 'createdAt'> = kind === 'video' ? { ...rest, kind } : rest;
      const saved = await this.prompts.update((all) => {
        // Saving the same text again only updates its title.
        const old = all.find((p) => (known ? p.id === known : p.text === prompt.text && p.kind === prompt.kind));
        if (old) return Object.assign(old, prompt);
        const added = { id: newId(), createdAt: Date.now(), ...prompt };
        all.push(added);
        return added;
      });
      this.changed();
      return saved;
    },
    delete_prompts: async ({ ids: prompts }) => {
      await this.prompts.update((all) => {
        all.splice(0, all.length, ...all.filter((p) => !prompts.includes(p.id)));
      });
      this.changed();
      return null;
    },
    save_settings: async ({ enabled, enabledForVideo, imageModels, preferredProvider, preferredVideoProvider, outputDir, timeoutMs, ...rest }) => {
      const patch: Settings = { ...rest };
      if (preferredProvider) patch.preferredProvider = preferredProvider === 'auto' ? undefined : preferredProvider;
      if (preferredVideoProvider) patch.preferredVideoProvider = preferredVideoProvider === 'auto' ? undefined : preferredVideoProvider;
      if (timeoutMs !== undefined) patch.timeoutMs = timeoutMs ?? undefined;
      if (outputDir !== undefined) {
        if (outputDir && !path.isAbsolute(outputDir)) throw new InvalidInputError('输出文件夹请填写完整路径，例如 D:\\图片。');
        patch.outputDir = outputDir ? outputPath(outputDir) : undefined;
      }
      const switched = (off: Channel[] | undefined, change: Partial<Record<Channel, boolean>>) => {
        const disabled = PROVIDERS.filter((c) => !(change[c] ?? !off?.includes(c)));
        return disabled.length ? disabled : undefined;
      };
      await saveSettings((saved) => {
        if (imageModels) {
          const next = { ...saved.imageModels };
          for (const id of MODEL_PROVIDERS) {
            const model = imageModels[id];
            if (model === null) delete next[id];
            else if (model !== undefined) next[id] = model;
          }
          patch.imageModels = Object.keys(next).length ? next : undefined;
        }
        if (enabledForVideo) patch.disabledVideoProviders = switched(saved.disabledVideoProviders, enabledForVideo);
        if (enabled) patch.disabledProviders = switched(saved.disabledProviders, enabled);
        // A default channel goes with its switch.
        const next = { ...saved, ...patch };
        if (next.preferredProvider && next.disabledProviders?.includes(next.preferredProvider)) patch.preferredProvider = undefined;
        if (next.preferredVideoProvider && next.disabledVideoProviders?.includes(next.preferredVideoProvider)) patch.preferredVideoProvider = undefined;
        return patch;
      });
      this.changed();
      return this.settings();
    },
    clear_cooldown: async ({ provider }) => {
      for (const kind of MAKES[provider]) await new FileQuotaStore().clear(quotaKey(provider, kind));
      this.changed();
      return null;
    },
    resume_flow: async ({ pausedAt }) => {
      await flowPause.resume(pausedAt);
      this.changed();
      return null;
    },
    login: async ({ provider }) => {
      this.requireFree(provider, '登录');
      this.channels.login(provider);
      return null;
    },
    logout: async ({ provider }) => {
      this.requireFree(provider, '退出登录');
      this.channels.logout(provider);
      return null;
    },
    open: async ({ target, id: image, videosOf }) => {
      if (target === 'studio') openUrl(this.studioUrl());
      else if (target === 'folder') openFolder(outputPath(videosOf ? defaultVideoDir(videosOf) : defaultOutputDir()));
      else {
        const [item] = this.library.get(image ? [image] : []);
        if (!item || !fs.existsSync(item.path)) throw new InvalidInputError('文件已被移动或删除。');
        (target === 'player' ? openFile : revealFile)(item.path);
      }
      return null;
    },
    update: async ({ reopen }) => {
      if (this.updates.running) return null;
      const requireIdle = () => {
        if (this.working || heldLocks().length) throw new InvalidInputError('还有任务在运行（生成、登录或检查状态）。请等它结束后再更新。');
      };
      requireIdle();
      // Never "update" to an older version, which a ZIP would do.
      const { latest, failed } = this.updates.view();
      if (!latest && !failed) {
        await this.updates.look();
        // Another page, the CLI or a chat can start work during the version check.
        requireIdle();
        const now = this.updates.view();
        if (!now.latest) throw new InvalidInputError(now.problem ? `没有查到新版本：${now.problem}。` : '已经是最新版。');
      }
      await this.updates.start(reopen);
      return null;
    },
  };
}

function browserInfo(): { label: string; program: string | null; profileOf: (channel: Channel) => string | null } {
  try {
    const program = resolveBrowser();
    return { label: program.label, program: program.id, profileOf: profiles(program) };
  } catch {
    return { label: '没有找到 Edge / Chrome / Brave', program: null, profileOf: () => null };
  }
}
