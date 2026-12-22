/**
 * Quota / rate-limit detection for one generation: HTTP 429 on the generation endpoints, and the
 * limit messages the sites show. All wording and URL patterns live in config/selectors.json:
 *
 *   quotaExceededTexts      regexes that mean "out of quota" by themselves
 *   quotaWeakTexts          "try again later" & co: only count next to quotaContextTexts, because
 *                           ordinary errors ("Something went wrong, try again later") use them too
 *   quotaIgnoreTexts        limits that do not stop image generation (e.g. "replies will use another model")
 *   quotaExcludeAncestors   sidebar, composer, the user's own message
 *   quotaHttpPatterns       POST URLs whose 429 means the generation was rejected
 *   quotaIndicators         selectors of what only shows while the account is out of quota
 */
import type { Page, Response } from 'playwright-core';
import type { Logger } from '../utils/logger.js';
import { firstVisible } from './locators.js';
import type { MediaKind } from './types.js';

export interface QuotaConfig {
  quotaExceededTexts?: string[];
  quotaWeakTexts?: string[];
  quotaContextTexts?: string[];
  quotaIgnoreTexts?: string[];
  quotaExcludeAncestors?: string[];
  quotaHttpPatterns?: string[];
  quotaIndicators?: string[];
}

/** One place on the page whose text matches a quota pattern. */
export interface QuotaTextHit {
  /** The matched phrase. */
  match: string;
  /** Smallest block containing it. */
  text: string;
  /** The block plus its surroundings (bounded): where the recovery time usually is. */
  context: string;
}

export interface QuotaHit {
  source: 'http' | 'text';
  message: string;
  retryHint?: string;
}

// ---------------------------------------------------------------------------
// recovery time
// ---------------------------------------------------------------------------

const UNITS: [RegExp, string][] = [
  [/^(d|天|日)/i, '天'],
  [/^(h|小时|小時|个小时)/i, '小时'],
  [/^(m|分)/i, '分钟'],
  [/^(s|秒)/i, '秒'],
];
const NUM = '(?:\\d+|an?|one|半|一|两|几)';
const UNIT = '(?:days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|天|日|个?小时|分钟|分|秒钟?)(?![a-z])';
const DURATION = `${NUM}\\s*个?\\s*${UNIT}(?:\\s*(?:,|and|，|零|又|和)?\\s*(?:and\\s+)?\\d+\\s*${UNIT})*`;
const CLOCK = '\\d{1,2}[:：]\\d{2}(?:\\s*[ap]\\.?m\\.?)?|\\d{1,2}\\s*[ap]\\.?m\\.?';
const DAY_EN = '(?:today|tomorrow|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2})';
const DAY_ZH = '(?:今天|今晚|明天|后天|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日)';

/** "1 hour and 24 minutes" / "1小时24分钟" -> "1 小时 24 分钟" */
function durationZh(s: string): string {
  const parts: string[] = [];
  for (const m of s.matchAll(new RegExp(`(${NUM})\\s*个?\\s*(${UNIT})`, 'gi'))) {
    const unit = UNITS.find(([re]) => re.test(m[2]))?.[1];
    if (unit) parts.push(`${/^(an?|one|一)$/i.test(m[1]) ? '1' : m[1]} ${unit}`);
  }
  return parts.join(' ');
}

/** Seconds -> "1 小时 24 分钟" */
function secondsZh(sec: number): string {
  const min = Math.max(1, Math.ceil(sec / 60));
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return [d && `${d} 天`, h && `${h} 小时`, m && `${m} 分钟`].filter(Boolean).join(' ');
}

/** Recovery time stated in a limit message, as a short Chinese phrase; undefined when none is given. */
export function extractRetryHint(text: string): string | undefined {
  const t = text.replace(/\s+/g, ' ');
  const dur =
    new RegExp(`\\b(?:in|after|within|wait)\\s+(?:about\\s+)?(${DURATION})`, 'i').exec(t) ??
    new RegExp(`(${DURATION})\\s*(?:之?后|以后|内)`, 'i').exec(t);
  if (dur) {
    const zh = durationZh(dur[1]);
    if (zh) return `约 ${zh}后`;
  }
  const clock =
    new RegExp(`\\b(${DAY_EN},?\\s*(?:at\\s+)?(?:${CLOCK}))`, 'i').exec(t) ??
    new RegExp(`\\b(?:at|after|until|on|by)\\s+((?:${DAY_EN},?\\s*(?:at\\s+)?)?(?:${CLOCK}))`, 'i').exec(t) ??
    new RegExp(`(${DAY_ZH}?\\s*(?:凌晨|早上|上午|中午|下午|晚上)?\\s*(?:${CLOCK}))\\s*(?:之?后|以后|重置|恢复|再试|重试)`, 'i').exec(t);
  if (clock) return `${clock[1].trim().replace(/([ap]m)\.$/i, '$1')} 之后`;
  const day =
    new RegExp(`\\b(?:again|resets?|available|until|on|after)\\s+(?:on\\s+)?(${DAY_EN})`, 'i').exec(t) ??
    new RegExp(`(${DAY_ZH})[^。]{0,8}(?:再|重试|重置|恢复)`).exec(t);
  if (day) return /^tomorrow$/i.test(day[1]) ? '明天' : day[1].trim();
  return undefined;
}

/** Recovery time of a 429 response: Retry-After header, or the numbers / text in its body. */
export function retryHintFromHttp(retryAfter: string | null | undefined, body: string, now = Date.now()): string | undefined {
  const after = retryAfter?.trim() ?? '';
  const secs = /^\d+(?:\.\d+)?$/.test(after) ? Number(after) : (Date.parse(after) - now) / 1000;
  if (Number.isFinite(secs) && secs > 0) return `约 ${secondsZh(secs)}后`;
  const m = /"(?:clears_in|resets?_(?:in|after)(?:_seconds)?|retry_after(?:_seconds)?)"\s*:\s*"?(\d+(?:\.\d+)?)/i.exec(body);
  if (m && Number(m[1]) > 0) return `约 ${secondsZh(Number(m[1]))}后`;
  return extractRetryHint(body);
}

// ---------------------------------------------------------------------------
// page text
// ---------------------------------------------------------------------------

const matches = (patterns: string[] | undefined, text: string) => (patterns ?? []).some((p) => new RegExp(p, 'i').test(text));

/** Decide which text hits really mean "no quota for this request". */
export function filterQuotaHits(hits: QuotaTextHit[], cfg: QuotaConfig, prompt = ''): QuotaTextHit[] {
  const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const asked = normalize(prompt);
  return hits.filter((h) => {
    if (asked.includes(normalize(h.match))) return false; // the user's own words, echoed by the page
    if (matches(cfg.quotaIgnoreTexts, h.text)) return false;
    return matches(cfg.quotaExceededTexts, h.text) || (matches(cfg.quotaWeakTexts, h.text) && matches(cfg.quotaContextTexts, h.context));
  });
}

/** Visible blocks matching any pattern. Runs in the page; cheap when nothing matches. */
export async function scanQuotaTexts(page: Page, cfg: QuotaConfig): Promise<QuotaTextHit[]> {
  const patterns = [...(cfg.quotaExceededTexts ?? []), ...(cfg.quotaWeakTexts ?? [])];
  if (!patterns.length || page.isClosed()) return [];
  return page
    .evaluate(
      ({ patterns, exclude }: { patterns: string[]; exclude: string }) => {
        const body = document.body;
        const res = patterns.map((p) => new RegExp(p, 'i'));
        const pageText = body?.innerText ?? '';
        const active = res.filter((r) => r.test(pageText));
        if (!active.length) return [];

        // Visible text without excluded parts; blocks are separated so phrases never span two of them.
        const memo = new Map<Element, string>();
        const textOf = (el: Element): string => {
          const known = memo.get(el);
          if (known !== undefined) return known;
          let out = '';
          if (!/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|TEXTAREA)$/i.test(el.tagName) && !(exclude && el.matches(exclude))) {
            const style = getComputedStyle(el);
            if (style.display !== 'none' && style.visibility !== 'hidden') {
              el.childNodes.forEach((n) => {
                if (n.nodeType === Node.TEXT_NODE) out += n.textContent ?? '';
                else if (n.nodeType === Node.ELEMENT_NODE) out += textOf(n as Element);
              });
              if (style.display !== 'inline' && style.display !== 'contents') out = `\n${out}\n`;
            }
          }
          memo.set(el, out);
          return out;
        };

        const tidy = (s: string) => s.replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
        const hits = new Map<Element, { match: string; text: string; context: string }>();
        const visit = (el: Element, r: RegExp): void => {
          const inner = Array.from(el.children).filter((c) => r.test(textOf(c)));
          if (inner.length) return inner.forEach((c) => visit(c, r));
          if (hits.has(el)) return;
          let block: Element = el;
          while (block.parentElement && getComputedStyle(block).display === 'inline') block = block.parentElement;
          let around: Element = block;
          while (around.parentElement && textOf(around.parentElement).length <= 400) around = around.parentElement;
          hits.set(el, { match: (r.exec(textOf(el)) ?? [''])[0], text: tidy(textOf(block)).slice(0, 400), context: tidy(textOf(around)).slice(0, 600) });
        };
        for (const r of active) if (r.test(textOf(body))) visit(body, r);
        return [...hits.values()].slice(0, 10);
      },
      { patterns, exclude: (cfg.quotaExcludeAncestors ?? []).join(',') },
    )
    .catch(() => []); // navigating
}

// ---------------------------------------------------------------------------
// watcher
// ---------------------------------------------------------------------------

/** A limit message must stay this long while the site still looks busy (it may be about to deliver). */
const BUSY_CONFIRM_MS = 5000;

/** Limits that are on the page before anything was sent count when they are about what is to be made. */
const ABOUT: Record<MediaKind, RegExp> = { image: /图|image|picture/i, video: /视频|video/i };

interface HttpLimit {
  message: string;
  retryHint?: string;
  body: Promise<void>;
}

export class QuotaWatcher {
  private http?: HttpLimit;
  private baseline = new Set<string>();
  private pending?: { text: string; since: number };
  private listener?: (r: Response) => void;

  constructor(
    private readonly page: Page,
    private readonly cfg: QuotaConfig,
    private readonly prompt: string,
    private readonly log: Logger,
    private readonly kind: MediaKind = 'image',
  ) {}

  start(): void {
    if (this.listener) return;
    const patterns = (this.cfg.quotaHttpPatterns ?? []).map((p) => new RegExp(p, 'i'));
    this.listener = (res) => {
      if (res.status() !== 429 || this.http) return;
      const where = `${res.request().method()} ${res.url().split('?')[0].slice(0, 120)}`;
      // Polling / telemetry endpoints are throttled on their own; only a rejected generation counts.
      if (res.request().method() !== 'POST' || !patterns.some((p) => p.test(res.url()))) {
        this.log.debug(`HTTP 429 ignored: ${where}`);
        return;
      }
      this.log.warn(`HTTP 429: ${where}`);
      const hit: HttpLimit = { message: `HTTP 429 from ${where}`, body: Promise.resolve() };
      hit.body = Promise.all([res.headerValue('retry-after').catch(() => null), res.text().catch(() => '')]).then(([after, body]) => {
        hit.retryHint = retryHintFromHttp(after, body.slice(0, 4000));
      });
      this.http = hit;
    };
    this.page.on('response', this.listener);
  }

  stop(): void {
    if (this.listener) this.page.off('response', this.listener);
    this.listener = undefined;
  }

  private async texts(): Promise<QuotaTextHit[]> {
    return filterQuotaHits(await scanQuotaTexts(this.page, this.cfg), this.cfg, this.prompt);
  }

  private static toHit(h: QuotaTextHit): QuotaHit {
    return { source: 'text', message: h.text.replace(/\s+/g, ' ').slice(0, 300), retryHint: extractRetryHint(h.text) ?? extractRetryHint(h.context) };
  }

  /**
   * Before submitting: a banner about images ends the task right away. Other limits already
   * on the page (often about chat) cannot explain a later timeout or failed upload.
   */
  async before(): Promise<QuotaHit | null> {
    const sign = await this.sign();
    if (sign) return sign;
    const hits = await this.texts();
    const about = hits.find((h) => ABOUT[this.kind].test(h.text));
    if (about) return QuotaWatcher.toHit(about);
    this.baseline = new Set(hits.map((h) => h.text));
    return null;
  }

  /** The site itself says that the account is out of quota. */
  private async sign(): Promise<QuotaHit | null> {
    if (!this.cfg.quotaIndicators?.length || this.page.isClosed()) return null;
    const found = await firstVisible(this.page, this.cfg.quotaIndicators, 0);
    if (!found) return null;
    const message = (await found.innerText({ timeout: 1000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    return { source: 'text', message: message || 'out of usage', retryHint: extractRetryHint(message) };
  }

  private async freshText(): Promise<QuotaTextHit | undefined> {
    return (await this.texts()).find((h) => !this.baseline.has(h.text));
  }

  /** After a failure: whether a limit was the reason. */
  async explain(): Promise<QuotaHit | null> {
    return await this.sign() ?? this.check();
  }

  /** While waiting for the result. The site's sign is not enough here: the last result may be on its way. */
  async check(busy = false): Promise<QuotaHit | null> {
    if (this.http) return this.httpHit(this.http);
    const fresh = await this.freshText();
    if (!fresh) {
      this.pending = undefined;
      return null;
    }
    const now = Date.now();
    if (this.pending?.text !== fresh.text) this.pending = { text: fresh.text, since: now };
    return !busy || now - this.pending.since >= BUSY_CONFIRM_MS ? QuotaWatcher.toHit(fresh) : null;
  }

  private async httpHit(http: HttpLimit): Promise<QuotaHit> {
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500); });
    await Promise.race([http.body, grace]);
    let retryHint = http.retryHint;
    if (!retryHint) {
      // The page usually words the recovery time a moment later.
      await grace;
      const t = await this.freshText();
      retryHint = http.retryHint ?? (t && QuotaWatcher.toHit(t).retryHint);
    }
    clearTimeout(timer);
    return { source: 'http', message: http.message, retryHint };
  }
}
