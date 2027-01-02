/** Behind a proxy that drops connections. The pages are made up, nothing is opened: the smoke tests of the channels use a real browser. */
import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { describeError } from '../src/errors.js';
import type { BaseProvider } from '../src/providers/base.js';
import { ChatGPTProvider } from '../src/providers/chatgpt.js';
import { selectorsFor } from '../src/providers/config.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import { loadPage } from '../src/providers/locators.js';
import { MuseProvider } from '../src/providers/muse.js';
import type { MediaKind } from '../src/providers/types.js';
import { createLogger } from '../src/utils/logger.js';
import { mp4 } from './media.js';

function fakeClock(t: TestContext) {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
    now += Math.max(1, ms);
    queueMicrotask(resolve);
  });
}

/** As Playwright reports it. */
const dropped = (code = 'CONNECTION_CLOSED', url = 'https://site.example/') =>
  new Error(`page.goto: net::ERR_${code} at ${url}\nCall log:\n  - navigating to "${url}", waiting until "domcontentloaded"`);

describe('a page that does not load', () => {
  const url = 'https://site.example/chat';
  const about = { name: 'gemini', log: createLogger('test'), timeouts: { navigationMs: 60_000, pauseMs: 350 } };

  /** Its loads end with these problems, one after the other. Then it works. */
  function site(...problems: Error[]) {
    const loads: { url: string; at: number; timeout?: number; /** What the page showed until then. */ after: string }[] = [];
    /** Called when the page leaves its error page. */
    const on = { leave: () => {} };
    let shown = 'nothing';
    let closed = false;
    const page = Object.assign(new EventEmitter(), {
      isClosed: () => closed,
      goto: async (to: string, options?: { timeout: number }) => {
        if (to === 'about:blank') on.leave();
        if (closed) throw new Error('page.goto: Target page, context or browser has been closed');
        const problem = to === 'about:blank' ? undefined : problems.shift();
        if (to !== 'about:blank') loads.push({ url: to, at: Date.now(), timeout: options?.timeout, after: shown });
        shown = problem ? 'an error page' : to;
        if (problem) throw problem;
      },
    }) as unknown as Page & EventEmitter;
    return { page, loads, on, close: () => { closed = true; page.emit('close'); } };
  }

  it('is loaded again when the connection was dropped, each time after a longer pause', async (t) => {
    fakeClock(t);
    const { page, loads } = site(dropped(), dropped('CONNECTION_RESET'), dropped('EMPTY_RESPONSE'));
    await loadPage(page, url, about);
    assert.deepEqual(loads.map((load) => [load.url, load.timeout]), Array(4).fill([url, 60_000]));
    loads.slice(1).forEach(({ at, after }, i) => {
      const seconds = (at - loads[i].at) / 1000;
      assert.ok(seconds >= 1.5 * (i + 1) && seconds <= 2.7 * (i + 1), `pause ${i + 1}: ${seconds} s`);
      assert.equal(after, 'about:blank', 'the browser would load its error page again by itself');
    });
    assert.equal(page.listenerCount('close'), 0);
  });

  it('is given up after three more tries, and the user hears that it is the network', async (t) => {
    fakeClock(t);
    const problems = Array.from({ length: 9 }, () => dropped());
    const last = problems[3];
    const { page, loads } = site(...problems);
    await assert.rejects(loadPage(page, url, about), (e: Error) => {
      assert.deepEqual([e.message, e.cause], ['gemini: the page cannot be loaded: net::ERR_CONNECTION_CLOSED', last]);
      assert.equal(describeError(e).reason, '打不开网页：网络连接失败（ERR_CONNECTION_CLOSED）。');
      return true;
    });
    assert.equal(loads.length, 4);
  });

  it('is loaded only once when it is not the connection, and the error stays as it is', async (t) => {
    fakeClock(t);
    for (const problem of [
      Object.assign(new Error('page.goto: Timeout 60000ms exceeded.'), { name: 'TimeoutError' }),
      new Error('page.goto: Target page, context or browser has been closed'),
      new Error(`page.goto: Navigation to "${url}" is interrupted by another navigation to "https://site.example/"`),
    ]) {
      const { page, loads } = site(problem);
      await assert.rejects(loadPage(page, url, about), (e) => e === problem);
      assert.equal(loads.length, 1);
    }
  });

  it('is left alone from the moment in which the task is cancelled', async (t) => {
    // No pause ends by itself here.
    const timers = new Set<object>();
    t.mock.method(globalThis, 'setTimeout', () => {
      const timer = {};
      timers.add(timer);
      return timer;
    });
    t.mock.method(globalThis, 'clearTimeout', (timer: object) => timers.delete(timer));
    // Cancelled during the pause, while the page is loading (this is how the load ends then), and just before the pause.
    for (const [code, when] of [['CONNECTION_CLOSED', 'later'], ['ABORTED', 'later'], ['CONNECTION_CLOSED', 'at once']]) {
      const { page, loads, on, close } = site(dropped(code));
      if (when === 'at once') on.leave = close;
      const loading = loadPage(page, url, about);
      loading.catch(() => {});
      await new Promise(setImmediate);
      if (when === 'later') {
        assert.deepEqual([loads.length, timers.size], [1, 1], 'it waits before the next try');
        close();
      }
      await assert.rejects(loading, /has been closed/);
      assert.deepEqual([loads.length, timers.size, page.listenerCount('close')], [1, 0, 0], `${code} ${when}`);
    }
  });

  it('keeps to the time that is left', async (t) => {
    fakeClock(t);
    const start = Date.now();
    const { page, loads } = site(dropped(), dropped(), dropped());
    // The second pause alone would take more than 3 s.
    await assert.rejects(loadPage(page, url, { ...about, deadline: start + 4500 }), /^Error: gemini: .*net::ERR_CONNECTION_CLOSED$/);
    assert.deepEqual(loads.map(({ at, timeout }) => at - start + timeout!), [4500, 4500]);
    assert.ok(Date.now() - start < 3000, 'no pause for nothing');
  });
});

describe('the first two connections to every address are closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-load-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = Buffer.alloc(32 * 1024);
  png.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  const id = '0000000c-cccc-cccc-cccc-cccccccccccc';

  /**
   * A whole task. Only its clicks, and what the page shows, are made up. `chat`: the page of the task shows nothing after
   * sending, the result is in this chat. The site gives away its address in its own way.
   */
  function task(Provider: new () => BaseProvider, kind: MediaKind, chat?: string) {
    /** What the site got to see, in its order. */
    const seen: string[] = [];
    let url = 'about:blank';
    const nothing = {
      filter: () => nothing, first: () => nothing, isVisible: async () => false, count: async () => 0, evaluateAll: async () => [],
    };
    const page = Object.assign(new EventEmitter(), {
      context: () => context, isClosed: () => false, url: () => url, evaluate: async () => [], locator: () => nothing,
      emulateMedia: async () => {}, goto: async (to: string) => {
        const drop = to !== 'about:blank' && seen.filter((s) => s === `dropped ${to}`).length < 2;
        if (to !== 'about:blank') seen.push(drop ? `dropped ${to}` : to);
        if (drop) throw dropped('CONNECTION_CLOSED', to);
        url = to;
      },
    });
    const context = {} as BrowserContext;
    class Task extends Provider {
      protected override async waitForPromptOrLogin() { return {} as Locator; }
      protected override async typePrompt() {}
      protected override async readInput() { return 'a boat'; }
      protected override async submit() {
        seen.push('sent');
        if (this.name === 'chatgpt') page.emit('request', { url: () => 'https://chatgpt.com/backend-api/conversation/' + id });
        else if (chat) url = chat;
      }
      protected override async collectImages() {
        return seen.at(-1) === (chat ?? 'sent') ? [{ src: 'https://files.example/1', width: 1024, height: 1024, complete: true, index: 0 }] : [];
      }
      protected override async lastResponseText() { return '好的。'; }
      protected override async downloadImage() { return kind === 'video' ? mp4() : png; }
    }
    return { seen, run: () => new Task().generate(context, page as unknown as Page, { kind, prompt: 'a boat', outputDir: dir }) };
  }
  const third = (url: string) => [`dropped ${url}`, `dropped ${url}`, url];

  for (const [who, Provider, kind, home, chat] of [
    ['ChatGPT, which follows its chat', ChatGPTProvider, 'image', 'https://chatgpt.com/images/', 'https://chatgpt.com/c/' + id],
    ['Gemini', GeminiProvider, 'image', 'https://gemini.google.com/image', undefined],
    ['Gemini with a video, whose chat has to be opened again', GeminiProvider, 'video', 'https://gemini.google.com/videos', 'https://gemini.google.com/app/0123456789abcdef'],
    ['Muse', MuseProvider, 'image', selectorsFor('muse').url, undefined],
    ['Muse with a video', MuseProvider, 'video', selectorsFor('muse').url, undefined],
  ] as const) {
    it(`${who}: the result comes all the same, and the prompt goes out once`, async (t) => {
      fakeClock(t);
      const { seen, run } = task(Provider, kind, chat);
      const { savedFiles } = await run();
      assert.equal(savedFiles.length, 1);
      assert.deepEqual(seen, [...third(home), 'sent', ...(chat ? third(chat) : [])]);
    });
  }
});
