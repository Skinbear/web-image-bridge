import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { ProviderError } from '../src/providers/types.js';
import { firstVisible, type GenerationWait, type ImageCandidate } from '../src/providers/base.js';
import { NetworkImageCapture } from '../src/providers/capture.js';
import { ChatGPTProvider } from '../src/providers/chatgpt.js';
import { GeminiProvider } from '../src/providers/gemini.js';
import { selectorsFor, type ProviderConfig } from '../src/providers/config.js';
import { createLogger } from '../src/utils/logger.js';

const png = Buffer.alloc(32 * 1024);
png.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
const result: ImageCandidate = { src: 'https://example.test/image=s512', width: 1024, height: 1024, complete: true, index: 0 };

function fakeClock(t: TestContext) {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (resolve: () => void, ms: number) => {
    now += Math.max(1, ms);
    queueMicrotask(resolve);
  });
}

function waitOptions(timeoutMs: number): GenerationWait {
  return {
    timeoutMs,
    progress: () => {},
    capture: {
      start: () => {},
      size: 1,
      list: () => [{ url: result.src }],
    } as unknown as NetworkImageCapture,
    allowNetworkFallback: true,
  };
}

it('ignores image responses whose requests began before capture and removes both listeners', async () => {
  const page = new EventEmitter();
  const capture = new NetworkImageCapture(page as unknown as Page, ['example.test'], ['avatar'], createLogger('test'));
  const send = (url: string, observed: boolean) => {
    const request = { url: () => url };
    if (observed) page.emit('request', request);
    page.emit('response', {
      request: () => request, url: request.url, status: () => 200, headerValue: async () => 'IMAGE/PNG', body: async () => png,
    });
  };
  capture.start();
  send(result.src + '/old', false);
  send(result.src + '/avatar', true);
  send(result.src, true);
  await capture.settle();
  assert.deepEqual(capture.list().map((i) => i.url), [result.src]);
  assert.equal(capture.get(result.src), png);
  capture.stop();
  assert.equal(page.listenerCount('request'), 0);
  assert.equal(page.listenerCount('response'), 0);
});

it('uses the first visible match even when a hidden duplicate precedes it', async () => {
  const hidden = { isVisible: async () => false };
  const visible = { isVisible: async () => true };
  const page = {
    locator: () => ({
      first: () => hidden,
      filter: ({ visible: onlyVisible }: { visible: boolean }) => ({ first: () => onlyVisible ? visible : hidden }),
    }),
  } as unknown as Page;
  assert.equal(await firstVisible(page, ['button'], 0), visible);
});

function loginPage(provider: GeminiProvider | ChatGPTProvider, visible: (selector: string, elapsed: number) => boolean) {
  const cfg = selectorsFor(provider.name);
  const start = Date.now();
  return {
    emulateMedia: async () => {}, goto: async () => {},
    url: () => cfg.url,
    title: async () => '',
    isClosed: () => false,
    locator: (selector: string) => ({
      filter() { return this; },
      first() { return this; },
      isVisible: async () => selector === cfg.promptInput[0] || visible(selector, Date.now() - start),
    }),
  } as unknown as Page;
}

it('a guest composer does not prove login, even when the sign-in control arrives later', async (t) => {
  fakeClock(t);
  for (const [provider, signal, delay] of [
    [new GeminiProvider(), 'accounts.google.com/v3/signin', 0],
    [new GeminiProvider(), 'accounts.google.com/ServiceLogin', 100],
    [new ChatGPTProvider(), 'login-button', 600],
  ] as const) {
    const page = loginPage(provider, (sel, elapsed) => sel.includes(signal) && elapsed >= delay);
    assert.equal(await provider.checkLogin(page), 'logged_out', signal);
  }
});

it('ignores a transient login control and weak sign-in text beside a signed-in composer', async (t) => {
  fakeClock(t);
  const provider = new GeminiProvider();
  const page = loginPage(provider, (sel, elapsed) =>
    (sel.includes('accounts.google.com/ServiceLogin') && elapsed < 700) || sel === "button:has-text('登录')");
  assert.equal(await provider.checkLogin(page), 'logged_in');
});

it('custom composers do not time out waiting for guest indicators', async (t) => {
  fakeClock(t);
  class Custom extends GeminiProvider {
    constructor(promptReadyMs: number, loggedOutStrongIndicators?: string[]) {
      super();
      this.cfg = { ...this.cfg, loggedOutStrongIndicators, timeouts: { ...this.cfg.timeouts, promptReadyMs } };
    }
  }
  const start = Date.now();
  const simple = new Custom(3000);
  assert.equal(await simple.checkLogin(loginPage(simple, () => false)), 'logged_in');
  assert.equal(Date.now(), start);
  const quick = new Custom(50, ['#signin']);
  assert.equal(await quick.checkLogin(loginPage(quick, () => false)), 'logged_in');
  assert.ok(Date.now() - start < 50);
});

/** A site with simple selectors. */
const simple = (cfg: ProviderConfig, uploadMs: number, uploadPreview = ['preview', 'idle']): ProviderConfig => ({
  ...cfg, sendButton: ['send'], busyIndicators: [], responseContainer: [], uploadStrategy: ['input'], fileInput: ['file'],
  uploadPreview, uploadPendingIndicators: ['pending', 'idle'], uploadBlockers: [],
  timeouts: { ...cfg.timeouts, uploadMs },
});

/** Its page loses files that are added too early. */
class TestChatGPT extends ChatGPTProvider {
  constructor(uploadMs: number, uploadPreview?: string[]) {
    super();
    this.cfg = simple(this.cfg, uploadMs, uploadPreview);
  }

  upload(page: Page) { return this.uploadReferences(page, ['a.png', 'b.png']); }
}

class TestProvider extends GeminiProvider {
  constructor(uploadMs = 22_000) {
    super();
    this.cfg = simple(this.cfg, uploadMs);
  }

  override async collectImages() { return []; }
  wait(wait: GenerationWait, baseline = new Set<string>()) { return this.waitForImages({} as Page, baseline, wait); }
  read(input: Locator) { return this.readInput(input); }
  upload(page: Page) { return this.uploadReferences(page, ['a.png', 'b.png']); }
  send(page: Page, input: Locator) { return this.submit(page, input); }
  controls(page: Page) { return this.downloadControls(page); }
  ratio(page: Page) { return this.applyAspectRatio(page, '3:4'); }
  download(context: BrowserContext) {
    this.cfg.nativeDownload = false;
    const page = { url: () => 'https://example.test' } as Page;
    const capture = { get: () => undefined } as unknown as NetworkImageCapture;
    return this.downloadImage(context, page, result, capture, 1);
  }
}

it('what is saved in place of the original is said, and nothing when it is the original', async (t) => {
  fakeClock(t);
  /** `gives`: what the site still gives out. */
  class Saving extends GeminiProvider {
    constructor(private readonly gives: string[], nativeDownload = true) {
      super();
      this.cfg = { ...this.cfg, nativeDownload };
    }

    private give(file: string) { return this.gives.includes(file) ? png : null; }
    protected override async nativeDownload() { return this.give('original'); }
    protected override async fetchFile(_context: BrowserContext, _page: Page, url: string) { return this.give(url.endsWith('=s0') ? 'full size' : 'display size'); }
    async said() {
      const page = {
        keyboard: { press: async () => {} }, mouse: { move: async () => {} }, evaluate: async () => { throw new Error('blocked'); },
        locator: () => ({ first() { return this; }, count: async () => 1, screenshot: async () => png }),
      } as unknown as Page;
      const capture = { get: () => undefined, list: () => [] } as unknown as NetworkImageCapture;
      assert.equal(await this.downloadImage({} as BrowserContext, page, result, capture, 1), png);
      return this.warning;
    }
  }
  for (const gives of [['original'], ['full size', 'display size']]) assert.equal(await new Saving(gives).said(), undefined);
  assert.match(await new Saving(['display size']).said() ?? '', /^没能下载原图，.*比原图小.*Gemini/);
  assert.match(await new Saving([]).said() ?? '', /^没能下载原图，.*截图.*Gemini/);
  assert.equal(await new Saving(['display size'], false).said(), undefined, 'without a download of its own the page shows the original');
});

it('the prompt goes out word for word, with the fixed lines of the site after it', () => {
  class Prompts extends ChatGPTProvider {
    lines = this.cfg.freshStartPrompt!;
    build(aspectRatio?: string) { return this.buildPrompt({ prompt: '戴墨镜的橘猫，海边冲浪', outputDir: '', aspectRatio }); }
  }
  const p = new Prompts();
  assert.match(p.lines, /^\n\n（.*不要沿用.*）$/);
  assert.equal(p.build(), '戴墨镜的橘猫，海边冲浪' + p.lines);
  assert.match(p.build('16:9'), /^戴墨镜的橘猫，海边冲浪\n\n画面比例[^\n]*16:9\.\n\n（/);
});

it('a failed ratio selection falls back to the prompt and closes the menu', async (t) => {
  fakeClock(t);
  const pressed: string[] = [];
  const page = {
    locator: (sel: string) => ({
      filter() { return this; },
      first() { return this; },
      isVisible: async () => true,
      click: async () => { if (sel.includes('3:4')) throw new Error('detached option'); },
    }),
    keyboard: { press: async (key: string) => { pressed.push(key); } },
  } as unknown as Page;
  assert.equal(await new TestProvider().ratio(page), false);
  assert.deepEqual(pressed, ['Escape']);
});

it('network fallback requires observed generation or 60s even when the timeout expires', async (t) => {
  fakeClock(t);
  const provider = new TestProvider();
  await assert.rejects(provider.wait(waitOptions(59_999)), { code: 'TIMEOUT' });
  const images = await provider.wait(waitOptions(60_000));
  assert.equal(images[0].src, result.src);
  assert.equal(images[0].fromNetwork, true);
  await assert.rejects(provider.wait(waitOptions(61_000), new Set([result.src])), { code: 'TIMEOUT' });
  await assert.rejects(provider.wait({ ...waitOptions(61_000), allowNetworkFallback: false }), { code: 'TIMEOUT' });
});

it('reads a textarea value and distinguishes a detached composer from an empty one', async () => {
  const provider = new TestProvider();
  const textarea = { evaluate: async (fn: (el: object) => string) => fn({ value: ' Hello ', innerText: '' }) };
  assert.equal(await provider.read(textarea as unknown as Locator), 'Hello');
  const detached = { evaluate: async () => { throw new Error('detached'); } };
  assert.equal(await provider.read(detached as unknown as Locator), null);
});

it('requires all reference previews to stay present and spinners to return to baseline', async (t) => {
  fakeClock(t);
  let start = 0;
  let partial = true;
  const page = {
    locator: (sel: string) => ({
      first() { return this; },
      filter() { return this; },
      setInputFiles: async () => { start = Date.now(); },
      count: async () => {
        if (sel === 'file') return 1;
        if (sel === 'idle') return 12; // broader selector with more matches than the changing one
        if (!start) return 1; // one existing preview and one persistent idle spinner
        if (sel === 'pending') return Date.now() - start === 1000 ? 2 : 1;
        return partial ? 2 : 3;
      },
    }),
  } as unknown as Page;
  const provider = new TestProvider();
  await assert.rejects(provider.upload(page), { code: 'UPLOAD_FAILED' });
  partial = false;
  start = 0;
  await provider.upload(page);
  assert.ok(Date.now() - start >= 2500);
});

it('adds files again that the page has lost, and gives up when it never takes them', async (t) => {
  fakeClock(t);
  /** The page reacts from this attempt on. */
  let works = 2;
  let puts = 0;
  const page = {
    locator: (sel: string) => ({
      first() { return this; },
      filter() { return this; },
      setInputFiles: async () => { puts++; },
      count: async () => (sel === 'file' ? 1 : sel === 'preview' && puts >= works ? 3 : 1),
    }),
  } as unknown as Page;
  const provider = new TestChatGPT(90_000);
  let start = Date.now();
  await provider.upload(page);
  assert.equal(puts, 2);
  assert.ok(Date.now() - start < 15_000);
  puts = 0;
  works = Infinity;
  start = Date.now();
  await assert.rejects(provider.upload(page), { code: 'UPLOAD_FAILED', message: /did not take the reference files/ });
  assert.equal(puts, 3);
  assert.ok(Date.now() - start < 35_000);
});

it('never adds files twice while the page shows them, or when nobody can tell', async (t) => {
  fakeClock(t);
  let puts = 0;
  const loading = (shown: string) => ({
    locator: (sel: string) => ({
      first() { return this; },
      filter() { return this; },
      setInputFiles: async () => { puts++; },
      count: async () => (sel === 'file' ? 1 : sel === shown && puts ? 2 : 1),
    }),
  }) as unknown as Page;
  // Two files: a spinner, or only one of two previews, for the whole time.
  for (const shown of ['pending', 'preview']) {
    puts = 0;
    await assert.rejects(new TestChatGPT(60_000).upload(loading(shown)), { code: 'UPLOAD_FAILED', message: /did not finish/ });
    assert.equal(puts, 1, shown);
  }
  puts = 0;
  await new TestChatGPT(60_000, []).upload(loading('nothing'));
  assert.equal(puts, 1, 'no preview selectors');
});

it('gives Gemini its files only once, however late its page shows them', async (t) => {
  fakeClock(t);
  let puts = 0;
  let shownAt = Infinity;
  const page = {
    locator: (sel: string) => ({
      first() { return this; },
      filter() { return this; },
      setInputFiles: async () => { puts++; shownAt = Date.now() + 40_000; },
      count: async () => (sel === 'preview' && Date.now() >= shownAt ? 3 : 1),
    }),
  } as unknown as Page;
  await new TestProvider(90_000).upload(page);
  assert.equal(puts, 1);
  assert.ok(Date.now() >= shownAt, 'not before the page shows them');
});

/** A page that takes the prompt some time after it was asked to, or never. */
function sendPage({ button = true, takes = Infinity, covered = false } = {}) {
  const asked: string[] = [];
  let takenAt = Infinity;
  const ask = (how: string) => {
    asked.push(how);
    takenAt = Math.min(takenAt, Date.now() + takes);
  };
  const page = {
    isClosed: () => false,
    url: () => 'https://example.test/',
    locator: (sel: string) => ({
      first() { return this; },
      filter() { return this; },
      isVisible: async () => button && sel === 'send',
      click: async () => {
        if (covered) throw new Error('locator.click: Timeout 30000ms exceeded.');
        ask('click');
      },
    }),
  } as unknown as Page;
  const input = { press: async (key: string) => ask(key), evaluate: async () => (Date.now() >= takenAt ? '' : 'the prompt') } as unknown as Locator;
  return { page, input, asked };
}

it('sends a prompt once, even when the page carries out the click a minute later', async (t) => {
  fakeClock(t);
  const { page, input, asked } = sendPage({ takes: 62_000 });
  await new TestProvider(90_000).send(page, input);
  assert.deepEqual(asked, ['click']);
});

it('presses Enter only where the button did not come, or could not be clicked', async (t) => {
  fakeClock(t);
  for (const missing of [{ button: false }, { covered: true }]) {
    const { page, input, asked } = sendPage({ takes: 100, ...missing });
    await new TestProvider().send(page, input);
    assert.deepEqual(asked, ['Enter'], JSON.stringify(missing));
  }
});

it('says so when the page never takes the prompt', async (t) => {
  fakeClock(t);
  const { page, input, asked } = sendPage();
  await assert.rejects(new TestProvider().send(page, input), { code: 'SUBMIT_FAILED' });
  assert.deepEqual(asked, ['click']);
});

it('uses the Gemini menu first, but never waits for a menu item after a direct download', async (t) => {
  fakeClock(t);
  const provider = new TestProvider();
  let menu = true;
  const scope = {
    locator: (sel: string) => ({
      filter() { return this; },
      first() { return this; },
      isVisible: async () => sel.includes('download-generated-image-button') || (menu && sel.includes('overflow-menu')),
    }),
  } as unknown as Page;
  assert.equal((await provider.controls(scope)).steps.length, 1);
  menu = false;
  assert.equal((await provider.controls(scope)).steps.length, 0);
});

it('releases successful and failed response bodies in the shared browser context', async () => {
  const disposed: string[] = [];
  const context = { request: { get: async (url: string) => ({
    ok: () => url === result.src,
    body: async () => png,
    dispose: async () => { disposed.push(url); },
  }) } } as unknown as BrowserContext;
  assert.equal(await new TestProvider().download(context), png);
  assert.deepEqual(disposed, ['https://example.test/image=s0', result.src]);
});

it('write failure after generation remains DOWNLOAD_FAILED even if a captcha appeared', async () => {
  class Generated extends TestProvider {
    override async openFresh() {}
    override async waitForPromptOrLogin() { return {} as Locator; }
    override async typePrompt() {}
    override async submitAndWait() { return [result]; }
    override async detectCaptcha() { return true; }
    override async saveDebugArtifacts() { return undefined; }
  }
  const page = Object.assign(new EventEmitter(), { evaluate: async () => [], isClosed: () => false });
  const opts = { prompt: 'test', outputDir: fileURLToPath(import.meta.url) }; // a file cannot be a directory
  await assert.rejects(new Generated().generate({} as BrowserContext, page as unknown as Page, opts), { code: 'DOWNLOAD_FAILED' });
  assert.equal(page.listenerCount('response'), 0);
});

const previous = '0000000a-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const lazy = '0000000b-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const fresh = '0000000c-cccc-cccc-cccc-cccccccccccc';

function chatScenario(kind: 'normal' | 'no-new-id' | 'redirect' | 'submit-error') {
  let url = 'https://chatgpt.com/images/?next=/c/' + fresh;
  let scans = 0;
  let inspections = 0;
  const context = {} as BrowserContext;
  const page = Object.assign(new EventEmitter(), {
    context: () => context, isClosed: () => false,
    url: () => url,
    locator: () => ({ evaluateAll: async () => ['/c/' + (++scans === 1 ? previous : lazy)] }),
    goto: async (target: string) => { if (kind !== 'redirect') url = target; },
  });
  class Chat extends ChatGPTProvider {
    override async submit() {
      if (kind === 'submit-error') throw new ProviderError('SUBMIT_FAILED', 'submit');
      if (kind !== 'no-new-id') page.emit('request', { url: () => 'https://chatgpt.com/backend-api/conversation/' + fresh });
    }
    override async collectImages() { inspections++; return [result]; }
    run() {
      this.cfg = { ...this.cfg, conversationLinks: ['nav'], busyIndicators: [], timeouts: { ...this.cfg.timeouts, stableMs: 0 } };
      return this.submitAndWait(page as unknown as Page, {} as Locator, waitOptions(700));
    }
  }
  return { run: () => new Chat().run(), page, inspections: () => inspections };
}

it('ChatGPT only inspects the new conversation, never a gallery, stale id or redirect', async (t) => {
  fakeClock(t);
  const ok = chatScenario('normal');
  assert.deepEqual(await ok.run(), [result]);
  assert.equal(ok.page.url(), 'https://chatgpt.com/c/' + fresh);
  assert.equal(ok.page.listenerCount('request'), 0);

  for (const [kind, code] of [['no-new-id', 'TIMEOUT'], ['redirect', 'NO_IMAGES'], ['submit-error', 'SUBMIT_FAILED']] as const) {
    const scenario = chatScenario(kind);
    const start = Date.now();
    await assert.rejects(scenario.run(), { code });
    assert.equal(scenario.inspections(), 0);
    assert.equal(scenario.page.listenerCount('request'), 0);
    assert.ok(Date.now() - start < 3000, 'history + 700ms budget, no hard-coded 30s minimum');
  }
});

it('ChatGPT claims distinct conversations before overlapping image waits, even with delayed sidebar updates', async (t) => {
  fakeClock(t);
  const context = {} as BrowserContext;
  const second = '0000000d-dddd-dddd-dddd-dddddddddddd';
  const opened: string[] = [];
  let release!: () => void;
  const bothDrawing = new Promise<void>((resolve) => { release = resolve; });
  function run(id: string) {
    let url = 'https://chatgpt.com/images/';
    let sent = false;
    let scans = 0;
    const page = Object.assign(new EventEmitter(), {
      context: () => context, isClosed: () => false, url: () => url,
      // The first link visible after the second submit belongs to the first job.
      locator: () => ({ evaluateAll: async () => ['/c/' + (!sent ? previous : ++scans === 1 ? fresh : id)] }),
      goto: async (target: string) => { url = target; },
    });
    class Chat extends ChatGPTProvider {
      override async submit() { sent = true; }
      override async waitForImages() {
        opened.push(url);
        if (opened.length === 2) release();
        await bothDrawing;
        return [result];
      }
      draw() {
        this.cfg = { ...this.cfg, conversationLinks: ['nav'] };
        return this.submitAndWait(page as unknown as Page, {} as Locator, waitOptions(5000));
      }
    }
    return new Chat().draw();
  }
  await Promise.all([run(fresh), run(second)]);
  assert.deepEqual(opened, [fresh, second].map((id) => 'https://chatgpt.com/c/' + id));
});
