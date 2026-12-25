/**
 * Smart routing: which platform makes the image, and what happens when it cannot.
 *
 *   auto      -> DEFAULT_PROVIDER_ORDER (chatgpt, gemini, muse); platforms in quota cooldown go last
 *   explicit  -> that platform first, the others as fallback
 *   allowFallback=false -> only the first candidate
 *   DISABLED_PROVIDERS  -> not used for pictures (runner.ts adds Muse until the user has signed in to it)
 *   DISABLED_VIDEO_PROVIDERS -> not used for videos
 *   video     -> the named platform, or the first that makes videos and is switched on: DEFAULT_VIDEO_PROVIDER_ORDER,
 *                then Muse for who has signed in to it, then Gemini. Never another one
 *
 * Only "this account cannot do it right now" failures switch platform (not signed in, no quota,
 * human verification). Everything else (timeout, refusal, download ...) is reported as it is: the
 * image may already exist, and a refused prompt must not be shopped around.
 *
 * No browser code here: the caller supplies `run`, so the rules are unit-tested with mocks.
 */
import { createLogger } from '../utils/logger.js';
import { FIRST_FOR_VIDEOS, ProviderError, PROVIDER_LABEL, type GenerateResult, type MediaKind, type ProviderErrorCode, type ProviderName } from './types.js';
import { cooldownLeft, cooldownMs, type QuotaEntry, type QuotaStore } from './quota-state.js';

const log = createLogger('router');

export type ProviderChoice = 'auto' | ProviderName;
export const DEFAULT_ORDER = ['chatgpt', 'gemini', 'muse'] as const satisfies readonly ProviderName[];
export const PROVIDER_CHOICES = ['auto', ...DEFAULT_ORDER] as const;
/** "auto", and those that make videos. */
export const videoChoices = (): [ProviderChoice, ...ProviderChoice[]] => ['auto', ...providerOrder({}, 'video')];
/** What each platform can make. The user switches it on or off for each kind. */
export const MAKES: Record<ProviderName, readonly MediaKind[]> = { chatgpt: ['image'], gemini: ['image', 'video'], muse: ['image', 'video'] };

/** "ChatGPT、Gemini 与 Muse" */
export const namesZh = (names: readonly string[], and = '与'): string => [names.slice(0, -1).join('、'), ...names.slice(-1)].filter(Boolean).join(` ${and} `);
/** "Muse 或 Gemini": who makes this kind, apart from one. */
export const makersZh = (kind: MediaKind, except?: string): string =>
  namesZh(providerOrder({}, kind).filter((p) => p !== except).map((p) => PROVIDER_LABEL[p]), '或');

const SWITCH_ON: ReadonlySet<string> = new Set<ProviderErrorCode>(['AUTH_REQUIRED', 'RESTART_REQUIRED', 'QUOTA_EXCEEDED', 'CAPTCHA_REQUIRED']);

export interface RouteRequest {
  /** Default "image". */
  kind?: MediaKind;
  /** Default "auto". */
  provider?: ProviderChoice;
  /** Default true. */
  allowFallback?: boolean;
}

export interface RouterDeps {
  /** Generate with one platform. Called one platform at a time, always in the same browser session. */
  run: (provider: ProviderName) => Promise<GenerateResult>;
  quota: QuotaStore;
  onProgress?: (message: string) => void;
  now?: () => number;
  env?: Record<string, string | undefined>;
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
    cause?: unknown,
  ) {
    super(attempts.map((a) => `${a.provider}: ${a.code}`).join('; '), cause === undefined ? undefined : { cause });
    this.name = 'RouteError';
  }
}

/** Platform names listed in a variable; unknown ones are ignored. */
function platformsIn(env: Record<string, string | undefined>, name: string): ProviderName[] {
  const known = DEFAULT_ORDER as readonly string[];
  const listed = (env[name] ?? '').split(/[\s,;|>]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = listed.filter((p) => !known.includes(p));
  if (bad.length) log.warn(`${name}: ignoring unknown platform(s) ${bad.join(', ')}`);
  return listed.filter((p) => known.includes(p)) as ProviderName[];
}

/**
 * Platforms that are switched on for this kind; there may be none. Pictures: DEFAULT_PROVIDER_ORDER="gemini,chatgpt",
 * missing platforms are appended, DISABLED_PROVIDERS left out. Videos: DEFAULT_VIDEO_PROVIDER_ORDER, then Muse before
 * the others, without DISABLED_VIDEO_PROVIDERS.
 */
export function providerOrder(env: Record<string, string | undefined> = process.env, kind: MediaKind = 'image'): ProviderName[] {
  const video = kind === 'video';
  const chosen = platformsIn(env, video ? 'DEFAULT_VIDEO_PROVIDER_ORDER' : 'DEFAULT_PROVIDER_ORDER');
  const order = [...new Set([...chosen, ...(video ? [FIRST_FOR_VIDEOS] : []), ...DEFAULT_ORDER])].filter((p) => MAKES[p].includes(kind));
  const disabled = platformsIn(env, video ? 'DISABLED_VIDEO_PROVIDERS' : 'DISABLED_PROVIDERS');
  return order.filter((p) => !disabled.includes(p));
}

/** Platforms this request may use, first choice first (cooldown not considered). */
export function candidatesFor(req: RouteRequest, env: Record<string, string | undefined> = process.env): ProviderName[] {
  const order = providerOrder(env, req.kind);
  const choice = req.provider ?? 'auto';
  const list = choice === 'auto' ? order : [choice, ...order.filter((p) => p !== choice)];
  return req.allowFallback === false || req.kind === 'video' ? list.slice(0, 1) : list;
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
  return `${who} 失败（${a.code}）`;
}

function giveUp(attempts: FailedAttempt[]): RouteError {
  const all = (code: string) => attempts.every((a) => a.code === code);
  if (all('QUOTA_EXCEEDED')) return new RouteError('ALL_QUOTAS_EXCEEDED', attempts);
  if (all('AUTH_REQUIRED')) return new RouteError('ALL_AUTH_REQUIRED', attempts);
  return new RouteError('ALL_PROVIDERS_UNAVAILABLE', attempts);
}

export async function routeGenerate(req: RouteRequest, deps: RouterDeps): Promise<RoutedResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const say = (m: string) => {
    log.info(m);
    deps.onProgress?.(m);
  };
  const started = now();
  // One snapshot for both the routing decision and its explanation. Another process
  // may clear the entry at any time, even between consecutive synchronous reads.
  const state = deps.quota.read();
  let candidates = candidatesFor(req, env);

  // Auto mode: platforms that ran out of quota a moment ago go to the back of the line. They stay
  // in it, so when nothing else works (or all are cooling down) they are simply tried for real.
  const skipped: string[] = [];
  if ((req.provider ?? 'auto') === 'auto' && candidates.length > 1) {
    const cooldown = cooldownMs(env);
    const left = (p: ProviderName) => cooldownLeft(state[p], started, cooldown);
    const ready = candidates.filter((p) => left(p) === 0);
    if (ready.length && ready.length < candidates.length) {
      for (const p of candidates.slice(0, candidates.indexOf(ready[0]))) {
        const at = clockZh(Date.parse(state[p]!.exceededAt), started);
        skipped.push(`${PROVIDER_LABEL[p]} 在 ${at} 已达到额度上限，仍在冷却期（剩余约 ${Math.ceil(left(p) / 60_000)} 分钟）`);
      }
      candidates = [...ready, ...candidates.filter((p) => !ready.includes(p))];
      if (skipped.length) say(`${skipped.join('；')}，先用 ${PROVIDER_LABEL[candidates[0]]}`);
    }
  }

  const failed: FailedAttempt[] = [];
  for (const [i, provider] of candidates.entries()) {
    const previous = state[provider];
    let result: GenerateResult;
    try {
      result = await deps.run(provider);
    } catch (error) {
      const code = error instanceof ProviderError ? error.code : 'INTERNAL_ERROR';
      const attempt: FailedAttempt = { provider, code, error, at: now(), previous };
      if (error instanceof ProviderError && code === 'QUOTA_EXCEEDED') {
        attempt.retryHint = error.retryHint;
        // A limit on videos says nothing about pictures.
        if (req.kind !== 'video') await deps.quota.mark(provider, { exceededAt: new Date(attempt.at).toISOString(), ...(error.retryHint ? { retryHint: error.retryHint } : {}) });
      }
      failed.push(attempt);
      if (!SWITCH_ON.has(code)) {
        if (failed.length === 1) throw error;
        throw new RouteError('FALLBACK_FAILED', failed, error);
      }
      const next = candidates[i + 1];
      if (next) say(`${reasonZh(attempt)}，切换到 ${PROVIDER_LABEL[next]}`);
      continue;
    }

    if (req.kind !== 'video') await deps.quota.clear(provider);
    // A platform skipped for cooldown but used in the end is not a reason to mention.
    const reasons = failed.length ? failed.map(reasonZh) : skipped;
    const fallbackReason = reasons.length ? reasons.join('；') : undefined;
    const notes = [fallbackReason && `${fallbackReason}，已自动切换为 ${PROVIDER_LABEL[provider]} 完成生图`, result.notes].filter(Boolean).join('; ');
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
  throw giveUp(failed);
}
