/** Run the built, single-file Claude page with a local MCP fixture. No studio service or accounts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const pageUrl = new URL('../dist/ui/claude.html', import.meta.url).href;
const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="teal"/><circle cx="150" cy="210" r="90" fill="orange"/></svg>');

async function exercise(page) {
  const errors = [];
  const writes = [];
  /** 0: large pictures arrive. Otherwise they fail, and this counts the calls from 1. */
  let brokenViews = 0;
  const state = {
    version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version,
    rev: '1', libraryRev: '1', images: {}, jobs: [], prompts: [], imageCount: 0, browser: 'Chromium',
    channels: ['ChatGPT', 'Gemini'].map((label) => ({ id: label.toLowerCase(), label, site: 'https://example.invalid', enabled: true, login: 'logged_in' })),
    settings: { preferredProvider: 'auto', allowFallback: true, promptPolish: true, timeoutMs: null, outputDir: 'Pictures', fixedBy: {} },
  };
  function call(tool, { op, params }) {
    if (tool === 'query_web_image_studio') {
      if (op === 'state') return state;
      if (op === 'list_images' && params.ids) return { items: params.ids.map((id) => state.images[id]).reverse() };
      if (op === 'check_update') return state.update;
      if (op === 'list_models') return params.provider === 'gemini' ? ['Neon', 'Fixture'] : ['instant', 'thinking'];
      if (op === 'images') {
        if (params.size === 'view' && brokenViews) {
          brokenViews++;
          throw new Error('fixture: no picture');
        }
        return Object.fromEntries(params.ids.map((id) => [id, picture]));
      }
    }
    if (tool === 'update_web_image_studio') {
      writes.push({ op, params });
      state.rev = String(+state.rev + 1);
      if (op === 'generate') {
        const { count, ...request } = params;
        const jobs = Array.from({ length: count }, (_, i) => ({
          id: state.rev + '-' + i, batchId: count > 1 ? state.rev : undefined, createdAt: Date.now(), request,
          status: 'running', provider: request.provider, stage: 'drawing', images: [],
        }));
        state.jobs.unshift(...jobs.slice().reverse());
        return jobs;
      }
      if (op === 'cancel_job') {
        state.jobs.find((j) => j.id === params.id).status = 'canceled';
        return null;
      }
      if (op === 'update') return null;
      if (op === 'logout') {
        Object.assign(state.channels.find((c) => c.id === params.provider), { login: 'logged_out', needsConnection: true });
        return null;
      }
    }
    errors.push(`Unexpected call: ${tool} / ${op}`);
    return null;
  }
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(10_000);
  await page.route(/^https?:/, (route) => route.abort());
  await page.exposeFunction('studioFixture', (tool, input) => JSON.stringify(call(tool, input)));
  await page.addInitScript(() => {
    window.claude = { use: async () => ({
      callTool: async (_, tool, input) => ({ payload: await window.studioFixture(tool, input) }),
    }) };
  });
  async function shot(name) {
    const folder = process.env.WIB_UI_SHOTS;
    if (!folder) return;
    fs.mkdirSync(folder, { recursive: true });
    await page.screenshot({ path: path.join(folder, name + '.png') });
  }
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.goto(pageUrl);
  await page.locator('#wib-provider').selectOption('gemini');
  assert.equal(await page.getByText(/灵感/).count(), 0);
  await button('从网页刷新模型').click();
  await page.locator('select#wib-mode option').filter({ hasText: 'Fixture' }).waitFor({ state: 'attached' });
  await button('模型列表已更新').waitFor();
  await page.locator('select#wib-mode').selectOption('Neon');
  await page.locator('select#wib-reasoning').selectOption('high');
  await page.locator('#wib-prompt').fill('橘色的太阳落在海面上');
  await button('3:4').click();
  await button('开始生成').click();
  await button('取消任务').waitFor();
  assert.equal(await page.locator('.drawing').count(), 1);
  assert.equal((await page.locator('.frame').innerText()).trim(), '');
  const generation = writes.at(-1);
  assert.equal(generation.op, 'generate');
  assert.equal(generation.params.prompt, '橘色的太阳落在海面上');
  assert.equal('polish' in generation.params, false);
  assert.equal(generation.params.mode, 'Neon');
  assert.equal(generation.params.reasoning, 'high');
  assert.equal(generation.params.provider, 'gemini');
  await shot('single');
  await button('取消任务').click();
  await page.getByText('任务已取消', { exact: true }).waitFor();

  await button('4 张').click();
  await button('开始生成').click();
  await page.locator('.drawing').nth(3).waitFor();
  assert.equal(await page.locator('.history li').count(), 2);
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const tiles = await page.locator('.generation').evaluate(async (grid) => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const box = grid.getBoundingClientRect();
        return [...grid.querySelectorAll('.drawing')].map((tile) => {
          const r = tile.getBoundingClientRect();
          return {
            fits: r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom,
            ratio: r.width / r.height, moves: tile.getAnimations({ subtree: true }).length > 0,
          };
        });
      });
      assert.equal(tiles.length, 4);
      assert.ok(tiles.every((t) => t.fits && t.moves && Math.abs(t.ratio - 0.75) < 0.01), JSON.stringify({ width, tiles }));
      assert.ok(await page.locator('.workbench').evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(`batch-${width}-${colorScheme}`);
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  assert.equal(await page.locator('.drawing').first().evaluate((el) => el.getAnimations({ subtree: true }).length), 0);
  await button('取消第 2 张').click();
  await button('第 2 张，已取消，查看详情').waitFor();
  assert.equal(await page.locator('.drawing').count(), 3);
  assert.equal(state.jobs[2].status, 'canceled');
  function finish(job) {
    job.images = [job.id];
    job.status = 'done';
    state.images[job.id] = { id: job.id, name: 'fixture.png', width: 300, height: 400, createdAt: Date.now(), ...job.request };
    state.imageCount++;
    state.rev = String(+state.rev + 1);
  }
  const [one, , three, four] = state.jobs.slice(0, 4).reverse();
  finish(one);
  await button('查看第 1 张').waitFor();
  assert.equal(await page.locator('.drawing').count(), 2);
  await shot('partial');
  await button('查看第 1 张').click();
  await page.locator('.picture:not([data-wait]) img').waitFor();
  await page.setViewportSize({ width: 400, height: 840 });
  assert.ok(await page.locator('.workbench').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await shot('detail');
  // Two zooms before the page has drawn the first one: this once made it draw for ever.
  // The page redraws between the two, but its effects have not run yet.
  await page.locator('.stage').evaluate((stage) => {
    const { left, top, width, height } = stage.getBoundingClientRect();
    const zoom = () => stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, clientX: left + width / 2, clientY: top + height / 2, bubbles: true, cancelable: true }));
    requestAnimationFrame(() => {
      zoom();
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(zoom)));
    });
  });
  const alive = await Promise.race([page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(true)))), new Promise((r) => setTimeout(r, 5000, false))]);
  assert.ok(alive, 'the page froze after two quick zooms');
  const zoomed = () => page.locator('.picture').evaluate((p) => p.getBoundingClientRect().width);
  const factor = await page.getByLabel('缩放').locator('option:checked').innerText();
  assert.equal(factor, `${Math.round((await zoomed()) / 3)}%`, 'both zooms count, and the tools show the same scale');
  await button('返回本批图片').click();
  finish(three);
  four.status = 'failed';
  four.error = { code: 'TIMEOUT', reason: '图片生成超时', recovery: [] };
  await page.locator('.inspect img').nth(1).waitFor();
  await page.setViewportSize({ width: 1280, height: 840 });
  await shot('finished');
  brokenViews = 1;
  await button('查看第 3 张').click();
  await page.getByText('这张图片暂时无法显示').waitFor();
  await page.waitForTimeout(600);
  assert.equal(brokenViews, 2, 'a picture that cannot be fetched is not asked for without end');
  brokenViews = 0;
  await button('返回本批图片').click();
  await button('第 4 张，生成失败，查看详情').click();
  await page.getByText('图片生成超时').waitFor();
  await button('再试一次').waitFor();

  // The setting is for chats: the workbench sends the user's own words.
  assert.equal(await page.getByRole('switch', { name: /润色/ }).count(), 0);
  await button('设置').click();
  const logout = page.locator('.channel').filter({ hasText: 'Gemini' }).getByRole('button', { name: '退出登录' });
  await logout.click();
  const dialog = page.getByRole('dialog', { name: /退出 Gemini/ });
  await dialog.waitFor();
  await shot('logout');
  await dialog.getByRole('button', { name: '取消' }).click();
  assert.equal(writes.some(({ op }) => op === 'logout'), false);
  await logout.click();
  await dialog.getByRole('button', { name: '退出登录' }).click();
  await logout.waitFor({ state: 'detached' });
  assert.deepEqual(writes.at(-1), { op: 'logout', params: { provider: 'gemini' } });
  const geminiCard = page.locator('.channel').filter({ hasText: 'Gemini' });
  await geminiCard.getByText('未连接').waitFor();
  await geminiCard.getByRole('button', { name: '登录', exact: true }).waitFor();
  assert.equal(await geminiCard.getByRole('button', { name: '检查状态' }).count(), 0);
  for (const width of [400, 700]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await geminiCard.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(`disconnected-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });

  // A new version: offered on every tab, one click starts it, and the page tells how it goes.
  const update = async (now) => {
    state.update = { checkedAt: Date.now(), ...now };
    state.rev = String(+state.rev + 1);
  };
  const notice = page.locator('.update');
  assert.equal(await notice.count(), 0);
  await update({ latest: '9.9.9' });
  await notice.getByText('有新版本 9.9.9').waitFor();
  await button('检查更新').waitFor();
  await button('更新到 9.9.9').scrollIntoViewIfNeeded();
  await shot('update-settings');
  await button('图片工作台').click();
  for (const width of [400, 700]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(`update-${width}-${colorScheme}`);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await button('以后再说').click();
  assert.equal(await notice.count(), 0);
  await update({ latest: '9.9.10' });
  await notice.getByText('有新版本 9.9.10').waitFor();
  await button('更新').click();
  await button('更新').waitFor();
  assert.deepEqual(writes.at(-1), { op: 'update', params: { reopen: false } });
  await update({ latest: '9.9.10', step: '正在编译' });
  await notice.getByText('正在编译…').waitFor();
  assert.equal(await notice.getByRole('button').count(), 0);
  await shot('update-running');
  await update({ latest: '9.9.10', failed: '下载失败，请检查网络 / 代理' });
  await notice.getByText('下载失败').waitFor();
  await notice.getByRole('button', { name: '再试一次' }).waitFor();
  await shot('update-failed');
  await update({ latest: '9.9.10', done: '9.9.10' });
  await notice.getByText('已更新到 9.9.10').waitFor();
  await shot('update-done');
  await button('知道了').click();
  assert.equal(await notice.count(), 0);

  // A different panel disables the channel of this draft and of the failed job.
  const before = writes.length;
  state.channels.find((c) => c.id === 'gemini').enabled = false;
  four.request.references = [one.id, three.id];
  state.images[one.id].name = 'first.png';
  state.images[three.id].name = 'second.png';
  state.rev = String(+state.rev + 1);
  const warning = page.getByText('该渠道已停用，请重新选择渠道。');
  await warning.waitFor();
  const provider = page.locator('#wib-provider');
  assert.equal(await provider.inputValue(), 'gemini', 'the draft must not silently switch sites');
  assert.equal(await provider.locator('option:checked').isDisabled(), true);
  assert.equal(await button('请重新选择渠道').isDisabled(), true);
  assert.equal(await button('再试一次').count(), 0);
  assert.equal(await page.locator('.model-picker').count(), 0);
  await page.locator('#wib-prompt').press('Control+Enter');
  await provider.selectOption('auto');
  await button('修改后再试').click();
  await warning.waitFor();
  assert.deepEqual(await page.locator('.references li').evaluateAll((items) => items.map((i) => i.title)), ['first.png', 'second.png']);
  assert.equal(await button('请重新选择渠道').isDisabled(), true);
  await provider.selectOption('chatgpt');
  assert.equal(await page.getByRole('switch', { name: /自动换另一个渠道/ }).count(), 0);
  await button('1 张').click();
  await button('开始生成').click();
  await button('取消任务').waitFor();
  assert.equal(writes.length, before + 1);
  const retry = writes.at(-1);
  assert.equal(retry.op, 'generate');
  assert.equal(retry.params.provider, 'chatgpt');
  assert.deepEqual(retry.params.references, [one.id, three.id]);
  assert.equal(retry.params.allowFallback, false);
  assert.equal(retry.params.mode, undefined);
  assert.equal(retry.params.reasoning, undefined);
  assert.deepEqual(errors, []);
}

test('Claude studio workbench, batch progress, detail and logout with fixture channels', { timeout: 150_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-ui-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  // Patch before importing the bridge. The keeper also needs this home.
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
      await runExclusive('studio-ui', async () => {
        const session = await openSession({ visibility: 'headless', heldKeys: ['studio-ui'] });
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
