/**
 * Smart routing: which platform makes the picture or video, and what happens when it cannot.
 *
 *   auto      -> DEFAULT_IMAGE_PROVIDER_ORDER (chatgpt, gemini, flow, muse); platforms in quota cooldown go last
 *   explicit  -> that platform first, the others as fallback
 *   allowFallback=false -> only the first candidate
 *   DISABLED_PROVIDERS  -> not used for pictures (runner.ts adds Flow and Muse until the user has signed in to them)
 *   DISABLED_VIDEO_PROVIDERS -> not used for videos
 *   video     -> the named platform and no other one, else DEFAULT_VIDEO_PROVIDER_ORDER (flow, muse, gemini)
 *
 * Only "this account cannot do it right now" failures switch platform (not signed in, no quota, human verification,
 * peak hours, region). Everything else (timeout, refusal, download ...) is reported as it is: the picture may already
 * exist, and a refused prompt must not be shopped around.
 *
 * A video moves on only when its platform says that nothing was paid (`charged: 'no'`), and only to platforms that take
 * no credits. The ones that take none do not say so, and keep their videos. Nobody pays twice for one wish, or without
 * having chosen it.
 *
 * No browser code here: the caller supplies `run`, so the rules are unit-tested with mocks.
 */
import { createLogger } from '../utils/logger.js';
import {
  FIRST_FOR_VIDEOS, ProviderError, PROVIDER_LABEL, VIDEO_LIMITS, type GenerateResult, type MediaKind, type ProviderErrorCode, type ProviderName,
} from './types.js';
import { cooldownLeft, cooldownMs, quotaKey, type QuotaEntry, type QuotaState, type QuotaStore } from './quota-state.js';

const log = createLogger('router');

type Env = Record<string, string | undefined>;
export type ProviderChoice = 'auto' | ProviderName;
export const DEFAULT_ORDER = ['chatgpt', 'gemini', 'flow', 'muse'] as const satisfies readonly ProviderName[];
/** What each platform can make. The user switches it on or off for each kind. */
export const MAKES: Record<ProviderName, readonly MediaKind[]> = { chatgpt: ['image'], gemini: ['image', 'video'], flow: ['image', 'video'], muse: ['image', 'video'] };
export const PROVIDER_CHOICES = ['auto', ...DEFAULT_ORDER] as const satisfies readonly ProviderChoice[];
/** "auto", and those that make videos. */
export const videoChoices = (): [ProviderChoice, ...ProviderChoice[]] => ['auto', ...providerOrder({}, 'video')];
/** Its videos take credits: one of them is made because the user has chosen this platform or its place, never as a substitute. */
export const takesCredits = (p: ProviderName): boolean => !!VIDEO_LIMITS[p]?.credits;

/** "ChatGPT、Gemini 与 Muse" */
export const namesZh = (names: readonly string[], and = '与'): string => [names.slice(0, -1).join('、'), ...names.slice(-1)].filter(Boolean).join(` ${and} `);
/** "Muse 或 Gemini": who else makes videos without taking credits. Nobody is sent to one that does by an error. */
export const freeMakersZh = (except: string, can: (p: ProviderName) => boolean = () => true): string =>
  namesZh(providerOrder({}, 'video').filter((p) => p !== except && !takesCredits(p) && can(p)).map((p) => PROVIDER_LABEL[p]), '或');

const SWITCH_ON: ReadonlySet<string> = new Set<ProviderErrorCode>([
  'AUTH_REQUIRED', 'RESTART_REQUIRED', 'QUOTA_EXCEEDED', 'CAPTCHA_REQUIRED', 'PEAK_HOURS_RESTRICTED', 'REGION_UNSUPPORTED',
]);

export interface RouteRequest {
  /** Default "image". */
  kind?: MediaKind;
  /** Default "auto". */
  provider?: ProviderChoice;
  /** Default true. */
  allowFallback?: boolean;
  /** Who cannot make what is asked for is neither chosen nor a backup. */
  cannot?: readonly ProviderName[];
}

export interface RouterDeps {
  /** Generate with one platform. Called one platform at a time. */
  run: (provider: ProviderName) => Promise<GenerateResult>;
  quota: QuotaStore;
  onProgress?: (message: string) => void;
  now?: () => number;
  env?: Env;
}

/** One failed platform. */
export interface FailedAttempt {
  provider: ProviderName;
  code: string;
  error: unknown;
  at: number;
  /** Recovery time stated by the site (QUOTA_EXCEEDED). */
  retryHint?: string;
  /** Earlier exhaustion that was still remembered when this attempt started. */
  previous?: QuotaEntry;
}

export interface RoutedResult extends GenerateResult {
  /** Platform that made the image (same as `provider`). */
  actualProvider: ProviderName;
  /** Platforms really tried, in order. */
  attemptedProviders: ProviderName[];
  /** Set when the image did not come from the first choice. */
  fallbackReason?: string;
}

export type RouteErrorCode = 'ALL_QUOTAS_EXCEEDED' | 'ALL_AUTH_REQUIRED' | 'ALL_PROVIDERS_UNAVAILABLE';

/** More than one platform failed. `cause` is set when the last one failed for a reason of its own (timeout ...). */
export class RouteError extends Error {
  constructor(
    public readonly code: RouteErrorCode | 'FALLBACK_FAILED',
    public readonly attempts: FailedAttempt[],
    public readonly kind: MediaKind = 'image',
    cause?: unknown,
  ) {
    super(attempts.map((a) => `${a.provider}: ${a.code}`).join('; '), cause === undefined ? undefined : { cause });
    this.name = 'RouteError';
  }
}

/** Platform names listed in a variable; unknown ones are ignored. */
export function platformsIn(env: Env, name: string): ProviderName[] {
  const known = DEFAULT_ORDER as readonly string[];
  const listed = (env[name] ?? '').split(/[\s,;|>]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = listed.filter((p) => !known.includes(p));
  if (bad.length) log.warn(`${name}: ignoring unknown platform(s) ${bad.join(', ')}`);
  return listed.filter((p) => known.includes(p)) as ProviderName[];
}

/** The variable (settings.ts, routeEnv) that holds the order of the user for this kind. */
export const orderVariable = (kind: MediaKind): string => (kind === 'video' ? 'DEFAULT_VIDEO_PROVIDER_ORDER' : 'DEFAULT_PROVIDER_ORDER');

/**
 * Platforms that are switched on for this kind; there may be none. Pictures: DEFAULT_PROVIDER_ORDER="gemini,chatgpt",
 * missing platforms are appended, DISABLED_PROVIDERS left out. Videos: DEFAULT_VIDEO_PROVIDER_ORDER, then
 * FIRST_FOR_VIDEOS before the others, without DISABLED_VIDEO_PROVIDERS.
 */
export function providerOrder(env: Env = process.env, kind: MediaKind = 'image'): ProviderName[] {
  const video = kind === 'video';
  const chosen = platformsIn(env, orderVariable(kind));
  const order = [...new Set([...chosen, ...(video ? FIRST_FOR_VIDEOS : []), ...DEFAULT_ORDER])].filter((p) => MAKES[p].includes(kind));
  const disabled = platformsIn(env, video ? 'DISABLED_VIDEO_PROVIDERS' : 'DISABLED_PROVIDERS');
  return order.filter((p) => !disabled.includes(p));
}

/** Platforms this request may use, first choice first (cooldown not considered). */
export function candidatesFor(req: RouteRequest, env: Env = process.env): ProviderName[] {
  const order = providerOrder(env, req.kind).filter((p) => !req.cannot?.includes(p));
  const choice = req.provider ?? 'auto';
  const list = choice === 'auto' ? order : [choice, ...order.filter((p) => p !== choice)];
  if (req.allowFallback === false) return list.slice(0, 1);
  if (req.kind !== 'video') return list;
  return choice === 'auto' && list.length && takesCredits(list[0]) ? list.filter((p, i) => !i || !takesCredits(p)) : list.slice(0, 1);
}

/** "20:31" (local time), with the date when it is not today. */
export function clockZh(at: number, now: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}`;
}

function reasonZh(a: FailedAttempt): string {
  const who = PROVIDER_LABEL[a.provider];
  if (a.code === 'QUOTA_EXCEEDED') return `${who} 当前额度已耗尽${a.retryHint ? `（页面提示${a.retryHint}恢复）` : ''}`;
  if (a.code === 'AUTH_REQUIRED') return `${who} 未登录或登录已失效`;
  if (a.code === 'RESTART_REQUIRED') return `生图工具更新后，这个客户端还没有重启，读不到 ${who} 的登录（完全退出客户端再打开即可）`;
  if (a.code === 'CAPTCHA_REQUIRED') return `${who} 出现人机验证`;
  if (a.code === 'PEAK_HOURS_RESTRICTED') return `${who} 在高峰时段不让这个账号使用`;
  if (a.code === 'REGION_UNSUPPORTED') return `${who} 在当前地区不能用`;
  return `${who} 失败（${a.code}）`;
}

function giveUp(attempts: FailedAttempt[], kind?: MediaKind): RouteError {
  const all = (code: string) => attempts.every((a) => a.code === code);
  if (all('QUOTA_EXCEEDED')) return new RouteError('ALL_QUOTAS_EXCEEDED', attempts, kind);
  if (all('AUTH_REQUIRED')) return new RouteError('ALL_AUTH_REQUIRED', attempts, kind);
  return new RouteError('ALL_PROVIDERS_UNAVAILABLE', attempts, kind);
}

/**
 * The platforms in the order in which they are tried. In an automatic choice those that ran out of quota a moment ago go
 * to the back of the line. They stay in it, so when nothing else works (or all are cooling down) they are simply tried
 * for real. `skipped`: why the usual first ones have to wait.
 */
export function lineUp(req: RouteRequest, state: QuotaState, env: Env = process.env, at = Date.now()): { candidates: ProviderName[]; skipped: string[] } {
  const candidates = candidatesFor(req, env);
  const cooldown = cooldownMs(env);
  const entry = (p: ProviderName) => state[quotaKey(p, req.kind)];
  const left = (p: ProviderName) => cooldownLeft(entry(p), at, cooldown);
  const ready = candidates.filter((p) => left(p) === 0);
  if ((req.provider ?? 'auto') !== 'auto' || !ready.length || ready.length === candidates.length) return { candidates, skipped: [] };
  const skipped = candidates.slice(0, candidates.indexOf(ready[0])).map((p) =>
    `${PROVIDER_LABEL[p]} 在 ${clockZh(Date.parse(entry(p)!.exceededAt), at)} 已达到额度上限，仍在冷却期（剩余约 ${Math.ceil(left(p) / 60_000)} 分钟）`);
  return { candidates: [...ready, ...candidates.filter((p) => !ready.includes(p))], skipped };
}

export async function routeGenerate(req: RouteRequest, deps: RouterDeps): Promise<RoutedResult> {
  const now = deps.now ?? Date.now;
  const video = req.kind === 'video';
  const say = (m: string) => {
    log.info(m);
    deps.onProgress?.(m);
  };
  const started = now();
  // One snapshot for both the routing decision and its explanation. Another process
  // may clear the entry at any time, even between consecutive synchronous reads.
  const state = deps.quota.read();
  const { candidates, skipped } = lineUp(req, state, deps.env, started);
  if (skipped.length) say(`${skipped.join('；')}，先用 ${PROVIDER_LABEL[candidates[0]]}`);

  const failed: FailedAttempt[] = [];
  for (const [i, provider] of candidates.entries()) {
    const key = quotaKey(provider, req.kind);
    let result: GenerateResult;
    try {
      result = await deps.run(provider);
    } catch (error) {
      const code = error instanceof ProviderError ? error.code : 'INTERNAL_ERROR';
      const { retryHint, charged } = Object(error) as Partial<ProviderError>;
      const attempt: FailedAttempt = { provider, code, error, at: now(), previous: state[key] };
      if (code === 'QUOTA_EXCEEDED') {
        attempt.retryHint = retryHint;
        await deps.quota.mark(key, { exceededAt: new Date(attempt.at).toISOString(), ...(retryHint ? { retryHint } : {}) });
      }
      failed.push(attempt);
      const next = candidates[i + 1];
      // Whoever may have been paid, or has perhaps begun with it, is not replaced.
      if (!SWITCH_ON.has(code) || (video && next && charged !== 'no')) {
        if (failed.length === 1) throw error;
        throw new RouteError('FALLBACK_FAILED', failed, req.kind, error);
      }
      if (next) say(`${reasonZh(attempt)}，切换到 ${PROVIDER_LABEL[next]}`);
      continue;
    }

    await deps.quota.clear(key);
    // A platform skipped for cooldown but used in the end is not a reason to mention.
    const reasons = failed.length ? failed.map(reasonZh) : skipped;
    const fallbackReason = reasons.length ? reasons.join('；') : undefined;
    const notes = [fallbackReason && `${fallbackReason}，已自动切换为 ${PROVIDER_LABEL[provider]} 完成${video ? '视频' : '生图'}`, result.notes].filter(Boolean).join('; ');
    return {
      ...result,
      durationMs: now() - started,
      notes: notes || undefined,
      actualProvider: provider,
      attemptedProviders: [...failed.map((f) => f.provider), provider],
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  if (failed.length === 1) throw failed[0].error;
  throw giveUp(failed, req.kind);
}
