import './setup.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalUserAgent, satisfies, visibilityArgs, visibilityForProvider, visibilityForTask } from '../src/browser/visibility.js';
import { loadSelectors } from '../src/providers/base.js';
import { extractRetryHint, filterQuotaHits, retryHintFromHttp, type QuotaTextHit } from '../src/providers/quota.js';

/** What scanQuotaTexts() would report for a page whose only text is `text`. */
function isQuota(provider: 'chatgpt' | 'gemini', text: string, prompt = 'a cat'): boolean {
  const cfg = loadSelectors()[provider];
  const hits: QuotaTextHit[] = [...(cfg.quotaExceededTexts ?? []), ...(cfg.quotaWeakTexts ?? [])].flatMap((p) => {
    const m = new RegExp(p, 'i').exec(text);
    return m ? [{ match: m[0], text, context: text }] : [];
  });
  return filterQuotaHits(hits, cfg, prompt).length > 0;
}

describe('quota wording (config/selectors.json)', () => {
  const both = [
    "You've reached your image creation limit. Try again in 3 hours.",
    "You've reached your limit. Try again later.",
    'You have reached the maximum number of images for today',
    'The limit resets tomorrow',
    '你已达到图片生成上限，请在 2 小时后重试。',
    '已达到今日上限，请稍后再试',
    '今天的生图次数已用完',
    '图像生成上限将在 18:30 重置',
  ];
  for (const text of both) {
    it(`both: ${text}`, () => {
      assert.ok(isQuota('chatgpt', text));
      assert.ok(isQuota('gemini', text));
    });
  }
  for (const text of [
    "You've hit the Plus plan limit for image generations requests. You can create more images when the limit resets in 1 hour and 24 minutes.",
    'Too many requests',
    '请求过于频繁，请稍后再试',
  ])
    it(`chatgpt: ${text}`, () => assert.ok(isQuota('chatgpt', text)));
  for (const text of ["I can't generate more images for you today", '我今天无法为你生成更多图片了，请明天再试', '你的配额已用完', '配额将于明天恢复'])
    it(`gemini: ${text}`, () => assert.ok(isQuota('gemini', text)));

  for (const text of [
    'Something went wrong. Please try again later.',
    '出了点问题，请稍后再试',
    '升级到 Ultra，获享更高的用量限额',
    "You've reached the GPT-6 limit. Responses will use another model until it resets.",
    '你即将达到上限',
    '描述你的图片',
  ])
    it(`not quota: ${text}`, () => {
      assert.ok(!isQuota('chatgpt', text));
      assert.ok(!isQuota('gemini', text));
    });

  it("the user's own prompt, echoed by the page, is not quota", () => {
    const prompt = '一张写着“已达到上限”的路牌';
    assert.ok(!isQuota('chatgpt', prompt, prompt));
  });
});

describe('recovery time', () => {
  const cases: [string, string | undefined][] = [
    ['the limit resets in 1 hour and 24 minutes.', '约 1 小时 24 分钟后'],
    ['Try again in an hour', '约 1 小时后'],
    ['Please wait 45 minutes', '约 45 分钟后'],
    ['请在 2 小时后重试', '约 2 小时后'],
    ['请 3小时20分钟后再试', '约 3 小时 20 分钟后'],
    ['Try again after 6:30 PM.', '6:30 PM 之后'],
    ['图像生成上限将在 18:30 重置', '18:30 之后'],
    ['Your limit resets tomorrow at 3:00 AM', 'tomorrow at 3:00 AM 之后'],
    ['Try again tomorrow.', '明天'],
    ['请明天再试', '明天'],
    ['Please try again later.', undefined],
    ['达到上限', undefined],
  ];
  for (const [text, want] of cases) it(`${text} -> ${want}`, () => assert.equal(extractRetryHint(text), want));

  it('from a 429 response', () => {
    assert.equal(retryHintFromHttp('90', ''), '约 2 分钟后');
    assert.equal(retryHintFromHttp(null, '{"detail":{"code":"cap","clears_in":5040}}'), '约 1 小时 24 分钟后');
    assert.equal(retryHintFromHttp(null, '{"detail":"Too many requests, try again in 10 minutes"}'), '约 10 分钟后');
    assert.equal(retryHintFromHttp(null, ''), undefined);
  });
});

describe('browser visibility', () => {
  it('is headless by default and configurable per platform', () => {
    assert.equal(visibilityForProvider('chatgpt', {}), 'headless');
    assert.equal(visibilityForProvider('chatgpt', { SHOW_BROWSER: '0' }), 'headless');
    assert.equal(visibilityForProvider('gemini', { BROWSER_VISIBILITY: 'offscreen' }), 'offscreen');
    const env = { CHATGPT_VISIBILITY: 'offscreen' };
    assert.equal(visibilityForProvider('gemini', env), 'headless');
    assert.equal(visibilityForTask(['gemini'], env), 'headless');
    assert.equal(visibilityForTask(['chatgpt', 'gemini'], env), 'offscreen', 'one browser serves both');
    assert.equal(visibilityForProvider('chatgpt', { ...env, SHOW_BROWSER: '1' }), 'visible');
  });

  it('a silent task never settles for a visible browser', () => {
    assert.ok(satisfies('offscreen', 'headless'));
    assert.ok(!satisfies('visible', 'headless'));
    assert.ok(!satisfies('headless', 'offscreen'));
    assert.ok(satisfies('visible', undefined));
  });

  it('headless looks like the normal browser', () => {
    const ua = normalUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
      'Edg/159.0.4402.72',
    );
    assert.equal(ua, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0');
    assert.ok(visibilityArgs('headless', ua).includes(`--user-agent=${ua}`));
    assert.ok(visibilityArgs('offscreen').includes('--window-position=-32000,-32000'));
  });
});
