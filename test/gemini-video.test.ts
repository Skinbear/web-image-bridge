/** Videos of Gemini. The pages are made up, nothing is opened: test/gemini-smoke.mjs uses a real browser. */
import './setup.js';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { BaseProvider, type GenerationWait, type ImageCandidate } from '../src/providers/base.js';
import type { NetworkImageCapture } from '../src/providers/capture.js';
import { configFor, selectorGroups, selectorsFor } from '../src/providers/config.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import { ProviderError, type MediaKind } from '../src/providers/types.js';
import { mp4 } from './media.js';

const pictures = selectorsFor('gemini');
const cfg = configFor(pictures, 'video');
const clip: ImageCandidate = { src: 'https://files.example/clip?c=1', width: 0, height: 0, complete: true, index: 0 };
const capture = { start() {}, size: 0, list: () => [] } as unknown as NetworkImageCapture;

function fakeClock(t: TestContext) {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
    now += Math.max(1, ms);
    queueMicrotask(resolve);
  });
}

it('the page for videos differs from the one for pictures only in what is stated for it', () => {
  assert.equal(configFor(pictures, 'image'), pictures);
  assert.deepEqual([pictures.url, cfg.url], ['https://gemini.google.com/image', 'https://gemini.google.com/videos']);
  assert.deepEqual([cfg.promptInput, cfg.sendButton, cfg.quotaExceededTexts], [pictures.promptInput, pictures.sendButton, pictures.quotaExceededTexts]);
  assert.ok(!pictures.pageReady && !pictures.introduction && !pictures.generatedVideo, 'nothing changes for pictures');
  const groups = new Set(selectorGroups(cfg).map(([name]) => name));
  for (const name of ['pageReady', 'introduction', 'generatedVideo', 'uploadSteps[1]', 'aspectRatioControl.openButton']) assert.ok(groups.has(name), name);
});

/** What the chat shows at a given second after sending. `again`: it has been opened once more. */
interface Moment { busy?: boolean; text?: string; clips?: ImageCandidate[] }

function chat(at: (second: number, again: boolean) => Moment, address = 'https://gemini.google.com/app/0123456789abcdef') {
  let start = 0;
  let opened = 0;
  const now = () => at((Date.now() - start) / 1000, opened > 0);
  const page = {
    isClosed: () => false, url: () => address, goto: async (to: string) => { assert.equal(to, address); opened++; },
    locator: (selector: string) => ({
      filter() { return this; }, first() { return this; }, count: async () => 0, evaluateAll: async () => [],
      isVisible: async () => cfg.busyIndicators.includes(selector) && !!now().busy,
    }),
  } as unknown as Page;
  class Gemini extends GeminiProvider {
    protected override async readInput() { return 'words'; }
    protected override async submit() { start = Date.now(); }
    protected override async collectImages() { return now().clips ?? []; }
    protected override async lastResponseText() { return now().text ?? ''; }
    async run(timeoutMs = cfg.timeouts.videoMs) {
      this.kind = 'video';
      this.cfg = cfg;
      const wait: GenerationWait = { timeoutMs, progress() {}, capture, allowNetworkFallback: true };
      const found = await this.submitAndWait(page, {} as Locator, wait);
      return { found: found.length, seconds: Math.round((Date.now() - start) / 1000) };
    }
  }
  const gemini = new Gemini();
  return { run: (timeoutMs?: number) => gemini.run(timeoutMs), opened: () => opened, seconds: () => Math.round((Date.now() - start) / 1000) };
}

describe('waiting for a video of Gemini', () => {
  it('goes on for the minutes of work, and ends with the clip', async (t) => {
    fakeClock(t);
    const c = chat((s) => (s < 146 ? { busy: true } : { text: '你的视频已准备就绪！', clips: [clip] }));
    const { found, seconds } = await c.run();
    assert.equal(found, 1);
    assert.ok(seconds >= 146 && seconds <= 156, `${seconds} s`);
    assert.equal(c.opened(), 0);
  });

  it('words that sound like a refusal do not count next to a clip', async (t) => {
    fakeClock(t);
    const c = chat((s) => (s < 100 ? { busy: true } : { text: '我是一个语言模型，在这方面帮不上忙。', clips: [clip] }));
    assert.equal((await c.run()).found, 1);
  });

  for (const text of ['身为一个语言模型，我没法提供这方面的帮助。', '我是一个文本 AI，这超出了我的能力范围。', '我是一个语言模型，在这方面帮不上忙。', "I'm a text-based AI and that is outside of my capabilities."]) {
    it(`a refusal is told with its words, far sooner than the time limit: ${text}`, async (t) => {
      fakeClock(t);
      const c = chat((s) => (s < 4 ? { busy: true } : { text }));
      await assert.rejects(c.run(), { code: 'REFUSED', reply: text });
      assert.equal(c.opened(), 1, 'the chat itself was asked, too');
      assert.ok(c.seconds() < 60, `${c.seconds()} s`);
    });
  }

  it('a question back is no refusal', async (t) => {
    fakeClock(t);
    await assert.rejects(chat((s) => (s < 4 ? { busy: true } : { text: '你想要什么风格？' })).run(), { code: 'NO_IMAGES', reply: '你想要什么风格？' });
  });

  it('a page that has lost touch is opened again: the chat knows the clip', async (t) => {
    fakeClock(t);
    const lost = chat((s, again) => (again ? { clips: [clip] } : s < 4 ? { busy: true } : { text: '我是一个语言模型，在这方面帮不上忙。' }));
    assert.equal((await lost.run()).found, 1);
    const hangs = chat((_, again) => (again ? { clips: [clip] } : { busy: true }));
    assert.equal((await hangs.run(300_000)).found, 1, 'also at the time limit');
  });

  it('a chat that is still at work when it is opened again gets the rest of the time, not more', async (t) => {
    fakeClock(t);
    const slow = chat((s, again) => (!again ? { text: '好的' } : s < 240 ? { busy: true } : { clips: [clip] }));
    assert.equal((await slow.run()).found, 1);
    const never = chat((_, again) => (again ? { busy: true } : { text: '好的' }));
    await assert.rejects(never.run(300_000), { code: 'NO_IMAGES', reply: '好的' });
    assert.ok(never.seconds() <= 325, `${never.seconds()} s`);
  });

  it('nothing is opened again before the chat has an address of its own', async (t) => {
    fakeClock(t);
    const c = chat(() => ({ busy: true }), 'https://gemini.google.com/videos');
    await assert.rejects(c.run(60_000), { code: 'TIMEOUT' });
    assert.equal(c.opened(), 0);
  });
});

describe('a page that never hears of its chat', () => {
  const HOME = cfg.url;
  const at = (id: string) => 'https://gemini.google.com/app/' + id;
  const old = ['old1', 'old2', 'old3'];
  /** What Gemini has: the list, newest first, what each chat begins with, and when its clip is there. */
  interface Site { list: (second: number) => string[]; begins: Record<string, string>; clips?: Record<string, number>; /** Shown instead of every page. */ verify?: string }

  /** `address`: what the page that has sent the words shows as its own, and when. */
  function task(site: Site, words: string, { before = old, address = () => HOME }: { before?: string[]; address?: (second: number) => string } = {}) {
    let start = 0;
    const seen: string[] = [];
    const second = () => (start ? (Date.now() - start) / 1000 : 0);
    const here = () => (!seen.length ? address(second()) : seen.at(-1) !== 'about:blank' && site.verify || seen.at(-1)!);
    const id = () => (here().startsWith(at('')) ? here().slice(at('').length) : '');
    const page = {
      isClosed: () => false, url: here, title: async () => '', emulateMedia: async () => {}, goto: async (to: string) => { seen.push(to); },
      locator: (selector: string) => ({
        filter() { return this; }, first() { return this; }, count: async () => 0,
        // A page that has lost touch looks busy for ever.
        isVisible: async () => cfg.busyIndicators.includes(selector) && (id() ? second() < (site.clips?.[id()] ?? 0) : !seen.length),
        evaluateAll: async () => (here() !== HOME ? [] : (seen.length ? ['', ...site.list(second())] : before).map(at)),
        textContent: async () => (id() ? `你说 ${site.begins[id()]}\n${site.begins[id()]}` : null),
      }),
    } as unknown as Page;
    class Gemini extends GeminiProvider {
      protected override async readInput() { return words; }
      protected override async submit() { start = Date.now(); }
      protected override async collectImages() { return second() >= (site.clips?.[id()] ?? Infinity) ? [{ ...clip, src: 'https://files.example/' + id() }] : []; }
      protected override async lastResponseText() { return ''; }
      async run(timeoutMs = 900_000) {
        this.kind = 'video';
        this.cfg = cfg;
        const found = await this.submitAndWait(page, {} as Locator, { timeoutMs, progress() {}, capture, allowNetworkFallback: true });
        return { from: found.map(({ src }) => src.split('/').at(-1)), seconds: Math.round(second()), seen };
      }
    }
    const gemini = new Gemini();
    return { run: (timeoutMs?: number) => gemini.run(timeoutMs), seen, second };
  }

  it('finds it in the list after some minutes, and waits there', async (t) => {
    fakeClock(t);
    const site: Site = { list: () => ['a1', ...old], begins: { a1: '一只猫，在 草地上。' }, clips: { a1: 800 } };
    const { from, seconds, seen } = await task(site, '一只猫，\n在草地上。').run();
    assert.deepEqual([from, seen], [['a1'], [HOME, at('a1')]]);
    assert.ok(seconds >= 800 && seconds < 815, `${seconds} s`);
    // Long finished: nobody has to wait for the end of the time.
    site.list = () => ['a2', 'a1', ...old];
    Object.assign(site, { begins: { a1: '一只猫', a2: '一只猫' }, clips: { a2: 150 } });
    assert.ok((await task(site, '一只猫').run()).seconds < 330, 'and the chat of the video before is not taken again');
  });

  it('takes no other chat, and does not stay in one', async (t) => {
    fakeClock(t);
    const site: Site = {
      // Of somebody else, on top. The same words in an old one, which has moved up into the list.
      list: () => ['b1', ...old, 'b0'], begins: { b1: '一只狗', b0: '一只鸟' }, clips: { b1: 1, b0: 1, old1: 1 },
    };
    const { run, seen, second } = task(site, '一只鸟');
    await assert.rejects(run(), { code: 'TIMEOUT' });
    assert.deepEqual([...new Set(seen)], [HOME, at('b1'), 'about:blank']);
    assert.equal(seen.at(-1), 'about:blank');
    assert.equal(seen.filter((a) => a === HOME).length, 3, 'after 5 and 10 minutes, and at the end');
    assert.ok(second() < 960, `${second()} s`);
  });

  it('a human verification in its place stays on the page, so that it can be reported', async (t) => {
    fakeClock(t);
    const { run, seen } = task({ list: () => [], begins: {}, verify: 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app/old1' }, '无');
    await assert.rejects(run(400_000), { code: 'TIMEOUT' });
    assert.deepEqual(seen, [HOME, HOME], 'after 5 minutes and at the end');
  });

  it('several with the same words get one each', async (t) => {
    fakeClock(t);
    const site: Site = { list: () => ['c3', 'c2', 'c1', ...old], begins: { c1: '批量', c2: '批量', c3: '批量' }, clips: { c1: 200, c2: 200, c3: 200 } };
    // The second one knows its address, and has long been finished when the others begin to look.
    const all = await Promise.all([task(site, '批量'), task(site, '批量', { address: (s) => (s < 60 ? HOME : at('c2')) }), task(site, '批量')].map(({ run }) => run()));
    assert.deepEqual(all.map(({ from }) => from).flat().sort(), ['c1', 'c2', 'c3']);
    assert.deepEqual(all[1].from, ['c2']);
  });

  it('is left alone while nothing could be found, and gets the chat that comes late', async (t) => {
    fakeClock(t);
    const site: Site = { list: () => ['d1', ...old], begins: { d1: '无' }, clips: { d1: 700 } };
    const patient = await task(site, '无', { before: [], address: (s) => (s < 600 ? HOME : at('d1')) }).run();
    assert.deepEqual([patient.from, patient.seen], [['d1'], []]);
    const slow: Site = { list: (s) => (s < 500 ? old : ['d2', ...old]), begins: { d2: '无' }, clips: { d2: 700 } };
    const second = await task(slow, '无').run();
    assert.deepEqual([second.from, second.seen], [['d2'], [HOME, 'about:blank', HOME, at('d2')]]);
  });
});

describe('the page for videos', () => {
  /** `ready(n, s)`: does the page have the video tool, s seconds after it was opened for the nth time? `box(s)`: its prompt box? */
  function open(kind: MediaKind, ready: (n: number, seconds: number) => boolean, box: (seconds: number) => boolean = () => true) {
    let since = 0;
    const seconds = () => (Date.now() - since) / 1000;
    const seen = { opened: [] as string[], pressed: [] as string[], watched: [] as { selector: string; close: () => Promise<void>; options: object }[] };
    const { promptInput, pageReady } = cfg;
    const page = {
      emulateMedia: async () => {}, goto: async (url: string) => { seen.opened.push(url); since = Date.now(); }, url: () => seen.opened.at(-1) ?? '', title: async () => '', isClosed: () => false,
      keyboard: { press: async (key: string) => { seen.pressed.push(key); } },
      addLocatorHandler: async (locator: { selector: string }, close: () => Promise<void>, options: object) => { seen.watched.push({ selector: locator.selector, close, options }); },
      locator: (selector: string) => ({
        selector, filter() { return this; }, first() { return this; },
        isVisible: async () => (selector === promptInput[0] && box(seconds())) || (selector === pageReady![0] && ready(seen.opened.length, seconds())),
      }),
    } as unknown as Page;
    class Opened extends GeminiProvider {
      async run() {
        this.kind = kind;
        this.cfg = configFor(this.cfg, kind);
        await this.openFresh(page);
        return this.waitForPromptOrLogin(page);
      }
    }
    return { seen, run: () => new Opened().run() };
  }

  it('has the video tool, or is opened once more; without it Gemini would answer with words, so nothing is sent', async (t) => {
    fakeClock(t);
    const quick = open('video', () => true);
    await quick.run();
    assert.deepEqual(quick.seen.opened, [cfg.url]);
    const slow = open('video', (n) => n > 1);
    await slow.run();
    assert.deepEqual(slow.seen.opened, [cfg.url, cfg.url]);
    const without = open('video', () => false);
    await assert.rejects(without.run(), { code: 'PAGE_NOT_READY' });
    assert.equal(without.seen.opened.length, 2);
  });

  it('gets the time that a slow connection needs: opened again, it would begin its downloads anew', async (t) => {
    fakeClock(t);
    const tool = open('video', (_, s) => s > 70);
    await tool.run();
    assert.equal(tool.seen.opened.length, 1);
    await open('image', () => false, (s) => s > 70).run();
  });

  it('may be covered by the introduction at any time: Escape closes it', async (t) => {
    fakeClock(t);
    const { seen, run } = open('video', () => true);
    await run();
    const [{ selector, close, options }, ...more] = seen.watched;
    assert.deepEqual([selector, options, more], [cfg.introduction!.join(','), { noWaitAfter: true }, []]);
    assert.deepEqual(seen.pressed, []);
    await close();
    assert.deepEqual(seen.pressed, ['Escape']);
  });

  it('is not used for pictures', async (t) => {
    fakeClock(t);
    const { seen, run } = open('image', () => false);
    await run();
    assert.deepEqual([seen.opened, seen.watched], [[pictures.url], []]);
  });
});

it('a menu that the introduction took away is opened once more, files that did not arrive are not sent twice', async (t) => {
  const failures: Error[] = [];
  let tries = 0;
  t.mock.method(BaseProvider.prototype as unknown as Record<'uploadReferences', () => Promise<void>>, 'uploadReferences', async () => {
    tries++;
    const e = failures.shift();
    if (e) throw e;
  });
  class Upload extends GeminiProvider {
    async run(kind: MediaKind, ...problems: Error[]) {
      this.kind = kind;
      tries = 0;
      failures.splice(0, Infinity, ...problems);
      return this.uploadReferences({ isClosed: () => false } as Page, ['a.png']).then(() => tries, () => -tries);
    }
  }
  const missed = () => new Error('locator.click: Timeout 30000ms exceeded.');
  const gemini = new Upload();
  assert.equal(await gemini.run('video', missed()), 2);
  assert.equal(await gemini.run('video', missed(), missed()), -2);
  assert.equal(await gemini.run('video', new ProviderError('UPLOAD_FAILED', 'gemini: no sign of the files')), -1);
  assert.equal(await gemini.run('image', missed()), -1, 'pictures as before');
});

describe('the file of a video', () => {
  const film = mp4();
  /** `address`: what its address gives out, one try after the other. `inside`: what the page itself gets. */
  function file(address: (Buffer | Error | number)[], inside: (Buffer | Error)[] = []) {
    const asked: string[] = [];
    let held = Buffer.alloc(0);
    const context = { request: { get: async (url: string, { headers }: { headers: Record<string, string> }) => {
      asked.push('address');
      assert.deepEqual([url, headers.Referer], [clip.src, 'https://gemini.google.com/app/1']);
      const answer = address.shift() ?? 403;
      if (answer instanceof Error) throw answer;
      return { ok: () => typeof answer !== 'number', body: async () => answer, dispose: async () => {} };
    } } } as unknown as BrowserContext;
    const page = {
      isClosed: () => false, url: () => 'https://gemini.google.com/app/1',
      evaluate: async (_: unknown, arg?: { src: string } | [number, number]) => {
        if (!arg) return undefined;
        if (Array.isArray(arg)) return held.subarray(...arg).toString('base64');
        asked.push('page');
        const answer = inside.shift() ?? new Error('HTTP 403');
        if (answer instanceof Error) throw answer;
        held = answer;
        return held.length;
      },
    } as unknown as Page;
    class Download extends GeminiProvider {
      run() {
        this.kind = 'video';
        return this.downloadImage(context, page, clip, capture, 1);
      }
    }
    return { asked, run: () => new Download().run() };
  }

  it('comes from its address', async (t) => {
    fakeClock(t);
    const f = file([film]);
    assert.deepEqual(await f.run(), film);
    assert.deepEqual(f.asked, ['address']);
  });

  it('comes from the page when its address gives out something else, in pieces when it is large', async (t) => {
    fakeClock(t);
    const large = Buffer.concat([film, Buffer.alloc(7 * 1024 * 1024, 5)]);
    const f = file([Buffer.from('<html>'.repeat(9000))], [large]);
    assert.ok((await f.run()).equals(large));
    assert.deepEqual(f.asked, ['address', 'page']);
  });

  it('is asked for a second time before the video is given up', async (t) => {
    fakeClock(t);
    const f = file([new Error('socket hang up'), film]);
    assert.deepEqual(await f.run(), film);
    assert.deepEqual(f.asked, ['address', 'page', 'address']);
    const gone = file([]);
    await assert.rejects(gone.run(), { code: 'DOWNLOAD_FAILED' });
    assert.deepEqual(gone.asked, ['address', 'page', 'address', 'page']);
  });
});
