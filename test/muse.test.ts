import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it, type TestContext } from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { describeError } from '../src/errors.js';
import type { GenerationWait, ImageCandidate } from '../src/providers/base.js';
import { selectorGroups, selectorsFor } from '../src/providers/config.js';
import { MuseProvider } from '../src/providers/muse.js';
import { QuotaWatcher } from '../src/providers/quota.js';
import type { GenerateOptions, MediaKind } from '../src/providers/types.js';
import { InvalidInputError } from '../src/utils/input.js';
import { createLogger } from '../src/utils/logger.js';
import { mp4 } from './media.js';

const cfg = selectorsFor('muse');
const card = (n: number, complete = true): ImageCandidate => ({ src: `message#${n}`, width: 300, height: 170, complete, index: n });

function fakeClock(t: TestContext) {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
    now += Math.max(1, ms);
    queueMicrotask(resolve);
  });
}

/** What the page shows at a given second after sending. */
interface Moment {
  closed?: boolean;
  /** The answer is being written, with a stop button. */
  writing?: boolean;
  /** The sign next to the avatar. Neither: Muse works on something. */
  sign?: 'idle' | 'used up';
  text?: string;
  cards?: ImageCandidate[];
}

function scenario(kind: MediaKind, at: (second: number) => Moment) {
  let start = 0;
  const now = () => at((Date.now() - start) / 1000);
  const shows = (selector: string) => {
    const m = now();
    if (cfg.busyIndicators.includes(selector)) return !!m.writing;
    if (cfg.quotaIndicators!.includes(selector)) return m.sign === 'used up';
    return cfg.idleIndicators!.includes(selector) && m.sign === 'idle';
  };
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => !!now().closed,
    evaluate: async () => [],
    locator: (selector: string) => ({
      filter() { return this; }, first() { return this; },
      isVisible: async () => shows(selector), innerText: async () => '已用完使用额度',
    }),
  }) as unknown as Page;
  class Muse extends MuseProvider {
    protected override async submit() { start = Date.now(); }
    protected override async collectImages() { return now().cards ?? []; }
    protected override async lastResponseText() { return now().text ?? ''; }
    async run(timeoutMs = kind === 'video' ? cfg.timeouts.videoMs! : cfg.timeouts.generateMs) {
      this.kind = kind;
      const cards = await this.submitAndWait(page, {} as Locator, { timeoutMs, progress: () => {} } as unknown as GenerationWait);
      return { cards: cards.length, seconds: Math.round((Date.now() - start) / 1000) };
    }
  }
  return new Muse();
}

describe('waiting for Muse', () => {
  it('stops polling a closed video page without waiting out the video timeout', async (t) => {
    fakeClock(t);
    await assert.rejects(scenario('video', (s) => ({ closed: s >= 3 })).run(), { code: 'NO_IMAGES' });
    assert.ok(Date.now() < 110_000);
  });

  it('goes on through the silent minutes between "I will send it here" and the finished clip', async (t) => {
    fakeClock(t);
    const muse = scenario('video', (s) => (s < 3 ? {} : s < 10 ? { writing: true } : s < 95 ? { text: '好的，做好了发给你。' } : { text: '做好了', cards: [card(0)] }));
    const { cards, seconds } = await muse.run();
    assert.equal(cards, 1);
    assert.ok(seconds >= 95 && seconds <= 100, `${seconds} s`);
  });

  it('takes no short pause for the end', async (t) => {
    fakeClock(t);
    // Between two steps Muse looks idle for a moment.
    const muse = scenario('image', (s) => (s < 8 ? { writing: true, text: '我来画。' } : s < 18 ? { sign: 'idle', text: '我来画。' } : s < 40 ? { text: '我来画。' } : { cards: [card(0)] }));
    assert.deepEqual((await muse.run()).cards, 1);
  });

  it('waits for the last of several pictures, but not for ever for one that hangs', async (t) => {
    fakeClock(t);
    const several = scenario('image', (s) => ({ writing: s < 14, cards: s < 10 ? [] : s < 13 ? [card(0)] : [card(0), card(1)] }));
    assert.equal((await several.run()).cards, 2);
    const hangs = await scenario('image', (s) => ({ writing: true, cards: s < 10 ? [] : [card(0, false)] })).run();
    assert.ok(hangs.cards === 1 && hangs.seconds < 25, `${hangs.seconds} s`);
  });

  it('an answer without a file ends the wait: a question, or a refusal', async (t) => {
    fakeClock(t);
    const answers = (text: string) => scenario('image', (s) => (s < 6 ? { writing: true } : { sign: 'idle', text }));
    await assert.rejects(answers('你想要什么风格？').run(), { code: 'NO_IMAGES', reply: '你想要什么风格？' });
    await assert.rejects(answers('抱歉，这张图我不能帮你画。').run(), { code: 'REFUSED' });
    assert.ok(Date.now() < 100_000 + 2 * 40_000, 'far sooner than the time limit');
  });

  it('gives up at the time limit with the last words, and still takes a file that came at that moment', async (t) => {
    fakeClock(t);
    await assert.rejects(scenario('video', () => ({ text: '还在做，请稍等。' })).run(30_000), { code: 'TIMEOUT', reply: '还在做，请稍等。' });
    assert.equal((await scenario('video', (s) => ({ cards: s < 29.9 ? [] : [card(0)] })).run(30_000)).cards, 1);
  });

  it('a clip ordered with the last of the quota is still waited for', async (t) => {
    fakeClock(t);
    const last = scenario('video', (s) => (s < 8 ? { writing: true } : s < 100 ? { sign: 'used up', text: '马上好。' } : { sign: 'used up', cards: [card(0)] }));
    assert.equal((await last.run()).cards, 1);
    // Nothing was accepted: no reason to wait.
    const start = Date.now();
    await assert.rejects(scenario('video', () => ({ sign: 'used up' })).run(), { code: 'NO_IMAGES' });
    assert.ok(Date.now() - start < 8000);
  });
});

describe('quota of Muse', () => {
  const page = (sign: boolean, text = '') => Object.assign(new EventEmitter(), {
    isClosed: () => false,
    evaluate: async () => (text ? [{ match: text, text, context: text }] : []),
    locator: () => ({ filter() { return this; }, first() { return this; }, isVisible: async () => sign, innerText: async () => '已用完使用额度' }),
  }) as unknown as Page;
  const watch = (p: Page, kind: MediaKind = 'image') => new QuotaWatcher(p, cfg, 'a boat', createLogger('muse-quota'), kind);

  it('its sign ends a request that was not sent, not one that is being worked on', async () => {
    assert.match((await watch(page(true)).before())!.message, /已用完使用额度/);
    assert.equal(await watch(page(true)).check(), null);
    assert.ok(await watch(page(true)).explain(), 'after a failure it is the reason');
    assert.equal(await watch(page(false)).before(), null);
  });

  it('a limit on videos does not stop a picture, and the other way round', async () => {
    const videos = '今天的视频生成次数已用完，明天再试';
    assert.equal((await watch(page(false, videos), 'video').before())?.retryHint, '明天');
    assert.equal(await watch(page(false, videos), 'image').before(), null);
    assert.equal(await watch(page(false, '图片生成次数已用完'), 'video').before(), null);
  });

  for (const text of ["You've reached your limit for videos today.", 'You are out of video credits', '你今天的使用额度已用完', '已达到今日视频生成上限']) {
    it(`quota: ${text}`, async () => assert.ok(await watch(page(false, text), 'video').check()));
  }
  for (const text of ['出了点问题，请稍后再试', '消息不能超过 32000 个字符的上限', "You're approaching your usage limit"]) {
    it(`not quota: ${text}`, async () => assert.equal(await watch(page(false, text), 'video').check(), null));
  }
});

it('the prompt goes out word for word; what the website has no control for follows in one line', () => {
  class Prompts extends MuseProvider {
    build(kind: MediaKind, more: Partial<GenerateOptions> = {}) {
      this.kind = kind;
      return this.buildPrompt({ prompt: ' 红色纸船漂过湖面 ', outputDir: '', ...more });
    }
  }
  const p = new Prompts();
  const image = p.build('image');
  assert.match(image, /^红色纸船漂过湖面\n\n（[^\n]*生成 1 张图片[^\n]*）$/);
  assert.doesNotMatch(image, /[{}]|时长|画面比例|随附/);
  const video = p.build('video', { durationSec: 6, aspectRatio: '9:16', referenceImages: ['a.png'] });
  assert.match(video, /^红色纸船漂过湖面\n\n（[^\n]*随附的文件生成 1 段视频[^\n]*时长：6 秒。画面比例：9:16。）$/);
  assert.doesNotMatch(p.build('image', { durationSec: 6 }), /时长/);
});

it('a model that was chosen for another platform is ignored; one that is asked of Muse is an error', async () => {
  class Models extends MuseProvider {
    select(requireSelection: boolean) { return this.selectModel({} as Page, {} as Locator, { prompt: 'a', outputDir: '', mode: 'thinking' }, { requireSelection }); }
  }
  assert.match((await new Models().select(false)).join(), /ignored/);
  await assert.rejects(new Models().select(true), InvalidInputError);
  assert.deepEqual(await new Models().listModels(), []);
});

it('download: the menu, then the viewer, each twice; a wrong file never counts', async (t) => {
  fakeClock(t);
  const film = mp4();
  const tried: string[] = [];
  class Download extends MuseProvider {
    constructor(kind: MediaKind, private readonly files: (Buffer | null | Error)[]) {
      super();
      this.kind = kind;
      for (const way of ['fromMenu', 'fromViewer']) {
        Object.assign(this, { [way]: async () => {
          tried.push(way);
          const file = this.files.shift() ?? null;
          if (file instanceof Error) throw file;
          return file;
        } });
      }
    }
    run() {
      const page = { locator: () => ({ nth: () => ({}) }), keyboard: { press: async () => {} }, isClosed: () => false } as unknown as Page;
      return this.downloadImage({} as BrowserContext, page, card(0));
    }
  }
  assert.equal(await new Download('video', [new Error('no menu'), Buffer.from('<html>'.repeat(9000)), film]).run(), film);
  assert.deepEqual(tried, ['fromMenu', 'fromViewer', 'fromMenu']);
  tried.length = 0;
  // The still of a clip is not the clip.
  const still = Buffer.alloc(30_000);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(still);
  await assert.rejects(new Download('video', [still, still, still, still]).run(), { code: 'DOWNLOAD_FAILED' });
  assert.equal(tried.length, 4);
  assert.equal(await new Download('image', [still]).run(), still);
});

it('what the page says is shown only when it holds nothing of the user', async (t) => {
  fakeClock(t);
  async function say(privateParts: number) {
    const page = {
      goto: async () => {}, url: () => cfg.url, title: async () => '', isClosed: () => false, keyboard: { press: async () => {} },
      locator: (selector: string) => ({
        filter() { return this; }, first() { return this; }, isVisible: async () => false,
        count: async () => privateParts, allInnerTexts: async () => [selector === 'body' ? 'Muse isn’t available\nin your country yet' : ''],
      }),
    } as unknown as Page;
    class Opened extends MuseProvider {
      open() { return this.waitForPromptOrLogin(page); }
    }
    return new Opened().open().then(() => assert.fail('there is no prompt box'), (e) => describeError(e));
  }
  assert.match((await say(0)).reason, /页面上写着：「Muse isn’t available in your country yet」/);
  assert.doesNotMatch((await say(2)).reason, /country/);
});

it('inspect covers the controls that only Muse has', () => {
  const groups = new Set(selectorGroups(cfg).map(([name]) => name));
  for (const name of ['generatedVideo', 'viewerMedia', 'idleIndicators', 'quotaIndicators', 'pageReady', 'downloadSteps[0]']) assert.ok(groups.has(name), name);
  assert.ok(!groups.has('taskPrompt'));
});
