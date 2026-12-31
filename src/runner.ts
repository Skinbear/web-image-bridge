/** Glue shared by CLI and MCP server: queue + session + router + provider. */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import {
  ASPECT_RATIO, FLOW_PAUSE_MINUTES, flowImageModel, hasModelPicker, MAX_REFERENCES, PROVIDER_LABEL, ProviderError, VIDEO_LIMITS, VIDEO_SECONDS, type GenerateOptions, type GenerateResult, type GenerateVideoOptions,
  type GenerateVideoResult, type MediaKind, type ProviderName, type RunHooks,
} from './providers/types.js';
import { selectorsFor } from './providers/config.js';
import { FlowProvider } from './providers/flow.js';
import { flowPause } from './providers/flow-pause.js';
import { checkFlowImage, checkFlowVideo, flowBudget, flowProjectOf, planFlowVideo } from './providers/flow-rules.js';
import { FlowMemory, type FlowCredits } from './providers/flow-state.js';
import { createProvider } from './providers/index.js';
import { cooldownLeft, cooldownMs, FileQuotaStore, quotaKey } from './providers/quota-state.js';
import {
  candidatesFor, clockZh, DEFAULT_ORDER, freeMakersZh, lineUp, MAKES, namesZh, orderVariable, platformsIn, providerOrder, routeGenerate, takesCredits,
  type RoutedResult, type RouteRequest,
} from './providers/router.js';
import { lockKeyFor, previewsOf, runExclusive, runGeneration, videosOf } from './browser/queue.js';
import { acquireSharedSession, browserFor, displayEndpoint, openSession, releaseSharedSession, resolveBrowser, type OpenSessionOptions, type Session } from './browser/session.js';
import { liveRunInfo } from './browser/broker.js';
import { giveFiles } from './browser/cdp.js';
import { browserIdFor, isConnected, neverSignedIn, OPTIONAL, profileDirFor, setConnection } from './browser/profiles.js';
import { visibilityForProvider } from './browser/visibility.js';
import { cliCommand, describeError, flowRecovery, RESTART_CLIENT } from './errors.js';
import { JobManager, type JobTimes, type VideoDriver } from './jobs/manager.js';
import { errorOf, JobStore, resultOf, type VideoJob } from './jobs/store.js';
import { recordGenerated } from './studio/library.js';
import { cancellable, CancelledError, ProcessEnds } from './utils/cancel.js';
import { imageMarkdown, videoMarkdown } from './utils/image.js';
import { InvalidInputError, outputPath, referencePaths } from './utils/input.js';
import { createLogger } from './utils/logger.js';
import { defaultOutputDir, defaultVideoDir, readSettings, routeEnv, type Settings } from './utils/settings.js';
import { VERSION } from './utils/version.js';
import { VIDEO_FILE, videoInfo } from './utils/video.js';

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

function checkTimeout(timeoutMs?: number): void {
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
    throw new InvalidInputError('等待出图的超时时间必须是正整数，单位为毫秒。');
  }
}

export function normalizeOptions(o: GenerationInput, saved: Settings = {}): GenerateOptions {
  if (!o.prompt.trim()) throw new InvalidInputError('提示词不能为空。');
  if (o.aspectRatio !== undefined && !ASPECT_RATIO.test(o.aspectRatio)) {
    throw new InvalidInputError('画面比例的宽高应为 1 到 99 的整数，例如 16:9。');
  }
  checkTimeout(o.timeoutMs);
  const video = o.kind === 'video';
  if (o.durationSec !== undefined) {
    const { min, max } = VIDEO_SECONDS;
    if (!video) throw new InvalidInputError('只有视频可以指定时长。');
    if (!Number.isInteger(o.durationSec) || o.durationSec < min || o.durationSec > max) throw new InvalidInputError(`视频时长应为 ${min} 到 ${max} 之间的整数，单位为秒。`);
  }
  return {
    ...(video ? { kind: 'video', durationSec: o.durationSec } : {}),
    prompt: o.prompt.trim(),
    outputDir: outputPath(o.outputDir || (video ? defaultVideoDir(undefined, saved) : defaultOutputDir(saved))),
    filename: o.filename || undefined,
    referenceImages: referencePaths(o.referenceImages ?? [], video),
    aspectRatio: o.aspectRatio,
    mode: o.mode || undefined,
    reasoning: o.reasoning || undefined,
    model: o.model,
    resolution: o.resolution,
    count: o.count,
    ...(video ? { flowVideo: o.flowVideo } : {}),
    // Otherwise the selected provider's generateMs or videoMs. The saved time is meant for pictures.
    timeoutMs: o.timeoutMs ?? (video ? undefined : saved.timeoutMs),
  };
}

interface VideoWish {
  aspectRatio?: string;
  durationSec?: number;
  pictures: number;
  clips: number;
}

/** What this platform cannot make of it, and what to change. */
function videoProblem(provider: ProviderName, { aspectRatio, durationSec, pictures, clips }: VideoWish): [why: string, change: string] | undefined {
  const { ratios, otherRatios, clipKeepsRatio, references, seconds } = VIDEO_LIMITS[provider]!;
  const who = PROVIDER_LABEL[provider];
  if (aspectRatio && !otherRatios && !ratios.includes(aspectRatio) && !(clips && clipKeepsRatio)) {
    return [`${who} 只能生成 ${namesZh(ratios, '或')} 的视频。`, '改用其中一种比例，或不指定比例。'];
  }
  if (clips && references?.clips === 0) return [`${who} 生成视频时只能用图片当参考，不能用视频。`, '换成图片后再试。'];
  if (references && (pictures > references.pictures || clips > references.clips)) {
    return [`${who} 生成视频时，最多用 ${references.pictures} 张参考图和 ${references.clips} 段参考视频。`, '减少参考文件后再试。'];
  }
  if (seconds && durationSec && (durationSec < seconds.min || durationSec > seconds.max)) {
    return [`${who} 的视频时长应为 ${seconds.min} 到 ${seconds.max} 秒。`, '改用这个范围里的时长，或不指定时长。'];
  }
  return undefined;
}

/** What a platform cannot make is said before its page is opened, with those that can and take no credits. */
export function checkVideo(provider: ProviderName, wish: VideoWish): void {
  const problem = provider in VIDEO_LIMITS && videoProblem(provider, wish);
  if (!problem) return;
  // One that decides the length by itself is no help to somebody who has asked for another one.
  const others = freeMakersZh(provider, (p) => !videoProblem(p, wish) && (!wish.durationSec || !!VIDEO_LIMITS[p]?.seconds));
  throw new InvalidInputError(problem[0], [problem[1], ...(others ? [`也可以改用 ${others} 生成这个视频。`] : [])]);
}

function videoWish({ aspectRatio, durationSec, referenceImages: files = [] }: Omit<GenerateOptions, 'outputDir'>): VideoWish {
  const clips = files.filter((f) => VIDEO_FILE.test(f)).length;
  return { aspectRatio, durationSec, pictures: files.length - clips, clips };
}

/** The options as this platform can follow them. Whatever it decides by itself is left to it, and said in the notes. */
function fitVideo(provider: ProviderName, opts: GenerateOptions): { options: GenerateOptions; notes: string[] } {
  const wish = videoWish(opts);
  const { clips } = wish;
  checkVideo(provider, wish);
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

type Env = Record<string, string | undefined>;
type ProfileOf = (provider: ProviderName) => string | null;
/** The profile of a platform. null: a browser of the user's own (BROWSER_CDP_URL). Looking the program up takes a while: do it once. */
export function profiles(program = resolveBrowser()): ProfileOf {
  return (provider) => (program.cdpUrl ? null : profileDirFor(browserFor(provider, program).id));
}

/**
 * A page in the browser of a platform. Call it under the lock `key`: every use of that browser runs under one, or
 * the keeper takes it for idle.
 */
async function withProviderPage<T>(name: ProviderName, key: string, run: RunOptions, fn: (page: Page, session: Session) => Promise<T>): Promise<T> {
  if (neverSignedIn(name, profiles()(name), selectorsFor(name).url)) {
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
  if (!version) return e;
  const { debugDir, kind, charged, projectUrl, jobId } = e;
  const outdated = new ProviderError('RESTART_REQUIRED', `${name}: no login found by the old program, which still runs after the update to ${version}`, debugDir);
  return Object.assign(outdated, { kind, charged, projectUrl, jobId });
}

/** The site has shown whether the user is signed in: Flow and Muse take part in the automatic choice as long as that is so. */
function remember(name: ProviderName, signedIn: boolean): void {
  if (!OPTIONAL.includes(name)) return;
  try {
    const profileDir = profiles()(name);
    if (profileDir) setConnection(name, profileDir, selectorsFor(name).url, signedIn);
  } catch (e) {
    log.warn(`could not remember whether ${name} is signed in`, e); // The result is there all the same.
  }
}

/** Whether Flow may make a video at all. A limit that cannot be understood allows nothing: `status` tells what is wrong with it. */
function maySpend(): boolean {
  try {
    const { maxCredits, allowVideoSpend } = flowBudget();
    return allowVideoSpend && maxCredits > 0;
  } catch {
    return false;
  }
}

/**
 * Settings for the router. Flow and Muse take part in the automatic choice only once the user has signed in to them: for
 * everybody else nothing changes. A browser of the user's own does not tell: there they take part when the user names
 * them (order or preferred platform), and videos come from Muse as they always did. The only platform that is enabled
 * stays, and the user hears what is missing.
 */
export function routingEnv(saved = readSettings(), profileOf: ProfileOf = profiles()): Env {
  const env = routeEnv(process.env, saved);
  const takesPart = (p: ProviderName, kind: MediaKind): boolean => {
    const paid = kind === 'video' && takesCredits(p);
    if (paid && !maySpend()) return false;
    const profileDir = profileOf(p);
    if (!profileDir) return (kind === 'video' && !paid) || platformsIn(env, orderVariable(kind)).includes(p);
    try {
      return isConnected(p, profileDir, selectorsFor(p).url);
    } catch {
      return false; // a broken entry in a selector file of the user's own
    }
  };
  for (const p of OPTIONAL) {
    for (const kind of MAKES[p]) {
      const name = kind === 'video' ? 'DISABLED_VIDEO_PROVIDERS' : 'DISABLED_PROVIDERS';
      const off = [env[name], p].filter(Boolean).join(',');
      if (!takesPart(p, kind) && providerOrder({ ...env, [name]: off }, kind).length) env[name] = off;
    }
  }
  return env;
}

/**
 * A channel that the user has switched off is not used, however the request came in and even if it names the channel.
 * One without a login is another matter: that one is on, and the user hears that it has to be signed in to.
 */
export function checkSwitchedOn({ kind = 'image', provider = 'auto' }: RouteRequest, env = routeEnv()): void {
  const on = providerOrder(env, kind);
  const group = kind === 'video' ? '视频渠道' : '生图渠道';
  if (provider !== 'auto' && !MAKES[provider].includes(kind)) {
    const makers = namesZh(providerOrder({}, kind).map((p) => PROVIDER_LABEL[p]), '或');
    throw new InvalidInputError(`${PROVIDER_LABEL[provider]} 不能生成视频。`, [`不指定渠道，或改用能生成视频的渠道（${makers}）。`]);
  }
  if (provider === 'auto' ? on.length : on.includes(provider)) return;
  throw new InvalidInputError(`${provider === 'auto' ? `${group}都已停用` : `${PROVIDER_LABEL[provider]} 已在${group}里停用`}，启用后才能使用。`, [
    `在生图工作室的「设置 → 渠道管理」里打开${kind === 'video' ? '视频' : '图片'}开关并保存${on.length ? '，或者换一个已启用的渠道' : '，再重新生成'}。`,
  ]);
}

/** What is asked for here and only Flow can do. */
function onlyFlow({ kind, model, resolution = '1k', count = 1, referenceImages = [], flowVideo: v = {} }: GenerateOptions): string[] {
  const wishes: [asked: unknown, what: string][] = kind === 'video' ? [
    [v.model, '选择视频模型'], [v.mode, '选择生成模式'], [v.resolution, '选择清晰度'], [v.firstFrame || v.lastFrame, '指定首尾帧'],
    [v.projectUrl, '指定项目'], [(v.count ?? 1) > 1, '一次生成多个视频'],
  ] : [
    [model, '选择图片模型'], [resolution !== '1k', '选择清晰度'], [count > 1, '一次生成多张图片'],
    [referenceImages.length > MAX_REFERENCES, `用超过 ${MAX_REFERENCES} 张参考图`],
  ];
  return wishes.filter(([asked]) => asked).map(([, what]) => what);
}

/**
 * A video as Flow is asked for it. A single picture is the first one of the clip, as the other channels take it. Several
 * are things that appear in it.
 */
export function flowRequest(opts: Omit<GenerateOptions, 'outputDir'>, outputDir?: string): GenerateVideoOptions {
  const { prompt, filename, aspectRatio, durationSec: durationSeconds, timeoutMs, referenceImages = [], flowVideo = {} } = opts;
  checkVideo('flow', videoWish(opts));
  const { mode, firstFrame, lastFrame } = flowVideo;
  const start = referenceImages.length === 1 && !mode && !firstFrame && !lastFrame;
  return videoRequest({
    ...flowVideo, prompt, outputDir, filename, aspectRatio, durationSeconds, timeoutMs, ...(start ? { firstFrame: referenceImages[0] } : { referenceImages }),
  });
}

/**
 * Flow can do more than the others, and less: what only Flow can do is handed to nobody else, and an automatic choice
 * leaves Flow out where it cannot do what is asked for.
 */
function fitFlow(route: RouteRequest, opts: GenerateOptions, env: () => Env): RouteRequest {
  const { provider = 'auto' } = route;
  const special = onlyFlow(opts);
  if (special.length && (provider === 'auto' ? candidatesFor(route, env())[0] : provider) !== 'flow') {
    throw new InvalidInputError(`只有 Flow 能${special.join('、')}。`, [`把渠道指定为 flow，或者去掉${special.length > 1 ? '这些选项' : '这个选项'}。`]);
  }
  if (provider === 'flow' && (opts.mode || opts.reasoning)) {
    throw new InvalidInputError('Flow 没有 mode 和推理强度可选。', ['图片模型用 model 选择，或者不指定。']);
  }
  try {
    if (opts.kind === 'video') flowRequest(opts);
    else checkFlowImage(opts);
    return special.length ? { ...route, allowFallback: false } : route;
  } catch (e) {
    const others: RouteRequest = { ...route, cannot: ['flow'] };
    // Nobody else can make it, or is switched on, or the user wants Flow.
    if (special.length || provider === 'flow' || !candidatesFor(others, env()).length) throw e;
    return others;
  }
}

/** Who gets a request right now: an automatic choice begins with somebody who has not run out of quota a moment ago. */
export function firstChannel(route: RouteRequest, profileOf?: ProfileOf): ProviderName | undefined {
  const saved = readSettings();
  return lineUp({ ...route, allowFallback: route.allowFallback ?? saved.allowFallback }, new FileQuotaStore().read(), routingEnv(saved, profileOf)).candidates[0];
}

/** The request as it will be routed. Refused here is what nobody can make, or what the user has switched off. */
function planned(request: RouteRequest, input: GenerationInput): { opts: GenerateOptions; route: RouteRequest; env: Env; saved: Settings } {
  const saved = readSettings();
  const opts = normalizeOptions(input, saved);
  const { kind } = opts;
  checkSwitchedOn({ ...request, kind }, routeEnv(process.env, saved));
  // It looks for the browser. What is wrong with the request is said first, as far as that needs none.
  let known: Env | undefined;
  const env = () => (known ??= routingEnv(saved));
  const route = fitFlow({ ...request, kind, allowFallback: request.allowFallback ?? saved.allowFallback }, opts, env);
  return { opts, route, env: env(), saved };
}

export interface GeneratedResult extends RoutedResult {
  /** Shows the images in a chat when pasted as it is. A video becomes a link. */
  markdown: string;
}

/** A request overrides only its first site. Each fallback has its own default and reasoning controls. */
export function modelForAttempt(provider: ProviderName, first: ProviderName, input: GenerationInput, saved: Settings) {
  if (input.kind === 'video' || !hasModelPicker(provider)) return { mode: undefined, reasoning: undefined };
  // Apply a saved Flow default only when its turn comes. Explicit Flow options are checked by fitFlow before routing.
  if (provider === 'flow') return { mode: undefined, reasoning: undefined, model: input.model ?? flowImageModel(saved.imageModels?.flow) };
  const override = first === provider ? input.mode : undefined;
  return {
    mode: (override ?? saved.imageModels?.[provider]) || undefined,
    reasoning: first === provider ? input.reasoning || undefined : undefined,
  };
}

/** Tells the caller who is at work, and what the attempt has shown about the login. */
async function attempt<T>(provider: ProviderName, kind: MediaKind | undefined, hooks: RunHooks, run: RunOptions, work: () => Promise<T>): Promise<T> {
  hooks.onProvider?.(provider);
  try {
    const made = await work();
    remember(provider, true);
    hooks.onAttempt?.(provider);
    return made;
  } catch (caught) {
    const e = outdatedLogin(caught, provider, run);
    if (e instanceof ProviderError) {
      e.kind = kind;
      if (e.code === 'AUTH_REQUIRED') remember(provider, false);
    }
    hooks.onAttempt?.(provider, e);
    throw e;
  }
}

/** Route the request over the platforms (router.ts), each in its own browser, and add the results to the library. */
export async function generate(
  request: RouteRequest,
  input: GenerationInput,
  hooks: RunHooks = {},
  run: RunOptions = {},
): Promise<GeneratedResult> {
  const requestedAt = hooks.requestedAt ?? Date.now();
  const { opts, route, env, saved } = planned(request, input);
  const { kind } = opts;
  const video = kind === 'video';
  let first = route.provider && route.provider !== 'auto' ? route.provider : undefined;
  const { signal } = hooks;
  const result = await routeGenerate(route, {
    quota: new FileQuotaStore(),
    env,
    onProgress: hooks.onProgress,
    run: async (provider) => {
      // It queues by itself, and its default folder is another one.
      if (video && takesCredits(provider)) return attempt(provider, kind, hooks, run, () => runJob(flowRequest(opts, input.outputDir), { ...hooks, requestedAt }, run));
      first ??= provider;
      const model = modelForAttempt(provider, first, input, saved);
      const place = video ? videosOf(provider) : provider;
      const { options: fitting, notes } = video ? fitVideo(provider, opts) : { options: opts, notes: [] };
      const made = await runGeneration(
        place,
        run.parallel,
        async () => {
          // A login, another job or an entire batch may have held this lock while settings changed.
          checkSwitchedOn({ provider, kind });
          const options = { ...fitting, ...model };
          // Leaving withProviderPage closes the page, which ends whatever a cancelled provider still waits for.
          return attempt(provider, kind, hooks, run, () => {
            if (provider === 'flow') flowPause.check(requestedAt);
            return withProviderPage(provider, lockKeyFor(place), run, (page, session) =>
              cancellable(() => createProvider(provider).generate(session.context, page, options, { ...hooks, requestedAt }), signal));
          });
        },
        hooks.onProgress,
        signal,
      );
      return notes.length ? { ...made, notes: [...notes, made.notes].filter(Boolean).join('; ') } : made;
    },
  });
  // The files are safe on disk: a problem with the index must not turn success into an error.
  const { firstFrame, lastFrame } = opts.flowVideo ?? {};
  const referenceImages = [firstFrame, lastFrame, ...opts.referenceImages ?? []].filter((file) => file !== undefined);
  await recordGenerated(result, { ...opts, referenceImages }).catch((e) => log.warn('could not add the results to the library', e));
  return { ...result, markdown: result.savedFiles.map((f) => (video ? videoMarkdown : imageMarkdown)(f, opts.prompt)).join('\n') };
}

// ----- videos that take credits ------------------------------------------------------------

/** Videos that cost credits, in the browser of their platform. The driver knows its page, the manager all the rest. */
export function videoJobs(driver: VideoDriver, run: RunOptions = {}, times?: JobTimes): JobManager {
  const { provider } = driver;
  return new JobManager({
    store: new JobStore(), driver, times,
    // The user may have switched it off while the job was waiting for another one.
    allowed: (requestedAt) => {
      checkSwitchedOn({ provider, kind: 'video' });
      if (provider === 'flow') flowPause.check(requestedAt);
    },
    withPage: (key, work) => withProviderPage(provider, key, run, work),
  });
}

let flow: JobManager | undefined;
/** Those of Flow. One manager for all requests of this process: it knows who works on what. */
export const flowJobs = (run: RunOptions = {}): JobManager => (flow ??= videoJobs(new FlowProvider(), run));
/** Before the browsers: whatever has been sent stays on the disk for the next process. */
export const closeJobs = async (): Promise<void> => flow?.close();

/** Until the video is there. The caller hears which job it is, and can come back to it after this process has ended. */
async function runJob(request: GenerateVideoOptions, hooks: RunHooks, run: RunOptions): Promise<GenerateResult> {
  hooks.signal?.throwIfAborted();
  const { jobId } = await flowJobs(run).start(request, { onProgress: told(hooks), requestedAt: hooks.requestedAt });
  hooks.onJob?.(jobId);
  return endOfJob(jobId, hooks, run);
}

/** Like the other channels: in the log, and to whoever waits. */
const told = ({ onProgress }: RunHooks) => (message: string): void => {
  log.info(message);
  onProgress?.(message);
};

/**
 * A job that was started before, as it is when it ends, or after `ms`. A video that was lost sight of is looked for once
 * more. Never sends anything.
 */
export async function followJob(jobId: string, ms: number, hooks: RunHooks = {}, run: RunOptions = {}): Promise<VideoJob> {
  const jobs = flowJobs(run);
  const onProgress = told(hooks);
  await jobs.resume(jobId, onProgress);
  const job = await jobs.wait(jobId, ms, { onProgress, signal: hooks.signal });
  if (job.status === 'failed') throw outdatedLogin(errorOf(job), job.provider, run);
  return job;
}

/** Waits for a job, which goes on by itself, and turns it into a result or an error like that of any other channel. */
export async function endOfJob(jobId: string, hooks: RunHooks = {}, run: RunOptions = {}): Promise<GenerateResult> {
  const { signal } = hooks;
  const job = await followJob(jobId, Infinity, hooks, run);
  if (signal?.aborted) {
    if (!(signal.reason instanceof ProcessEnds)) await flowJobs(run).cancel(jobId);
    throw signal.reason;
  }
  if (job.status === 'canceled') throw new CancelledError();
  if (job.status !== 'done') throw errorOf(job);
  return { ...resultOf(job), images: [], videos: videosOfJob(job), jobId };
}

const videosOfJob = ({ savedFiles }: VideoJob) =>
  savedFiles.filter((file) => fs.existsSync(file)).map((file) => ({ path: file, bytes: fs.statSync(file).size, ...videoInfo(file) }));

/**
 * What a video would take, as the page of Flow says right now. Nothing is sent. The other channels take no credits, which
 * is known without asking them.
 */
export async function quoteVideo(request: RouteRequest, input: GenerationInput, hooks: RunHooks = {}, run: RunOptions = {}): Promise<GenerateVideoResult> {
  const { opts, route, env } = planned(request, { ...input, kind: 'video' });
  const [provider] = lineUp(route, new FileQuotaStore().read(), env).candidates;
  if (takesCredits(provider)) return flowJobs(run).quote(flowRequest(opts, input.outputDir), { ...hooks, onProgress: told(hooks) });
  checkVideo(provider, videoWish(opts));
  return { provider, actualProvider: provider, savedFiles: [], durationMs: 0, estimatedCredits: 0, charged: 'no', notes: `a video of ${PROVIDER_LABEL[provider]} takes no credits` };
}

/** A request for a video that costs credits (Flow), checked before any page is opened. */
export function videoRequest(o: Partial<GenerateVideoOptions> & { prompt: string }): GenerateVideoOptions {
  const prompt = o.prompt.trim();
  if (!prompt) throw new InvalidInputError('提示词不能为空。');
  checkTimeout(o.timeoutMs);
  checkFlowVideo(o);
  const [firstFrame, lastFrame] = [o.firstFrame, o.lastFrame].map((file) => (file ? referencePaths([file])[0] : undefined));
  const request = {
    ...o, prompt, firstFrame, lastFrame,
    referenceImages: referencePaths(o.referenceImages ?? []),
    outputDir: outputPath(o.outputDir || defaultVideoDir('flow')),
    filename: o.filename || undefined,
  };
  planFlowVideo(request);
  return request;
}

/** A job that is done, as other results are reported. Its videos are in the library, each of them once. */
export async function finishedVideo(job: VideoJob): Promise<GeneratedResult & { jobId: string }> {
  const { prompt, jobId, options: { firstFrame, lastFrame, referenceImages = [], aspectRatio, outputDir } } = job;
  const result = { ...resultOf(job), images: [], videos: videosOfJob(job), attemptedProviders: [job.provider] };
  await recordGenerated(result, {
    kind: 'video', prompt, outputDir, aspectRatio, referenceImages: [firstFrame, lastFrame, ...referenceImages].filter((file) => file !== undefined),
  }).catch((e) => log.warn('could not add the results to the library', e));
  return { jobId, ...result, markdown: result.savedFiles.map((file) => videoMarkdown(file, prompt)).join('\n') };
}

/** For somebody who comes back to a video after this program was started again: waits for it and fetches it. Never sends anything. */
export async function fetchVideo(jobId: string, hooks: RunHooks = {}, run: RunOptions = {}): Promise<GeneratedResult> {
  const jobs = flowJobs(run);
  const { provider } = await jobs.get(jobId);
  return attempt(provider, 'video', hooks, run, async () => {
    hooks.onJob?.(jobId);
    await endOfJob(jobId, hooks, run);
    return finishedVideo(await jobs.get(jobId));
  });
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
      if (state === 'logged_in') remember(name, true);
      if (state === 'logged_out' && !run.replacedBy?.()) remember(name, false);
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
export function quotaCooldowns(providers: readonly ProviderName[], kind: MediaKind = 'image'): Partial<Record<ProviderName, string>> {
  const state = new FileQuotaStore().read();
  const cooldown = cooldownMs();
  const now = Date.now();
  const out: Partial<Record<ProviderName, string>> = {};
  for (const p of providers) {
    const entry = state[quotaKey(p, kind)];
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

/** Flow's project, what is left on the account and what may be spent. A sentence: what is wrong with the settings. */
export type FlowInfo = { project: string | null; credits?: FlowCredits; maxCreditsPerCall: number; allowVideoSpend: boolean; pausedAt?: string; resumesAt?: string; recovery?: string[] } | string;
export function flowInfo(): FlowInfo {
  try {
    const { maxCredits, allowVideoSpend } = flowBudget();
    // As they were last seen (FlowProvider.checkLogin).
    const { projectUrl, credits } = new FlowMemory().read();
    const pause = flowPause.current;
    return {
      project: flowProjectOf() ?? projectUrl ?? null, ...(credits ? { credits } : {}), maxCreditsPerCall: maxCredits, allowVideoSpend,
      ...(pause ? { ...pause, recovery: flowRecovery() } : {}),
    };
  } catch (e) {
    return describeError(e).reason;
  }
}

export interface AuthReport {
  browser: { name: string; id: string; executablePath: string | null; detectedBy: string; cdpUrl?: string };
  /** Each platform has a browser profile of its own. null: a browser of the user's own serves all of them. */
  profiles: Partial<Record<ProviderName, string>> | null;
  status: Record<string, string>;
  allLoggedIn: boolean;
  /** Platforms that ran out of quota for pictures recently (generation skips them for a while). */
  quotaCooldown?: Partial<Record<ProviderName, string>>;
  /** The same for videos. */
  videoQuotaCooldown?: Partial<Record<ProviderName, string>>;
  /** When Flow is signed in: pictures of it are free, videos take credits. */
  flow?: FlowInfo;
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

/**
 * The user's choice by name, for a chat model. Told only that "the settings decide", one took a channel that it had read
 * more about, and stayed with it (2026-12-31).
 */
export function channelRule(kind: MediaKind = 'image', env = routeEnv()): string {
  const what = kind === 'video' ? '视频' : '生图';
  const [first] = providerOrder(env, kind);
  if (!first) return `${what}渠道都已被用户停用。`;
  return platformsIn(env, orderVariable(kind)).includes(first)
    ? `用户设置的默认${what}渠道是 ${PROVIDER_LABEL[first]}，省略 provider 时先用它。`
    : `用户没有指定默认${what}渠道，省略 provider 时自动选择。`;
}

/** Browser detection + profile + per-provider login state + repair commands. */
export async function authReport(providers: ProviderName[], run: RunOptions = {}): Promise<AuthReport> {
  const target = resolveBrowser();
  const status = await checkLogin(providers, run);
  const env = routeEnv();
  const several = providers.length > 1;
  const forVideos = several ? videoLogins(status, env) : [];
  const videoNames = forVideos.map((p) => PROVIDER_LABEL[p] + (takesCredits(p) ? '（用积分）' : ''));
  // Additions. Without them pictures work as before, so their missing login is not a fault to repair.
  if (several) for (const p of OPTIONAL) if (status[p] === 'logged_out') delete status[p];
  const version = run.replacedBy?.();
  const restart = version && `生图工具已更新到 ${version}，但这个客户端还在运行旧版本 ${VERSION}。请${RESTART_CLIENT}。`;
  if (restart) for (const p of Object.keys(status)) if (status[p] === 'logged_out') status[p] = 'restart_required';
  const videoLogin = restart ? '' : forVideos.map((p) => cliCommand(`login -P ${p}`)).join(' 或 ');
  const quotaCooldown = quotaCooldowns(providers);
  const videoQuotaCooldown = quotaCooldowns(providers, 'video');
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
  if (enabled.length) pictures += channelRule('image', env);
  if (several && providerOrder(env, 'video').length) pictures += channelRule('video', env);
  if (restart) pictures = `${restart}${parts.join('；')}。`;
  const pause = status.flow && flowPause.current;
  if (pause) pictures += `Flow 因异常活动已暂停提交图片和视频${pause.resumesAt ? `，${FLOW_PAUSE_MINUTES} 分钟内自动恢复，不用操作。` : '。请先手动确认网页恢复，再到工作室的渠道管理里恢复提交。'}`;
  const summary = videoLogin ? `${pictures}生成视频需要登录 ${namesZh(videoNames, '或')}（只在用户要视频时才需要）：${videoLogin}` : pictures;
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
    ...(Object.keys(videoQuotaCooldown).length ? { videoQuotaCooldown } : {}),
    ...(status.flow === 'logged_in' ? { flow: flowInfo() } : {}),
    ...(restart ? { restart } : {}),
    ...(videoLogin ? { videoLogin } : {}),
    fix,
    summary,
  };
}
