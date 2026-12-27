/** Glue shared by CLI and MCP server: queue + session + router + provider. */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import {
  ASPECT_RATIO, hasModelPicker, PROVIDER_LABEL, ProviderError, VIDEO_LIMITS, VIDEO_SECONDS, type GenerateOptions, type MediaKind, type ProviderName, type RunHooks,
} from './providers/types.js';
import { selectorsFor } from './providers/config.js';
import { createProvider } from './providers/index.js';
import { cooldownLeft, cooldownMs, FileQuotaStore } from './providers/quota-state.js';
import {
  clockZh, DEFAULT_ORDER, makersZh, MAKES, namesZh, providerOrder, routeGenerate, type RoutedResult, type RouteRequest,
} from './providers/router.js';
import { lockKeyFor, previewsOf, runExclusive, runGeneration, videosOf } from './browser/queue.js';
import { acquireSharedSession, browserFor, displayEndpoint, openSession, releaseSharedSession, resolveBrowser, type OpenSessionOptions, type Session } from './browser/session.js';
import { liveRunInfo } from './browser/broker.js';
import { giveFiles } from './browser/cdp.js';
import { browserIdFor, neverSignedIn, profileDirFor, setConnection } from './browser/profiles.js';
import { visibilityForProvider } from './browser/visibility.js';
import { cliCommand, describeError, RESTART_CLIENT } from './errors.js';
import { recordGenerated } from './studio/library.js';
import { cancellable } from './utils/cancel.js';
import { imageMarkdown, videoMarkdown } from './utils/image.js';
import { InvalidInputError, outputPath, referencePaths } from './utils/input.js';
import { createLogger } from './utils/logger.js';
import { defaultOutputDir, readSettings, routeEnv, type Settings } from './utils/settings.js';
import { VERSION } from './utils/version.js';
import { VIDEO_FILE } from './utils/video.js';

const log = createLogger('runner');

export interface RunOptions {
  /** Reuse the CDP connection across MCP calls. CLI disconnects after one task. */
  shared?: boolean;
  /** Jobs of the same studio batch can share a provider lock. */
  parallel?: string;
  /** Previews: leave the browsers of these platforms alone, the user is signing in there. */
  avoid?: readonly ProviderName[];
  /** For a process that only its client can restart (MCP): the version that has replaced the running one. */
  replacedBy?: () => string | undefined;
}

type GenerationInput = Partial<GenerateOptions> & { prompt: string };

export function normalizeOptions(o: GenerationInput, saved: Settings = {}): GenerateOptions {
  if (!o.prompt.trim()) throw new InvalidInputError('提示词不能为空。');
  if (o.aspectRatio !== undefined && !ASPECT_RATIO.test(o.aspectRatio)) {
    throw new InvalidInputError('画面比例的宽高应为 1 到 99 的整数，例如 16:9。');
  }
  if (o.timeoutMs !== undefined && (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs <= 0)) {
    throw new InvalidInputError('等待出图的超时时间必须是正整数，单位为毫秒。');
  }
  const video = o.kind === 'video';
  if (o.durationSec !== undefined) {
    const { min, max } = VIDEO_SECONDS;
    if (!video) throw new InvalidInputError('只有视频可以指定时长。');
    if (!Number.isInteger(o.durationSec) || o.durationSec < min || o.durationSec > max) throw new InvalidInputError(`视频时长应为 ${min} 到 ${max} 之间的整数，单位为秒。`);
  }
  return {
    ...(video ? { kind: 'video', durationSec: o.durationSec } : {}),
    prompt: o.prompt.trim(),
    outputDir: outputPath(o.outputDir || defaultOutputDir(saved)),
    filename: o.filename || undefined,
    referenceImages: referencePaths(o.referenceImages ?? [], video),
    aspectRatio: o.aspectRatio,
    mode: o.mode || undefined,
    reasoning: o.reasoning || undefined,
    // Otherwise the selected provider's generateMs or videoMs. The saved time is meant for pictures.
    timeoutMs: o.timeoutMs ?? (video ? undefined : saved.timeoutMs),
  };
}

/** What a platform cannot make is said before its page is opened. */
export function checkVideo(provider: ProviderName, { aspectRatio, pictures, clips }: { aspectRatio?: string; pictures: number; clips: number }): void {
  const limits = VIDEO_LIMITS[provider];
  if (!limits) return;
  const { ratios, references } = limits;
  const who = PROVIDER_LABEL[provider];
  const others = makersZh('video', provider);
  const elsewhere = others ? [`也可以改用 ${others} 生成这个视频。`] : [];
  if (aspectRatio && !limits.otherRatios && !ratios.includes(aspectRatio) && !(clips && limits.clipKeepsRatio)) {
    throw new InvalidInputError(`${who} 只能生成 ${namesZh(ratios, '或')} 的视频。`, ['改用其中一种比例，或不指定比例。', ...elsewhere]);
  }
  if (references && (pictures > references.pictures || clips > references.clips)) {
    throw new InvalidInputError(`${who} 生成视频时，最多用 ${references.pictures} 张参考图和 ${references.clips} 段参考视频。`, ['减少参考文件后再试。', ...elsewhere]);
  }
}

/** The options as this platform can follow them. Whatever it decides by itself is left to it, and said in the notes. */
function fitVideo(provider: ProviderName, opts: GenerateOptions): { options: GenerateOptions; notes: string[] } {
  const files = opts.referenceImages ?? [];
  const clips = files.filter((f) => VIDEO_FILE.test(f)).length;
  checkVideo(provider, { aspectRatio: opts.aspectRatio, pictures: files.length - clips, clips });
  const { seconds, clipKeepsRatio } = VIDEO_LIMITS[provider] ?? {};
  const who = PROVIDER_LABEL[provider];
  const options = { ...opts };
  const notes: string[] = [];
  if (opts.durationSec && !seconds) {
    notes.push(`${who} decides the length of a video by itself, ${opts.durationSec} s could not be asked for`);
    delete options.durationSec;
  }
  if (opts.aspectRatio && clips && clipKeepsRatio) {
    notes.push(`the video keeps the shape of the reference clip, ${opts.aspectRatio} was not used`);
    delete options.aspectRatio;
  }
  return { options, notes };
}

// All processes share the browser of a platform (broker/keeper); each task works in its own
// tab. Batches and single requests are serialized per provider across processes.
async function withSession<T>(shared: boolean, opts: OpenSessionOptions, fn: (s: Session) => Promise<T>): Promise<T> {
  const s = await (shared ? acquireSharedSession(opts) : openSession(opts));
  try {
    return await fn(s);
  } finally {
    if (shared) releaseSharedSession(s);
    else await s.close();
  }
}

async function withPage<T>(session: Session, fn: (page: Page) => Promise<T>): Promise<T> {
  const page = await session.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close().catch(() => undefined);
  }
}

/** The profile of a platform. null: a browser of the user's own (BROWSER_CDP_URL). */
function profileOf(provider: ProviderName): string | null {
  const target = browserFor(provider);
  return target.cdpUrl ? null : profileDirFor(target.id);
}

/**
 * A page in the browser of a platform. Call it under the lock `key`: every use of that browser runs under one, or
 * the keeper takes it for idle.
 */
async function withProviderPage<T>(name: ProviderName, key: string, run: RunOptions, fn: (page: Page, session: Session) => Promise<T>): Promise<T> {
  if (neverSignedIn(name, profileOf(name), selectorsFor(name).url)) {
    throw new ProviderError('AUTH_REQUIRED', `${name}: sign in to ${PROVIDER_LABEL[name]} with login -P ${name} first.`);
  }
  const options = { provider: name, visibility: visibilityForProvider(name), heldKeys: [key] };
  return withSession(!!run.shared, options, (session) => withPage(session, (page) => fn(page, session)));
}

/**
 * After an update a client goes on with the old code until it is restarted, and the new one may keep its logins
 * elsewhere (0.10 did). Signing in again would not help there, so it must not be asked for.
 */
function outdatedLogin(e: unknown, name: ProviderName, { replacedBy }: RunOptions): unknown {
  const version = e instanceof ProviderError && e.code === 'AUTH_REQUIRED' && replacedBy?.();
  return version ? new ProviderError('RESTART_REQUIRED', `${name}: no login found by the old program, which still runs after the update to ${version}`, e.debugDir) : e;
}

/** Muse has signed the user out: from now on it is left out again until the next login. */
function forgetMuse(name: ProviderName): void {
  const profileDir = name === 'muse' && profileOf(name);
  if (profileDir) setConnection(name, profileDir, selectorsFor(name).url, false);
}

function museConnected(profileDir: string): boolean {
  try {
    return !neverSignedIn('muse', profileDir, selectorsFor('muse').url);
  } catch {
    return false; // a broken entry in a selector file of the user's own
  }
}

/**
 * Settings for the router. Muse takes part in the automatic choice only once the user has signed in to it:
 * for everybody else nothing changes. A browser of the user's own does not tell: there the user names Muse
 * (order or preferred platform) for pictures, and videos come from it as they always did, unless another one is
 * preferred for them. If it is the only platform that is enabled, it stays, and the user hears that it is signed out.
 */
export function routingEnv(saved = readSettings(), museProfile = profileOf('muse')): Record<string, string | undefined> {
  const env = routeEnv(process.env, saved);
  const connected = museProfile ? museConnected(museProfile) : undefined;
  const leaveOut = (kind: MediaKind, name: 'DISABLED_PROVIDERS' | 'DISABLED_VIDEO_PROVIDERS') => {
    const off = [env[name], 'muse'].filter(Boolean).join(',');
    if (providerOrder({ ...env, [name]: off }, kind).length) env[name] = off;
  };
  if (!(connected ?? /\bmuse\b/i.test(env.DEFAULT_PROVIDER_ORDER ?? ''))) leaveOut('image', 'DISABLED_PROVIDERS');
  if (connected === false) leaveOut('video', 'DISABLED_VIDEO_PROVIDERS');
  return env;
}

/**
 * A channel that the user has switched off is not used, however the request came in and even if it names the channel.
 * Muse without a login is another matter: that one is on, and the user hears that it has to be signed in to.
 */
export function checkSwitchedOn({ kind = 'image', provider = 'auto' }: RouteRequest, env = routeEnv()): void {
  const on = providerOrder(env, kind);
  const group = kind === 'video' ? '视频渠道' : '生图渠道';
  if (provider !== 'auto' && !MAKES[provider].includes(kind)) {
    throw new InvalidInputError(`${PROVIDER_LABEL[provider]} 不能生成视频。`, [`不指定渠道，或改用能生成视频的渠道（${makersZh('video')}）。`]);
  }
  if (provider === 'auto' ? on.length : on.includes(provider)) return;
  throw new InvalidInputError(`${provider === 'auto' ? `${group}都已停用` : `${PROVIDER_LABEL[provider]} 已在${group}里停用`}，启用后才能使用。`, [
    `在生图工作室的「设置 → 渠道管理」里打开${kind === 'video' ? '视频' : '图片'}开关并保存${on.length ? '，或者换一个已启用的渠道' : '，再重新生成'}。`,
  ]);
}

export interface GeneratedResult extends RoutedResult {
  /** Shows the images in a chat when pasted as it is. A video becomes a link. */
  markdown: string;
}

/** A request overrides only its first site. Each fallback has its own default and reasoning controls. */
export function modelForAttempt(provider: ProviderName, first: ProviderName, input: GenerationInput, saved: Settings) {
  if (input.kind === 'video' || !hasModelPicker(provider)) return { mode: undefined, reasoning: undefined };
  const override = first === provider ? input.mode : undefined;
  return {
    mode: (override ?? saved.imageModels?.[provider]) || undefined,
    reasoning: first === provider ? input.reasoning || undefined : undefined,
  };
}

/** Route the request over the platforms (router.ts), each in its own browser, and add the results to the library. */
export async function generate(
  request: RouteRequest,
  input: GenerationInput,
  hooks: RunHooks = {},
  run: RunOptions = {},
): Promise<GeneratedResult> {
  const saved = readSettings();
  const opts = normalizeOptions(input, saved);
  const video = opts.kind === 'video';
  checkSwitchedOn({ ...request, kind: opts.kind }, routeEnv(process.env, saved));
  const route: RouteRequest = { ...request, kind: opts.kind, allowFallback: request.allowFallback ?? saved.allowFallback };
  let first = route.provider && route.provider !== 'auto' ? route.provider : undefined;
  const { signal } = hooks;
  const result = await routeGenerate(route, {
    quota: new FileQuotaStore(),
    env: routingEnv(saved),
    onProgress: hooks.onProgress,
    run: async (provider) => {
      first ??= provider;
      const model = modelForAttempt(provider, first, input, saved);
      const place = video ? videosOf(provider) : provider;
      const { options: fitting, notes } = video ? fitVideo(provider, opts) : { options: opts, notes: [] };
      const made = await runGeneration(
        place,
        run.parallel,
        () => {
          // A login, another job or an entire batch may have held this lock while settings changed.
          checkSwitchedOn({ provider, kind: opts.kind });
          hooks.onProvider?.(provider);
          const options = { ...fitting, ...model };
          // Leaving withProviderPage closes the page, which ends whatever a cancelled provider still waits for.
          const task = withProviderPage(provider, lockKeyFor(place), run, (page, session) =>
            cancellable(() => createProvider(provider).generate(session.context, page, options, hooks), signal))
            .catch((e) => { throw outdatedLogin(e, provider, run); });
          task.then(() => hooks.onAttempt?.(provider), (e) => {
            if (e instanceof ProviderError) {
              e.kind = opts.kind;
              if (e.code === 'AUTH_REQUIRED') forgetMuse(provider);
            }
            hooks.onAttempt?.(provider, e);
          });
          return task;
        },
        hooks.onProgress,
        signal,
      );
      return notes.length ? { ...made, notes: [...notes, made.notes].filter(Boolean).join('; ') } : made;
    },
  });
  // The files are safe on disk: a problem with the index must not turn success into an error.
  await recordGenerated(result, opts).catch((e) => log.warn('could not add the results to the library', e));
  return { ...result, markdown: result.savedFiles.map((f) => (video ? videoMarkdown : imageMarkdown)(f, opts.prompt)).join('\n') };
}

/** Read the site's model picker in a fresh page, without interrupting a generation. */
export function listModels(provider: ProviderName): Promise<string[]> {
  const key = lockKeyFor(provider);
  return runExclusive(key, () => withProviderPage(provider, key, { shared: true }, (page) => createProvider(provider).listModels(page)));
}

/** At the same time: each platform has its own browser. */
export async function checkLogin(providers: ProviderName[], run: RunOptions = {}): Promise<Record<string, string>> {
  resolveBrowser(); // Without any browser there is nothing to report for each platform.
  const states = await Promise.all(providers.map(async (name) => {
    const key = lockKeyFor(name);
    try {
      const state = await runExclusive(key, () => withProviderPage(name, key, run, (page) => createProvider(name).checkLogin(page)));
      if (state === 'logged_out' && !run.replacedBy?.()) forgetMuse(name);
      return state;
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'AUTH_REQUIRED') return 'logged_out';
      const { code, reason } = describeError(e, name);
      return `error: ${code !== 'INTERNAL_ERROR' ? reason : e instanceof Error ? e.message : String(e)}`;
    }
  }));
  return Object.fromEntries(providers.map((name, i) => [name, states[i]]));
}

/** Platforms still in quota cooldown, as readable text (empty when none). */
export function quotaCooldowns(providers: readonly ProviderName[]): Partial<Record<ProviderName, string>> {
  const state = new FileQuotaStore().read();
  const cooldown = cooldownMs();
  const now = Date.now();
  const out: Partial<Record<ProviderName, string>> = {};
  for (const p of providers) {
    const entry = state[p];
    const left = cooldownLeft(entry, now, cooldown);
    if (!entry || !left) continue;
    out[p] =
      `${PROVIDER_LABEL[p]} 在 ${clockZh(Date.parse(entry.exceededAt), now)} 达到额度上限` +
      `${entry.retryHint ? `（页面提示${entry.retryHint}恢复）` : ''}，冷却剩余约 ${Math.ceil(left / 60_000)} 分钟`;
  }
  return out;
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

export interface Preview {
  /** base64 */
  data: string;
  mimeType: string;
}

/** Pictures are decoded next to each other, but not all at once: a large one takes 100 MB and more. */
const PREVIEWS_AT_ONCE = 3;

/**
 * Any browser can scale pictures: one that runs already, else one that has been used before, else ChatGPT's. No
 * profile is made just for this for a platform that the user does not use.
 */
async function browserForPreviews(avoid: readonly ProviderName[] = []): Promise<ProviderName> {
  const program = resolveBrowser();
  if (program.cdpUrl) return 'chatgpt';
  const free = DEFAULT_ORDER.filter((p) => !avoid.includes(p));
  const known = free.filter((p) => fs.existsSync(profileDirFor(browserIdFor(program.id, p))));
  for (const p of known) if (await liveRunInfo(browserIdFor(program.id, p))) return p;
  const next = known[0] ?? free.find((p) => p === 'chatgpt');
  if (!next) throw new Error('the browser is unavailable during sign-in');
  return next;
}

/**
 * Small JPEG previews (longest side <= maxSide) of saved images and videos (a frame near the start). Scaled
 * on a canvas inside a page of a shared browser (no image library, and no screenshot: background tabs may not
 * paint). null for a file that cannot be read or decoded. `each` gets every one as soon as it is ready.
 */
export async function makePreviews(
  files: readonly string[], maxSide: number, run: RunOptions = {}, each: (index: number, preview: Preview | null) => void = () => undefined,
): Promise<(Preview | null)[]> {
  const out: (Preview | null)[] = files.map(() => null);
  const isPicture = (file: string) => Object.hasOwn(MIME, path.extname(file).slice(1).toLowerCase().replace('jpeg', 'jpg'));
  const usable = [...files.keys()].filter((i) => (isPicture(files[i]) || VIDEO_FILE.test(files[i])) && fs.existsSync(files[i]));
  if (!usable.length) return out;
  const provider = await browserForPreviews(run.avoid);
  // Every use of a shared browser runs under a lock: the keeper treats "no lock held" as idle.
  const key = previewsOf(provider);
  return runExclusive(key, () =>
    // Any mode the browser happens to run in will do.
    withSession(!!run.shared, { provider, heldKeys: [key] }, (session) =>
      withPage(session, async (page) => {
        await offerFiles(page, usable.map((i) => files[i]));
        const left = [...usable.entries()];
        await Promise.all(Array.from({ length: PREVIEWS_AT_ONCE }, async () => {
          for (let next = left.shift(); next; next = left.shift()) {
            const [n, i] = next;
            const clip = !isPicture(files[i]);
            out[i] = await scaleImage(page, { index: n, max: maxSide, clip }).catch(async () =>
              // A browser on another computer (BROWSER_CDP_URL) has to be sent the picture.
              scaleImage(page, { data: await fs.promises.readFile(files[i], 'base64'), max: maxSide, clip }),
            ).catch((e) => {
              if (page.isClosed()) throw e;
              log.warn(`no preview of ${files[i]}`, e);
              return null;
            });
            each(i, out[i]);
          }
        }));
        return out;
      }),
    ),
  );
}

export async function makePreview(file: string, maxSide = 512, run: RunOptions = {}): Promise<Preview | null> {
  return (await makePreviews([file], maxSide, run))[0];
}

type Offered = { wibFiles?: HTMLInputElement };

/** The browser reads the files itself: sending them through the DevTools connection took most of the time. */
async function offerFiles(page: Page, files: string[]): Promise<void> {
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    (window as Offered).wibFiles = input;
  });
  await giveFiles(page, 'wibFiles', files);
}

async function scaleImage(page: Page, source: { index?: number; data?: string; max: number; clip: boolean }): Promise<Preview | null> {
  const jpeg = await page.evaluate(async ({ index = 0, data, max, clip }) => {
    const file = data ? new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]) : (window as Offered).wibFiles!.files![index];
    const video = clip ? document.createElement('video') : null;
    const event = (name: string, start: () => void) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${name} within 20 s`)), 20_000);
      video!.addEventListener(name, () => (clearTimeout(timer), resolve()), { once: true });
      video!.addEventListener('error', () => (clearTimeout(timer), reject(new Error(video!.error?.message || 'this video cannot be decoded'))), { once: true });
      start();
    });
    if (video) {
      video.muted = true;
      video.preload = 'auto';
      await event('loadeddata', () => (video.src = URL.createObjectURL(file)));
      // The first frame may still be black.
      const at = Math.min(0.5, video.duration / 4);
      if (at > 0) await event('seeked', () => (video.currentTime = at));
    }
    const picture = await createImageBitmap(video ?? file);
    if (video) URL.revokeObjectURL(video.src);
    const scale = Math.min(1, max / Math.max(picture.width, picture.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(picture.width * scale));
    canvas.height = Math.max(1, Math.round(picture.height * scale));
    const g = canvas.getContext('2d')!;
    g.imageSmoothingQuality = 'high';
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(picture, 0, 0, canvas.width, canvas.height);
    picture.close();
    return canvas.toDataURL('image/jpeg', 0.8);
  }, source);
  const data = jpeg.replace(/^data:image\/jpeg;base64,/, '');
  return data ? { data, mimeType: 'image/jpeg' } : null;
}

export interface AuthReport {
  browser: { name: string; id: string; executablePath: string | null; detectedBy: string; cdpUrl?: string };
  /** Each platform has a browser profile of its own. null: a browser of the user's own serves all of them. */
  profiles: Partial<Record<ProviderName, string>> | null;
  status: Record<string, string>;
  allLoggedIn: boolean;
  /** Platforms that ran out of quota recently (generation skips them for a while). */
  quotaCooldown?: Partial<Record<ProviderName, string>>;
  /** Set when an update has replaced the program that this client still runs: what to tell the user. */
  restart?: string;
  /** Set when all platforms were checked and none that makes videos is signed in: only who wants a video needs one. */
  videoLogin?: string;
  /** provider -> command to run in a terminal (only for providers that need it). */
  fix: Record<string, string>;
  summary: string;
}

const STATUS_ZH: Record<string, string> = {
  logged_in: '已登录',
  logged_out: '未登录',
  restart_required: '读不到登录，需要重启客户端',
  captcha_required: '需要人机验证',
  unknown: '状态未知（页面未正常加载）',
};

/** Channels to sign in to for a video: one is enough. Empty when one is signed in, or videos are switched off. */
export function videoLogins(login: Record<string, string>, env = routeEnv()): ProviderName[] {
  const channels = providerOrder(env, 'video');
  return channels.every((p) => login[p] === 'logged_out') ? channels : [];
}

/** Browser detection + profile + per-provider login state + repair commands. */
export async function authReport(providers: ProviderName[], run: RunOptions = {}): Promise<AuthReport> {
  const target = resolveBrowser();
  const status = await checkLogin(providers, run);
  const env = routeEnv();
  const several = providers.length > 1;
  const forVideos = several ? videoLogins(status, env) : [];
  // Muse is an addition. Without it pictures work as before, so its missing login is not a fault to repair.
  if (several && status.muse === 'logged_out') delete status.muse;
  const version = run.replacedBy?.();
  const restart = version && `生图工具已更新到 ${version}，但这个客户端还在运行旧版本 ${VERSION}。请${RESTART_CLIENT}。`;
  if (restart) for (const p of Object.keys(status)) if (status[p] === 'logged_out') status[p] = 'restart_required';
  const videoLogin = restart ? '' : forVideos.map((p) => cliCommand(`login -P ${p}`)).join(' 或 ');
  const quotaCooldown = quotaCooldowns(providers);
  const fix: Record<string, string> = {};
  for (const [p, st] of Object.entries(status)) {
    if (st === 'restart_required') continue;
    if (st === 'logged_out' || st === 'captcha_required') fix[p] = cliCommand(`login -P ${p}`);
    else if (st !== 'logged_in') fix[p] = cliCommand('status --check');
  }
  const parts = Object.entries(status).map(([p, st]) => `${p} ${STATUS_ZH[st] ?? st}`);
  const enabled = providerOrder(env);
  const signedIn = enabled.filter((p) => status[p] === 'logged_in');
  let pictures = parts.join('；') + '。';
  if (!enabled.length) pictures += '生图渠道都已停用，请在生图工作室的「设置 → 渠道管理」里打开图片开关并保存。';
  else if (signedIn.length) pictures += `已启用并登录的生图渠道有 ${signedIn.map((p) => PROVIDER_LABEL[p]).join('、')}。`;
  else if (!providers.some((p) => enabled.includes(p))) pictures += '本次检查的渠道已停用生图，请检查其他已启用的渠道。';
  else if (enabled.some((p) => fix[p])) pictures += '请在终端运行对应的修复命令，如需登录或验证，请手动完成后关闭窗口。';
  else pictures += '请先登录已启用的生图渠道。';
  if (restart) pictures = `${restart}${parts.join('；')}。`;
  const summary = videoLogin ? `${pictures}生成视频需要登录 ${namesZh(forVideos.map((p) => PROVIDER_LABEL[p]), '或')}（只在用户要视频时才需要）：${videoLogin}` : pictures;
  return {
    browser: {
      name: target.label,
      id: target.id,
      executablePath: target.executablePath ?? null,
      detectedBy: target.source,
      ...(target.cdpUrl ? { cdpUrl: displayEndpoint(target.cdpUrl) } : {}),
    },
    profiles: target.cdpUrl ? null : Object.fromEntries(providers.map((p) => [p, profileDirFor(browserIdFor(target.id, p))])),
    status,
    allLoggedIn: Object.values(status).every((st) => st === 'logged_in'),
    ...(Object.keys(quotaCooldown).length ? { quotaCooldown } : {}),
    ...(restart ? { restart } : {}),
    ...(videoLogin ? { videoLogin } : {}),
    fix,
    summary,
  };
}
