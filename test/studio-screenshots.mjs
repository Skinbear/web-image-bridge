/** After building, run node --test test/studio-screenshots.mjs. Only synthetic data and the public README cat. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dist = new URL('../dist/', import.meta.url);
const site = 'http://studio.test/';
const output = path.join('output', 'studio-shots');

async function exercise(page) {
  const { DEFAULT_ORDER, MAKES } = await import('../dist/providers/router.js');
  const { PROVIDER_LABEL } = await import('../dist/providers/types.js');
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8').replace(/^\uFEFF/, ''));
  const state = {
    version, rev: '1', libraryRev: '1', images: {}, jobs: [], prompts: [], imageCount: 0, browser: 'Chromium',
    channels: DEFAULT_ORDER.map((id) => ({
      id, label: PROVIDER_LABEL[id], site: 'https://example.invalid', enabled: MAKES[id].includes('image'), login: 'logged_in',
      on: Object.fromEntries(MAKES[id].map((kind) => [kind, true])),
    })),
    videoChannel: 'flow', clipChannel: 'muse', flow: { most: 30, left: 1050, folder: '视频' },
    settings: {
      imageModels: { chatgpt: 'GPT-6.3 Astra', gemini: 'Neon', flow: 'nano-banana-3' },
      preferredProvider: 'auto', preferredVideoProvider: 'auto', allowFallback: true, promptPolish: true,
      timeoutMs: null, outputDir: '图片', fixedBy: {},
    },
  };
  const sample = fs.readFileSync(new URL('../docs/images/cat.webp', import.meta.url));
  await page.route(/^https?:/, async (route) => {
    const url = new URL(route.request().url());
    if (url.origin + '/' !== site) return route.abort();
    if (url.pathname === '/api/state') {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return route.fulfill({ json: state }).catch(() => {});
    }
    if (url.pathname.startsWith('/image/')) return route.fulfill({ contentType: 'image/webp', body: sample });
    const file = url.pathname === '/' ? 'ui/index.html' : url.pathname.slice(1);
    return route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : 'text/html', body: fs.readFileSync(new URL(file, dist), 'utf-8') });
  });
  await page.addInitScript(() => sessionStorage.setItem('web-image-studio:token', 'fixture'));
  const cdp = await page.context().newCDPSession(page);
  fs.mkdirSync(output, { recursive: true });
  async function capture(name, height) {
    await page.setViewportSize({ width: 1320, height });
    await page.mouse.move(0, 0);
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'webp', quality: 96 });
      fs.writeFileSync(path.join(output, name + '-' + colorScheme + '.webp'), Buffer.from(data, 'base64'));
    }
  }
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await page.setViewportSize({ width: 1320, height: 860 });
  await page.goto(site);
  const icon = await page.locator('link[rel="icon"]').getAttribute('href');
  assert.match(icon, /^data:image\/webp;base64,/);
  const mark = page.locator('.brand img');
  assert.equal(await mark.getAttribute('src'), icon);
  await mark.evaluate((img) => img.decode());
  const prompt = '画一幅水彩插画。橘猫坐在窗台上看雨，身旁有一盆绿植和一杯热茶。';
  await page.locator('#wib-prompt').fill(prompt);
  await page.locator('#wib-provider').selectOption('flow');
  await click('1:1');
  const cat = {
    id: 'sample0001', name: '雨中的窗台.webp', width: 440, height: 440, provider: 'flow', source: 'generated',
    key: 'demo', path: 'sample.webp', createdAt: Date.now() - 74000, prompt, tags: [],
  };
  state.images[cat.id] = cat;
  state.jobs = [{ id: 'demo001', status: 'done', images: [cat.id], provider: 'flow',
    request: { prompt, provider: 'flow', aspectRatio: '1:1' }, createdAt: cat.createdAt }];
  state.imageCount = 1;
  state.rev = '2';
  await page.locator('.picture:not([data-wait]) img').waitFor();
  await capture('studio', 860);
  await click('用这张图生成视频');
  await page.locator('#wib-provider').selectOption('flow');
  await page.locator('#wib-prompt').fill('橘猫轻轻摇着尾巴，雨滴沿着玻璃滑落，镜头保持静止。');
  await page.locator('#wib-video-model').selectOption('omni-flash-1.2');
  await page.locator('#wib-length').selectOption('6');
  await click('16:9');
  await capture('flow-video', 976);
  await click('设置');
  await page.locator('#wib-model-flow').waitFor();
  assert.deepEqual(await page.locator('.channel strong').allInnerTexts(), DEFAULT_ORDER.map((id) => PROVIDER_LABEL[id]));
  await capture('channels', 1060);
  for (const width of [320, 375, 400, 540, 580, 581, 640, 641, 700, 820, 840, 841, 940, 941, 1024, 1200, 1440]) {
    await page.setViewportSize({ width, height: 790 });
    const widgets = page.locator('.settings, .channel, .channel-actions, .channel-model, .channel-switches, .field.line, .channel-head, .top nav');
    const overflows = await widgets.evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className));
    assert.deepEqual(overflows, [], 'page overflow at ' + width);
  }
  await cdp.detach();
}

test('documentation studio previews', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-web-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '15000',
  });
  try {
    const { APP_HOME } = await import('../dist/utils/logger.js');
    assert.equal(APP_HOME, path.join(home, '.web-image-bridge'));
    const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
    const { runExclusive } = await import('../dist/browser/queue.js');
    const { stopSharedBrowser } = await import('../dist/browser/broker.js');
    const target = resolveBrowser();
    try {
      await runExclusive('chatgpt-preview', async () => {
        const session = await openSession({ provider: 'chatgpt', visibility: 'headless', heldKeys: ['chatgpt-preview'] });
        try {
          await exercise(await session.newPage());
        } finally {
          await session.close();
        }
      });
    } finally {
      await stopSharedBrowser(target.id);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
