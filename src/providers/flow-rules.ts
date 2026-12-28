/**
 * What may be asked of Google Flow, checked before any page is opened: addresses, credits, models and lengths.
 * No browser code here, so every rule is unit-tested.
 */
import { InvalidInputError } from '../utils/input.js';
import { namesZh } from './router.js';
import {
  FLOW_IMAGE_MODELS, FLOW_IMAGE_RATIOS, FLOW_IMAGE_REFERENCES, FLOW_USUAL_SECONDS, FLOW_VIDEO_MODELS, FLOW_VIDEO_RATIOS, FLOW_VIDEO_SECONDS, flowLengths, IMAGE_RESOLUTIONS,
  ProviderError, RESULT_COUNTS, VIDEO_MODES, VIDEO_RESOLUTIONS, type FlowVideoModel, type GenerateOptions, type GenerateVideoOptions,
} from './types.js';

type Env = Record<string, string | undefined>;

// ----- addresses -------------------------------------------------------------------------

const FLOW_HOST = 'flow.google.com';
/** Redirects to the same place on FLOW_HOST, with or without a language and a project (2026-12-26). */
const OLD_ADDRESS = /^\/fx\/(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?\/)?tools\/flow(?=\/|$)/i;
const PROJECT = /^(.*)\/project\/([\w-]+)(?:\/|$)/;
const EXAMPLE = `https://${FLOW_HOST}/project/<项目 ID>`;

function isOfficial(url: URL): boolean {
  // Neither a name and password in front of the host nor another port belongs in a link to Flow.
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return url.hostname === FLOW_HOST || url.hostname === 'accounts.google.com' || (url.hostname === 'labs.google' && OLD_ADDRESS.test(url.pathname));
}

/**
 * Only Flow, its old address and Google's sign-in. The browser is signed in to the user's Google account, so an address
 * that somebody else has put into a request must never be opened in it.
 */
export function assertOfficialFlowUrl(value: string): URL {
  if (/[<>…]/.test(value)) throw new InvalidInputError('示例地址里的 <项目 ID> 要换成你自己的。', ['在网页里打开你的项目，复制地址栏里的完整地址。']);
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url && isOfficial(url)) return url;
  // Without what may follow it: a link can carry a token.
  const shown = url?.host ? `${url.protocol}//${url.host}${url.pathname}` : value;
  throw new InvalidInputError(`这不是 Google Flow 的官方地址，没有打开：${shown.slice(0, 120)}`, [`请使用 https://${FLOW_HOST}/ 开头的完整地址，例如 ${EXAMPLE}`]);
}

/** `https://flow.google.com/project/<id>`, without what follows it. */
export function flowProjectUrl(value: string): string {
  const { hostname, pathname } = assertOfficialFlowUrl(value);
  const [, before, id] = PROJECT.exec(pathname) ?? [];
  if (!id || hostname === 'accounts.google.com') {
    throw new InvalidInputError(`这不是 Flow 项目的地址：${hostname}${pathname.slice(0, 120)}`, [`在网页里打开一个项目，再复制地址栏里的完整地址，例如 ${EXAMPLE}`]);
  }
  return `https://${FLOW_HOST}${hostname === FLOW_HOST ? before : ''}/project/${id}`;
}

/** What is at an address, wherever the site has led to. */
export function flowPageOf(value: string): 'project' | 'home' | 'sign-in' | 'other' {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (!url || !isOfficial(url)) return 'other';
  if (url.hostname === 'accounts.google.com') return 'sign-in';
  return PROJECT.test(url.pathname) ? 'project' : 'home';
}

/** FLOW_PROJECT_URL: the project that is used again and again, because new ones make Google suspicious. */
export function flowProjectOf(env: Env = process.env): string | undefined {
  const value = env.FLOW_PROJECT_URL?.trim();
  if (!value) return undefined;
  try {
    return flowProjectUrl(value);
  } catch (e) {
    throw e instanceof InvalidInputError ? new InvalidInputError(`环境变量 FLOW_PROJECT_URL 无效。${e.message}`, e.recovery) : e;
  }
}

// ----- credits ---------------------------------------------------------------------------

export interface FlowBudget {
  /** The most that one video may cost. 0: only what costs nothing. */
  maxCredits: number;
  allowVideoSpend: boolean;
}

/**
 * FLOW_MAX_CREDITS_PER_CALL (30) and FLOW_ALLOW_VIDEO_SPEND (true). A value that cannot be understood stops the task:
 * whoever has set one wants a limit, and the default could be more than that.
 */
export function flowBudget(env: Env = process.env): FlowBudget {
  const cap = env.FLOW_MAX_CREDITS_PER_CALL?.trim() || '30';
  if (!/^\d{1,6}$/.test(cap)) {
    throw new InvalidInputError(`环境变量 FLOW_MAX_CREDITS_PER_CALL 应为不小于 0 的整数，现在是「${cap.slice(0, 40)}」。`, ['改成单次允许的最多积分，例如 30。填 0 表示不允许付费视频。']);
  }
  const allow = env.FLOW_ALLOW_VIDEO_SPEND?.trim().toLowerCase() || 'true';
  if (allow !== 'true' && allow !== 'false') {
    throw new InvalidInputError(`环境变量 FLOW_ALLOW_VIDEO_SPEND 只能是 true 或 false，现在是「${allow.slice(0, 40)}」。`, ['改成 true（允许付费视频）或 false（不允许）。']);
  }
  return { maxCredits: Number(cap), allowVideoSpend: allow === 'true' };
}

/** A price that has been read from the page. Anything else is no price, and above all not "free". */
export const isPrice = (credits: number | undefined): credits is number => credits !== undefined && Number.isFinite(credits) && credits >= 0;

/**
 * Why nothing may be sent at this price, or undefined. A request can lower the limit of the user
 * (FLOW_MAX_CREDITS_PER_CALL), never raise it. What costs nothing is always allowed.
 */
export function priceProblem(credits: number | undefined, maxCredits?: number, budget = flowBudget()): string | undefined {
  if (credits === 0) return undefined;
  if (!isPrice(credits)) return 'the page does not say how many credits it takes';
  if (!budget.allowVideoSpend) return `it takes ${credits} credits, and FLOW_ALLOW_VIDEO_SPEND is false`;
  const limit = Math.min(budget.maxCredits, maxCredits ?? Infinity);
  return credits > limit ? `it takes ${credits} credits, and no more than ${limit} are allowed` : undefined;
}

/** The last check before the click that costs credits. */
export function checkPrice(credits: number | undefined, maxCredits?: number): void {
  const problem = priceProblem(credits, maxCredits);
  if (problem) throw Object.assign(new ProviderError('CREDIT_CAP_EXCEEDED', `flow: nothing was sent, ${problem}`), { kind: 'video', charged: 'no' });
}

// ----- options ---------------------------------------------------------------------------

function oneOf(what: string, value: string | number | undefined, known: readonly (string | number)[], unit = ''): void {
  if (value === undefined || known.includes(value)) return;
  const range = known.length > 4 && typeof known[0] === 'number';
  const choices = range ? `${known[0]} 到 ${known.at(-1)}${unit}之间的整数` : namesZh(known.map(String), '或') + unit;
  throw new InvalidInputError(`Flow 的${what}应为 ${choices}，不能是 ${value}。`);
}

export function checkFlowImage(o: Pick<GenerateOptions, 'model' | 'resolution' | 'count' | 'aspectRatio' | 'referenceImages'>): void {
  oneOf('图片模型', o.model, FLOW_IMAGE_MODELS);
  oneOf('图片比例', o.aspectRatio, FLOW_IMAGE_RATIOS);
  oneOf('图片清晰度', o.resolution, IMAGE_RESOLUTIONS);
  oneOf('图片张数', o.count, RESULT_COUNTS);
  if ((o.referenceImages?.length ?? 0) > FLOW_IMAGE_REFERENCES) throw new InvalidInputError(`Flow 生成图片时最多用 ${FLOW_IMAGE_REFERENCES} 张参考图。`);
}

type VideoRequest = Omit<GenerateVideoOptions, 'prompt' | 'outputDir'>;

export function checkFlowVideo(o: VideoRequest): void {
  oneOf('视频模型', o.model, FLOW_VIDEO_MODELS);
  oneOf('视频模式', o.mode, VIDEO_MODES);
  oneOf('视频比例', o.aspectRatio, FLOW_VIDEO_RATIOS);
  oneOf('视频清晰度', o.resolution, VIDEO_RESOLUTIONS);
  oneOf('视频个数', o.count, RESULT_COUNTS);
  const veo = o.model === 'veo-3.1-lite';
  const other = ['改用 omni-flash-1.2，或不指定模型。'];
  if (veo && (o.mode === 'edit' || o.mode === 'extend')) throw new InvalidInputError('Veo 3.1 Lite 不能修改或续写视频。', other);
  if (veo && o.resolution === '360p') throw new InvalidInputError('Veo 3.1 Lite 不能生成 360p 的视频。', other);
  // Without a model, the one with more lengths can take it.
  const seconds = flowLengths(o.model, o.mode === 'ingredients' || o.mode === 'reference');
  oneOf(veo && seconds.length === 1 ? '视频时长（Veo 3.1 Lite 用参考图时）' : '视频时长', o.durationSeconds, seconds, ' 秒');
  if (o.maxCredits !== undefined && !(Number.isSafeInteger(o.maxCredits) && o.maxCredits >= 0)) throw new InvalidInputError('单次最多积分应为不小于 0 的整数。');
  if (o.projectUrl !== undefined) flowProjectUrl(o.projectUrl);
}

/** How the page has to be set up for a video. */
export interface FlowVideoPlan {
  /** What its pictures are: the first and the last one of the clip, or things that appear in it. */
  type: 'frames' | 'ingredients';
  /** The first one that the page offers for this. */
  models: readonly FlowVideoModel[];
  /** What the site makes. A larger one is made from it afterwards. */
  resolution: '360p' | '720p';
  seconds: number;
  /** `frame`: 0 for the first one of the clip, 1 for the last one. */
  files: { path: string; frame?: 0 | 1 }[];
}

export function planFlowVideo(o: VideoRequest): FlowVideoPlan {
  const { model, firstFrame, lastFrame, referenceImages = [], durationSeconds, resolution } = o;
  const mode = o.mode ?? (firstFrame || lastFrame ? 'frames' : referenceImages.length ? 'ingredients' : 't2v');
  if (mode === 'edit' || mode === 'extend') {
    throw Object.assign(new ProviderError('FEATURE_UNAVAILABLE', `flow: this version cannot ${mode} a video yet`), { kind: 'video', charged: 'no' });
  }
  const frames = mode === 'frames' || mode === 'i2v';
  const references = mode === 'ingredients' || mode === 'reference';
  if (frames && !firstFrame) throw new InvalidInputError('用图片当首尾帧时，要先有首帧。', ['加上首帧图片。只有参考图时改用 ingredients 模式。']);
  if (mode === 'i2v' && lastFrame) throw new InvalidInputError('i2v 模式只用首帧。', ['要指定尾帧时改用 frames 模式。']);
  if (references && !referenceImages.length) throw new InvalidInputError(`${mode} 模式至少要有一张参考图。`, ['加上参考图，或改用 t2v（只用文字）。']);
  if ((!frames && (firstFrame || lastFrame)) || (!references && referenceImages.length)) {
    throw new InvalidInputError(`${mode} 模式用不上这些图片。`, ['首尾帧用 frames 模式，参考图用 ingredients 模式，两种不能混用。不指定模式时会按图片自动选择。']);
  }
  // Veo asks for the same number of credits whatever is made, Omni by the second. The page has the last word on what
  // Veo can do: on some accounts only 8 seconds.
  const cheap = resolution === '360p' || (durationSeconds !== undefined && !FLOW_VIDEO_SECONDS['veo-3.1-lite'].includes(durationSeconds));
  return {
    type: frames ? 'frames' : 'ingredients',
    models: model ? [model] : cheap ? ['omni-flash-1.2'] : ['veo-3.1-lite', 'omni-flash-1.2'],
    resolution: resolution === '360p' ? '360p' : '720p',
    seconds: durationSeconds ?? FLOW_USUAL_SECONDS,
    files: frames
      ? [{ path: firstFrame!, frame: 0 }, ...(lastFrame ? [{ path: lastFrame, frame: 1 as const }] : [])]
      : referenceImages.map((path) => ({ path })),
  };
}
