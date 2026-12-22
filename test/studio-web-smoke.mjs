/** The page as the browser and DeepSeek Harness show it (HTTP), with made-up answers: no service, no accounts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dist = new URL('../dist/', import.meta.url);
const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="teal"/><circle cx="150" cy="150" r="90" fill="orange"/></svg>';
const site = 'http://studio.test/';

async function exercise(page) {
  const errors = [];
  const calls = [];
  const asked = {};
  /** Operations that are answered only when the test says so. */
  const held = {};
  const hold = (op) => new Promise((ready) => (held[op] = ready));
  const images = Array.from({ length: 130 }, (_, n) => ({ id: 'image' + n, key: 'k', name: `图片 ${n}`, prompt: '示例 ' + n, path: 'x.png', source: 'generated', createdAt: Date.now() - n * 1000, width: 300, height: 300, bytes: 1000, tags: [] }));
  const state = {
    version: '0.0.0', rev: '1', libraryRev: '1', images: {}, jobs: [], prompts: [], imageCount: images.length, browser: 'Chromium', update: { checkedAt: Date.now() },
    channels: ['ChatGPT', 'Gemini'].map((label) => ({ id: label.toLowerCase(), label, site: 'https://example.invalid', enabled: true, login: 'logged_in' })),
    settings: { preferredProvider: 'auto', allowFallback: true, promptPolish: true, timeoutMs: null, outputDir: 'Pictures', fixedBy: {} },
  };
  const answers = {
    state: () => state,
    list_images: ({ offset = 0, limit }) => ({ items: images.slice(offset, offset + limit), total: images.length, tags: [] }),
    check_update: () => (state.update = { checkedAt: Date.now() }),
    check_login: () => null,
    open: () => null,
    delete_images: ({ ids }) => {
      images.splice(0, images.length, ...images.filter((i) => !ids.includes(i.id)));
      state.libraryRev = state.rev = String(+state.rev + 1);
      return { deleted: ids.length };
    },
  };
  await page.route(/^https?:/, async (route) => {
    const url = new URL(route.request().url());
    if (url.origin + '/' !== site) return route.abort();
    if (url.pathname.startsWith('/image/')) {
      const n = (asked[url.pathname] = (asked[url.pathname] ?? 0) + 1);
      return n <= 3 ? route.fulfill({ status: 503 }) : route.fulfill({ contentType: 'image/svg+xml', body: picture });
    }
    if (url.pathname.startsWith('/api/')) {
      const op = url.pathname.slice(5);
      const params = JSON.parse(route.request().postData());
      if (op === 'state' && params.since === state.rev) await new Promise((r) => setTimeout(r, 300));
      else calls.push(op);
      if (!answers[op]) errors.push('Unexpected call: ' + op);
      if (held[op]) await new Promise((r) => held[op](r));
      return route.fulfill({ json: answers[op]?.(params) ?? null }).catch(() => {});
    }
    const file = url.pathname === '/' ? 'ui/index.html' : url.pathname.slice(1);
    return route.fulfill({ contentType: file.endsWith('.js') ? 'text/javascript' : 'text/html', body: fs.readFileSync(new URL(file, dist), 'utf-8') });
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => sessionStorage.setItem('web-image-studio:token', 'fixture'));
  const count = (op) => calls.filter((c) => c === op).length;
  const button = (name, within = page) => within.getByRole('button', { name, exact: true });
  const turning = (b) => b.evaluate((el) => el.getAttribute('aria-busy') === 'true' && el.getAnimations({ subtree: true }).length > 0);
  async function shot(name) {
    const folder = process.env.WIB_UI_SHOTS;
    if (!folder) return;
    fs.mkdirSync(folder, { recursive: true });
    await page.screenshot({ path: path.join(folder, name + '.png') });
  }
  /** Clicks, looks at the button while the answer is held back, and lets the answer go. */
  async function works(b, op, during) {
    const before = count(op);
    const arrived = hold(op);
    await b.click();
    const release = await arrived;
    delete held[op];
    assert.ok(await turning(b), op + ': the button shows that it is working');
    await b.click({ force: true });
    assert.equal(count(op), before + 1, op + ': a second click does not ask again');
    await during?.();
    release();
  }

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(site);

  // Small pictures: "later" three times, then there.
  await button('素材库').click();
  const first = page.locator('.grid .thumb').first();
  await first.waitFor();
  assert.equal(await first.getAttribute('data-wait'), 'true');
  await page.locator('.grid .thumb:not([data-wait]) img').first().waitFor();
  assert.equal(asked['/image/image0/thumb'], 4);
  await page.waitForFunction(() => {
    const cells = [...document.getElementById('web-image-studio').shadowRoot.querySelectorAll('.grid .thumb')].filter((t) => t.getBoundingClientRect().top < innerHeight);
    return cells.length > 5 && cells.every((t) => !t.hasAttribute('data-wait'));
  });
  await shot('web-library');

  // More at the end of the list, and only what is missing. Coming back shows the same place without a call.
  const scroll = page.locator('.scroll');
  await scroll.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.waitForFunction(() => document.getElementById('web-image-studio').shadowRoot.querySelectorAll('.grid li').length === 130);
  assert.equal(count('list_images'), 2);
  await scroll.evaluate((el) => el.scrollTo(0, 900));
  await page.waitForTimeout(100);
  await button('图片工作台').click();
  await page.locator('#wib-prompt').waitFor();
  await button('素材库').click();
  assert.equal(await page.locator('.grid li').count(), 130);
  assert.ok(Math.abs((await scroll.evaluate((el) => el.scrollTop)) - 900) < 40, 'the list is where it was');
  await page.waitForTimeout(300);
  assert.equal(count('list_images'), 2);

  // The question stays until its work is done.
  await scroll.evaluate((el) => el.scrollTo(0, 0));
  await page.locator('.cell').first().click();
  await button('删除', page.locator('.details')).click();
  const dialog = page.getByRole('dialog');
  await works(button('删除', dialog), 'delete_images', async () => {
    assert.equal(await dialog.count(), 1);
    await shot('web-deleting');
  });
  await dialog.waitFor({ state: 'detached' });
  await page.getByText('图片 0', { exact: true }).waitFor({ state: 'detached' });

  await button('设置').click();
  const check = button('检查更新');
  await check.scrollIntoViewIfNeeded();
  await works(check, 'check_update', () => shot('web-checking'));
  await page.waitForTimeout(700);
  assert.equal(await turning(check), false);
  // Over at once: still long enough to be seen.
  const open = button('打开当前文件夹');
  await open.click();
  assert.ok(await turning(open));
  await page.waitForTimeout(800);
  assert.equal(await turning(open), false);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open.click();
  assert.equal(await open.evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // The service itself says that a login is being checked.
  state.channels[1].busy = 'checking';
  state.rev = String(+state.rev + 1);
  const card = page.locator('.channel').filter({ hasText: 'Gemini' });
  await card.locator('button[aria-busy=true]').waitFor();
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await card.scrollIntoViewIfNeeded();
      assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(`web-busy-${width}-${colorScheme}`);
    }
  }
  assert.deepEqual(errors, []);
}

test('studio page over HTTP: working buttons, small pictures that come later, remembered lists', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-web-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_MS: '15000',
  });
  try {
    const { APP_HOME } = await import('../dist/utils/logger.js');
    assert.equal(APP_HOME, path.join(home, '.web-image-bridge'));
    const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
    const { runExclusive } = await import('../dist/browser/queue.js');
    const { stopSharedBrowser } = await import('../dist/browser/broker.js');
    const target = resolveBrowser();
    try {
      await runExclusive('studio-web', async () => {
        const session = await openSession({ visibility: 'headless', heldKeys: ['studio-web'] });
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
