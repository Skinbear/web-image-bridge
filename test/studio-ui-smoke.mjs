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
  const checks = [];
  /** 0: large pictures arrive. Otherwise they fail, and this counts the calls from 1. */
  let brokenViews = 0;
  const state = {
    version: JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')).version,
    rev: '1', libraryRev: '1', images: {}, jobs: [], prompts: [], imageCount: 0, browser: 'Chromium',
    channels: ['ChatGPT', 'Gemini', 'Muse'].map((label) => ({
      id: label.toLowerCase(), label, site: 'https://example.invalid', enabled: true, on: { image: true },
      ...(label !== 'ChatGPT' && { on: { image: true, video: true } }),
      ...(label === 'Muse' ? { login: 'logged_out', needsConnection: true } : { login: 'logged_in' }),
    })),
    /** As the service says it: the chosen one, else Flow or Muse, as soon as somebody has signed in to them. */
    get videoChannel() {
      return this.maker(this.channels);
    },
    get clipChannel() {
      return this.maker(this.channels.filter((c) => c.id !== 'flow'));
    },
    maker(channels) {
      const on = channels.filter((c) => c.on.video);
      const ready = on.filter((c) => !c.needsConnection);
      const find = (id) => ready.find((c) => c.id === id);
      return (find(this.settings.preferredVideoProvider) ?? find('flow') ?? find('muse') ?? ready[0] ?? on[0])?.id;
    },
    settings: { imageModels: {}, preferredProvider: 'auto', allowFallback: true, promptPolish: true, timeoutMs: null, outputDir: 'Pictures', fixedBy: {} },
  };
  function call(tool, { op, params }) {
    if (tool === 'query_web_image_studio') {
      if (op === 'state') return state;
      if (op === 'list_images' && params.ids) return { items: params.ids.map((id) => state.images[id]).reverse() };
      if (op === 'list_images') return { items: [], total: 0, tags: [] };
      if (op === 'check_update') return state.update;
      if (op === 'check_login') {
        checks.push(params.provider);
        return state.channels;
      }
      if (op === 'list_models') return params.provider === 'gemini' ? ['Neon', 'Fixture'] : ['Fixture Pro', 'Fixture Lite'];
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
        const { count, paid, ...request } = params;
        const jobs = Array.from({ length: count }, (_, i) => ({
          id: state.rev + '-' + i, batchId: count > 1 ? state.rev : undefined, createdAt: Date.now(), request,
          status: 'running', provider: request.kind === 'video' && request.provider === 'auto' ? state.videoChannel : request.provider, stage: 'drawing', images: [],
        }));
        state.jobs.unshift(...jobs.slice().reverse());
        return jobs;
      }
      if (op === 'cancel_job') {
        const job = state.jobs.find((j) => j.id === params.id);
        job.status = 'canceled';
        if (job.videoJob) job.note = '用掉的积分不会因为取消而退回。';
        return null;
      }
      if (op === 'resume_job') {
        Object.assign(state.jobs.find((j) => j.id === params.id), { status: 'running', stage: 'drawing', open: undefined, error: undefined });
        return null;
      }
      if (op === 'resume_flow') {
        const flow = state.channels.find((c) => c.id === 'flow');
        assert.equal(params.pausedAt, flow.pausedAt);
        delete flow.pausedAt;
        delete flow.resumesAt;
        return null;
      }
      if (op === 'update' || op === 'open') return null;
      if (op === 'save_settings') {
        const { enabled = {}, enabledForVideo = {}, imageModels = {}, ...rest } = params;
        for (const [id, value] of Object.entries(imageModels)) {
          if (value) state.settings.imageModels[id] = value;
          else delete state.settings.imageModels[id];
        }
        for (const c of state.channels) {
          c.on = { ...c.on, ...(c.id in enabled ? { image: enabled[c.id] } : {}), ...(c.id in enabledForVideo ? { video: enabledForVideo[c.id] } : {}) };
        }
        return Object.assign(state.settings, rest);
      }
      if (op === 'save_prompt') {
        state.prompts.unshift({ id: 'prompt' + state.rev, createdAt: Date.now(), ...params });
        return state.prompts[0];
      }
      if (op === 'login') {
        Object.assign(state.channels.find((c) => c.id === params.provider), { login: 'logged_in', needsConnection: undefined });
        return null;
      }
      if (op === 'logout') {
        Object.assign(state.channels.find((c) => c.id === params.provider), { login: 'logged_out', needsConnection: params.provider === 'muse' || undefined });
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
  const button = (name, within = page) => within.getByRole('button', { name, exact: true });
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.goto(pageUrl);
  await page.locator('#wib-provider').selectOption('gemini');
  assert.equal(await page.getByText(/灵感/).count(), 0);
  await button('从网页刷新模型').click();
  await page.locator('select#wib-mode option').filter({ hasText: 'Fixture' }).waitFor({ state: 'attached' });
  await button('模型列表已更新').waitFor();
  await page.locator('select#wib-mode').selectOption('Neon');
  await page.locator('select#wib-reasoning').selectOption('high');
  await page.locator('#wib-provider').selectOption('chatgpt');
  assert.equal(await page.locator('#wib-mode').inputValue(), '');
  await page.locator('#wib-provider').selectOption('gemini');
  assert.deepEqual(await Promise.all(['mode', 'reasoning'].map((id) => page.locator('#wib-' + id).inputValue())), ['Neon', 'high']);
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
  await page.locator('.progress').getByText('成功 1/4').waitFor();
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
  three.note = '没能下载原图，保存的是网页截图。';
  finish(three);
  four.status = 'failed';
  four.error = { code: 'TIMEOUT', reason: '图片生成超时', recovery: [] };
  await page.locator('.inspect img').nth(1).waitFor();
  await page.setViewportSize({ width: 1280, height: 840 });
  await shot('finished');
  brokenViews = 1;
  await button('查看第 3 张').click();
  await page.getByText(three.note).waitFor();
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
  const geminiCard = page.locator('.channel').filter({ hasText: 'Gemini' }).first();
  const settingsModel = (name) => page.getByRole('combobox', { name: name + ' 默认生图模型' });
  await shot('models');
  assert.equal(await settingsModel('Muse').count(), 0);
  assert.ok((await settingsModel('Gemini').locator('option').allTextContents()).includes('Fixture'), await geminiCard.innerHTML());
  await settingsModel('Gemini').selectOption('Fixture');
  await button('放弃修改').click();
  assert.equal(await settingsModel('Gemini').inputValue(), '');
  const logout = geminiCard.getByRole('button', { name: '退出登录' });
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
  await geminiCard.getByText('未登录').waitFor();
  await geminiCard.getByRole('button', { name: '登录', exact: true }).waitFor();
  // Every card has the same words and buttons, whether somebody is signed in or not.
  assert.equal(await page.getByText('未连接').count(), 0);
  const checkOf = (name) => page.locator('.channel').filter({ hasText: name }).first().getByRole('button', { name: '检查状态' });
  assert.equal(await page.locator('.channel').getByRole('button', { name: '检查状态' }).count(), await page.locator('.channel').count());
  for (const name of ['ChatGPT', 'Gemini', 'Muse']) await checkOf(name).click();
  assert.deepEqual(checks, ['chatgpt', 'gemini', 'muse']);
  // Each channel has a browser of its own: the others can be used while the window of one is open.
  const gemini = state.channels.find((c) => c.id === 'gemini');
  const signingIn = (busy) => {
    gemini.busy = busy;
    state.rev = String(+state.rev + 1);
  };
  signingIn('login');
  await geminiCard.getByText('请在弹出的浏览器窗口里登录').waitFor();
  assert.equal(await checkOf('Gemini').isDisabled(), true);
  const chatgptCard = page.locator('.channel').filter({ hasText: 'ChatGPT' }).first();
  assert.deepEqual(await chatgptCard.locator('.channel-actions').getByRole('button').evaluateAll((all) => all.map((b) => b.disabled)), [false, false, false]);
  await shot('signing-in');
  signingIn(undefined);
  await geminiCard.getByText('未登录').waitFor();
  for (const width of [400, 700]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await geminiCard.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await shot(`signed-out-${width}-${colorScheme}`);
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
  gemini.on = { image: false, video: true };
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
  assert.equal(await page.getByRole('switch', { name: /自动换其他渠道/ }).count(), 0);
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

  // Videos have a workbench of their own. Gemini makes them for whoever has not signed in to Muse.
  assert.equal(await page.locator('.channels-now').getByText('Muse').count(), 0, 'who does not use Muse is not told about it at the top');
  await provider.selectOption('muse');
  await page.getByText('Muse 还没有登录，请先登录 example.invalid 的账号。').waitFor();
  await provider.selectOption('chatgpt');
  await button('3:2').click();
  await button('4 张').click();
  const form = page.locator('.composer');
  const history = page.locator('.history li');
  const references = page.locator('.references li');
  const pictures = { prompt: await page.locator('#wib-prompt').inputValue(), entries: await history.count() };
  assert.ok(pictures.prompt && pictures.entries > 1);
  await button('视频工作台').click();
  await form.getByText('Gemini 还没有登录，请先登录 example.invalid 的账号。').waitFor();
  const canvas = page.locator('.canvas');
  const choices = () => provider.locator('option').allInnerTexts();
  const ratios = () => form.locator('.ratios button').allInnerTexts();
  const length = page.locator('#wib-length');
  assert.deepEqual(await choices(), ['自动选择（仅用 Gemini）', 'Gemini（未登录）', 'Muse（未登录）'], 'only channels that make videos');
  assert.deepEqual([await page.locator('#wib-prompt').inputValue(), await references.count(), await history.count()], ['', 0, 0], 'nothing of the pictures is here');
  assert.equal(await page.locator('.model-picker, .ground, .thirds').count(), 0, 'nor their choices and tools');
  assert.equal(await button('1 段').getAttribute('aria-pressed'), 'true');
  await canvas.getByText('先登录一个渠道').waitFor();
  await shot('video-login-any');
  await button('登录 Gemini', form).click();
  await page.getByText('创作第一段视频').waitFor();
  // What Gemini decides by itself is not offered and not sent. The form keeps it for another channel.
  assert.deepEqual([await ratios(), await length.isDisabled(), await length.locator('option').allInnerTexts()], [['默认', '16:9', '9:16'], true, ['由 Gemini 决定，不能指定']]);
  await provider.selectOption('muse');
  assert.equal(await button('请先登录 Muse').isDisabled(), true);
  assert.deepEqual(await ratios(), ['默认', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
  await button('1:1').click();
  await length.selectOption('6');
  await provider.selectOption('auto');
  assert.equal(await button('默认').getAttribute('aria-pressed'), 'true');
  await page.locator('#wib-prompt').fill('纸船');
  await button('开始生成').click();
  await button('取消任务').waitFor();
  assert.deepEqual(JSON.parse(JSON.stringify(writes.at(-1))), { op: 'generate', params: { kind: 'video', provider: 'auto', prompt: '纸船', references: [], count: 1 } });
  for (const width of [400, 700]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await page.locator('.composer .fields').evaluate((el) => el.scrollWidth <= el.clientWidth), `${width}`);
      await length.scrollIntoViewIfNeeded();
      await shot(`video-gemini-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  // Its login has run out. Muse is not signed in to, either, but nobody has asked for it.
  Object.assign(state.jobs[0], { status: 'failed', error: { code: 'AUTH_REQUIRED', reason: 'gemini 未登录或登录已过期', recovery: [] } });
  gemini.login = 'logged_out';
  state.rev = String(+state.rev + 1);
  await canvas.getByText('gemini 未登录或登录已过期').waitFor();
  assert.deepEqual(await canvas.getByRole('button', { name: /^登录/ }).allInnerTexts(), ['登录 Gemini']);
  await shot('video-gemini-login');
  await button('登录 Gemini', canvas).click();
  await button('登录 Gemini', canvas).waitFor({ state: 'detached' });
  state.jobs.shift();
  state.rev = String(+state.rev + 1);
  await page.getByText('创作第一段视频').waitFor();
  await provider.selectOption('muse');
  assert.deepEqual([await button('1:1').getAttribute('aria-pressed'), await length.inputValue()], ['true', '6']);
  await button('默认').click();
  await length.selectOption('');
  await provider.selectOption('auto');
  await page.locator('#wib-prompt').fill('');

  // Without Gemini only Muse is left, which asks for a login first.
  await button('设置').click();
  const list = page.getByRole('list', { name: '渠道列表' });
  const card = (channel) => list.getByRole('listitem', { name: channel, exact: true });
  const turn = (name, channel = 'Muse') => card(channel).getByRole('switch', { name: channel + ' ' + name });
  assert.deepEqual(await list.locator('.channel strong').allInnerTexts(), ['ChatGPT', 'Gemini', 'Muse']);
  assert.equal(await turn('视频渠道', 'ChatGPT').count(), 0);
  assert.equal(await list.getByRole('switch').count(), 5);
  const help = page.getByText('渠道说明', { exact: true });
  const explanation = page.getByText('Gemini 视频需要账号具备相应的生成权限。');
  assert.equal(await explanation.isVisible(), false);
  await help.click();
  await explanation.waitFor();
  await help.click();
  await turn('视频渠道', 'Gemini').uncheck();
  await button('保存设置').click();
  await card('Gemini').getByText('已停用').waitFor();
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { enabledForVideo: { gemini: false } } });
  await button('视频工作台').click();
  await form.getByText('Muse 还没有登录，请先登录 example.invalid 的账号。').waitFor();
  assert.deepEqual(await choices(), ['自动选择（仅用 Muse）', 'Muse（未登录）']);
  assert.equal(await button('请先登录 Muse').isDisabled(), true);
  await canvas.getByText('先登录 Muse').waitFor();
  await shot('video-login');
  await button('登录 Muse', form).click();
  await page.getByText('创作第一段视频').waitFor();
  assert.deepEqual(writes.at(-1), { op: 'login', params: { provider: 'muse' } });
  await shot('video-empty');

  // One Muse row with independent switches and a shared login.
  await button('设置').click();
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 1100 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const boxes = await page.locator('.channel').evaluateAll((all) => all.map((c) => ({ width: Math.round(c.getBoundingClientRect().width), fits: c.scrollWidth <= c.clientWidth })));
      assert.ok(boxes.every((b) => b.fits && b.width === boxes[0].width), JSON.stringify({ width, boxes }));
      await shot(`channels-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  await turn('视频渠道').uncheck();
  assert.equal(await turn('生图渠道').isChecked(), true);
  await button('保存设置').click();
  await page.locator('.channel-panel:not([disabled])').waitFor();
  assert.equal(await turn('视频渠道').isChecked(), false);
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { enabledForVideo: { muse: false } } });
  await card('Muse').getByText('已登录').waitFor();
  await button('视频工作台').click();
  await canvas.getByText('没有启用的视频渠道').waitFor();
  assert.equal(await provider.isDisabled(), true);
  assert.equal(await button('请先启用视频渠道').isDisabled(), true);
  await shot('video-off');
  await button('图片工作台').click();
  assert.deepEqual((await choices()).filter((c) => /Muse/.test(c)), ['Muse'], 'pictures still have it');
  await button('视频工作台').click();
  await button('去设置', form).click();
  await turn('视频渠道').check();
  await turn('生图渠道').uncheck();
  await button('保存设置').click();
  await page.locator('.channel-panel:not([disabled])').waitFor();
  assert.equal(await turn('生图渠道').isChecked(), false);
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { enabled: { muse: false }, enabledForVideo: { muse: true } } });
  await button('图片工作台').click();
  assert.equal((await choices()).some((c) => /Muse/.test(c)), false);
  await button('视频工作台').click();
  await page.getByText('创作第一段视频').waitFor();
  assert.deepEqual(await choices(), ['自动选择（仅用 Muse）', 'Muse']);
  await provider.selectOption('muse');
  // All channels for pictures off, too. What was written stays, and videos go on.
  await button('设置').click();
  const chatgpt = turn('生图渠道', 'ChatGPT');
  await chatgpt.uncheck();
  await button('保存设置').click();
  await card('ChatGPT').getByText('已停用').waitFor();
  await shot('channels-off');
  await button('图片工作台').click();
  await form.getByText('生图渠道都已停用，启用后才能生成。').waitFor();
  assert.equal(await button('请先启用生图渠道').isDisabled(), true);
  assert.equal(await page.locator('.model-picker').count(), 0);
  assert.equal(await page.locator('#wib-prompt').inputValue(), pictures.prompt);
  await shot('pictures-off');
  await button('去设置', form).click();
  // Muse alone: nothing to choose from, and it is said when its login is missing.
  await turn('生图渠道').check();
  await button('保存设置').click();
  await card('Muse').getByText('已登录').waitFor();
  await button('图片工作台').click();
  await provider.selectOption('auto');
  assert.equal(await form.locator('.model-picker').count(), 0, 'no model controls for Muse');
  await button('设置').click();
  await turn('生图渠道').uncheck();
  await chatgpt.check();
  await button('保存设置').click();
  await card('ChatGPT').getByText('已登录').waitFor();
  await button('图片工作台').click();
  await provider.selectOption('chatgpt');
  await button('视频工作台').click();
  // One starts from a picture. What is in the other form stays there.
  await button('图片工作台').click();
  await history.last().getByRole('button').click();
  await button('修改后再试').waitFor();
  await history.nth(1).getByRole('button').click();
  await button('查看第 1 张').click();
  await button('用这张图生成视频').click();
  assert.equal(await button('视频工作台').getAttribute('aria-current'), 'page');
  assert.deepEqual(await references.evaluateAll((items) => items.map((i) => i.title)), ['first.png']);
  await page.locator('#wib-prompt').fill('纸船漂过湖面，镜头慢慢拉远');
  await button('9:16').click();
  await button('收藏', form).click();
  await page.locator('#wib-length').selectOption('6');
  await button('2 段').click();
  await button('开始生成').click();
  await button('取消第 2 段').waitFor();
  assert.deepEqual(JSON.parse(JSON.stringify(writes.at(-1))), { op: 'generate', params: {
    kind: 'video', provider: 'muse', durationSec: 6, prompt: '纸船漂过湖面，镜头慢慢拉远', aspectRatio: '9:16', references: [one.id], count: 2,
  } });
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const tiles = await page.locator('.drawing').evaluateAll(async (all) => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return all.map((t) => t.getBoundingClientRect().width / t.getBoundingClientRect().height);
      });
      assert.ok(tiles.length === 2 && tiles.every((ratio) => Math.abs(ratio - 9 / 16) < 0.02), JSON.stringify({ width, tiles }));
      for (const part of ['.workbench', '.composer .fields']) assert.ok(await page.locator(part).evaluate((el) => el.scrollWidth <= el.clientWidth), `${part} at ${width}`);
      await page.locator('#wib-length').scrollIntoViewIfNeeded();
      await shot(`video-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  const [clip] = state.jobs.slice(0, 2).reverse();
  finish(clip);
  await button('查看第 1 段').click();
  // This page may not load a video: a still, and the player of the computer.
  await page.locator('.film img').waitFor();
  assert.equal(await page.locator('video').count(), 0);
  await shot('video-claude');
  await button('用电脑上的播放器打开').click();
  await page.waitForFunction(() => true);
  assert.deepEqual(writes.at(-1), { op: 'open', params: { target: 'player', id: clip.id } });
  assert.equal(await button('放大').count(), 0, 'nothing to zoom');
  const calls = writes.length;
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'boat.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(100) });
  await page.getByText('在 Claude 里不能上传视频').waitFor();
  assert.equal(writes.length, calls);
  await button('续写或修改这个视频').click();
  assert.equal(await references.count(), 1, 'the clip alone, not the picture it was made from');
  // Gemini is back. It gives the video the shape of the clip, and takes only one.
  gemini.on = { ...gemini.on, video: true };
  finish(state.jobs[0]);
  state.jobs.unshift({
    id: 'many', createdAt: Date.now(), status: 'failed', provider: 'gemini', images: [], error: { code: 'TIMEOUT', reason: '等待 gemini 生成视频超时', recovery: [] },
    request: { kind: 'video', provider: 'gemini', prompt: '接着往前漂', references: [clip.id, state.jobs[0].id] },
  });
  await provider.locator('option', { hasText: 'Gemini' }).waitFor({ state: 'attached' });
  assert.deepEqual(await choices(), ['自动选择（用 Muse）', 'Gemini', 'Muse'], 'the service says who makes it');
  await provider.selectOption('gemini');
  assert.deepEqual(await ratios(), ['跟随参考视频']);
  assert.equal(await button('开始生成').isEnabled(), true);
  await history.first().getByRole('button').click();
  await button('修改后再试').click();
  await form.getByText('最多 5 张图片和 1 段视频').waitFor();
  assert.deepEqual([await references.count(), await button('请减少参考文件').isDisabled()], [2, true]);
  await shot('video-gemini-clips');
  await references.first().getByRole('button').click();
  assert.equal(await button('开始生成').isEnabled(), true);
  // Back to pictures: everything is as it was left, on the canvas too.
  await button('图片工作台').click();
  assert.equal(await page.locator('#wib-prompt').inputValue(), pictures.prompt);
  assert.equal(await provider.inputValue(), 'chatgpt');
  assert.equal(await button('4 张').getAttribute('aria-pressed'), 'true');
  assert.equal(await references.count(), 2);
  assert.equal(await history.count(), pictures.entries);
  await page.locator('.picture').waitFor();
  await shot('pictures-again');
  // A saved prompt goes back to the workbench it came from.
  await button('收藏', page.locator('.top')).click();
  await page.getByRole('button', { name: /^提示词/ }).click();
  await page.getByText(/^视频 · 9:16/).waitFor();
  await shot('prompts');
  await button('使用').click();
  assert.equal(await button('视频工作台').getAttribute('aria-current'), 'page');

  // The channel for videos can be chosen like the one for pictures. A service that does not know this yet is not asked for it.
  await button('设置').click();
  const byDefault = (noun) => page.getByLabel(noun + '默认渠道');
  const offered = (noun) => byDefault(noun).locator('option').evaluateAll((all) => all.map((o) => o.label + (o.disabled ? ' (off)' : '')));
  const settings = async (now) => {
    Object.assign(state.settings, now);
    state.rev = String(+state.rev + 1);
  };
  assert.deepEqual(await offered('图片'), ['自动（ChatGPT 优先）', 'ChatGPT', 'Gemini (off)', 'Muse (off)']);
  assert.equal(await byDefault('视频').count(), 0);
  await settings({ preferredVideoProvider: 'auto' });
  await byDefault('视频').waitFor();
  assert.deepEqual(await offered('视频'), ['自动（用 Muse）', 'Gemini', 'Muse'], 'only channels that make videos');
  await turn('视频渠道', 'Muse').uncheck();
  assert.deepEqual(await offered('视频'), ['自动（用 Gemini）', 'Gemini', 'Muse (off)'], 'follows the switches at once');
  await button('放弃修改').click();
  assert.equal(await button('保存设置').isDisabled(), true);
  await byDefault('视频').selectOption('gemini');
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await page.locator('.settings').evaluate((el) => el.scrollWidth <= el.clientWidth), `${width}`);
      await byDefault('视频').scrollIntoViewIfNeeded();
      await shot(`defaults-${width}-${colorScheme}`);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await button('保存设置').click();
  await page.getByText('设置已保存').first().waitFor();
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { preferredVideoProvider: 'gemini' } });
  assert.deepEqual([await byDefault('视频').inputValue(), await byDefault('图片').inputValue()], ['gemini', 'auto']);
  // The workbench says it, and offers what this channel can do. The form still holds a clip.
  await button('视频工作台').click();
  await provider.selectOption('auto');
  assert.deepEqual(await choices(), ['自动选择（用 Gemini）', 'Gemini', 'Muse']);
  assert.deepEqual([await ratios(), await length.isDisabled()], [['跟随参考视频'], true]);
  // Chosen, but signed out in the meantime: the page shows who makes the videos now.
  await button('设置').click();
  state.channels.find((c) => c.id === 'muse').needsConnection = true;
  await settings({ preferredVideoProvider: 'muse' });
  await byDefault('视频').locator('option', { hasText: '用 Gemini' }).waitFor({ state: 'attached' });
  assert.deepEqual([await byDefault('视频').inputValue(), await offered('视频')], ['auto', ['自动（用 Gemini）', 'Gemini', 'Muse (off)']]);
  await settings({ fixedBy: { preferredVideoProvider: 'DEFAULT_VIDEO_PROVIDER_ORDER' } });
  await page.getByText('由环境变量 DEFAULT_VIDEO_PROVIDER_ORDER 决定。').waitFor();
  assert.deepEqual([await byDefault('视频').isDisabled(), await byDefault('图片').isDisabled()], [true, false]);
  for (const job of state.jobs) if (job.status === 'running') job.status = 'canceled';
  await settings({});
  await button('ChatGPT 从网页刷新模型').click();
  assert.equal(await settingsModel('Gemini').locator('option').filter({ hasText: 'Fixture' }).count(), 0, 'logging out drops the cached menu');
  await button('Gemini 从网页刷新模型').click();
  await settingsModel('ChatGPT').locator('option').filter({ hasText: 'Fixture Pro' }).waitFor({ state: 'attached' });
  await settingsModel('ChatGPT').selectOption('Fixture Pro');
  await settingsModel('Gemini').selectOption('Fixture');
  await button('保存设置').click();
  await page.locator('.channel-panel:not([disabled])').waitFor();
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { imageModels: { chatgpt: 'Fixture Pro', gemini: 'Fixture' } } });
  await button('图片工作台').click();
  await provider.selectOption('auto');
  await provider.selectOption('chatgpt');
  assert.equal(await page.locator('#wib-mode').inputValue(), 'Fixture Pro');
  await provider.selectOption('auto');
  assert.deepEqual(await page.locator('#wib-mode optgroup').evaluateAll((groups) => groups.map((g) => g.label)), ['ChatGPT']);
  await page.locator('#wib-mode').selectOption('Fixture Lite');
  assert.equal(await provider.inputValue(), 'chatgpt', 'choosing a model in automatic mode selects its channel');
  assert.equal(await page.locator('#wib-mode').inputValue(), 'Fixture Lite');
  await page.locator('#wib-mode').selectOption('');
  await button('开始生成').click();
  assert.equal(writes.at(-1).params.mode, '', 'a website override beats a saved default');
  await button('设置').click();
  await settingsModel('ChatGPT').selectOption('');
  await button('保存设置').click();
  assert.deepEqual(writes.at(-1), { op: 'save_settings', params: { imageModels: { chatgpt: null } } });
  assert.equal(state.settings.imageModels.gemini, 'Fixture');


  // Flow: its pictures take no credits, its videos do. The page says so wherever one of them can be made.
  Object.assign(state.channels.find((c) => c.id === 'muse'), { needsConnection: undefined, login: 'logged_in' });
  state.channels.splice(2, 0, { id: 'flow', label: 'Flow', site: 'https://flow.invalid', enabled: true, on: { image: true, video: true }, login: 'logged_in', videoCooldown: 'Flow 冷却剩余约 9 分钟' });
  state.flow = { most: 30, left: 1050, folder: 'My Videos' };
  await settings({ preferredVideoProvider: 'auto', fixedBy: {} });
  const flowRow = card('Flow');
  await flowRow.getByText('图片不用积分 · 视频每段上限 30 积分 · 上次余额 1050 积分').waitFor();
  await flowRow.getByText(/视频 · Flow 冷却剩余约 9 分钟/).waitFor();
  assert.deepEqual(await list.locator('.channel strong').allInnerTexts(), ['ChatGPT', 'Gemini', 'Flow', 'Muse']);
  assert.equal(await flowRow.getByRole('switch').count(), 2);
  assert.equal(await flowRow.getByRole('button', { name: /登录/ }).count(), 2);
  await help.click();
  await page.getByText(/视频保存在 My Videos/).waitFor();
  await help.click();
  assert.equal(await settingsModel('Flow').inputValue(), 'nano-banana-3');
  await settingsModel('Flow').selectOption('nano-banana-2.1');
  await button('保存设置').click();
  await page.locator('.channel-panel:not([disabled])').waitFor();
  assert.equal(state.settings.imageModels.flow, 'nano-banana-2.1');
  assert.deepEqual(await offered('视频'), ['自动（用 Flow）', 'Gemini', 'Flow', 'Muse']);
  state.flow = { most: 0, folder: 'My Videos' };
  await settings({});
  await byDefault('视频').locator('option', { hasText: '自动（用 Muse）' }).waitFor({ state: 'attached' });
  await flowRow.getByText(/视频积分支出已关闭/).waitFor();
  state.flow = { most: 30, left: 1050, folder: 'My Videos' };
  delete state.channels[2].videoCooldown;
  const pausedAt = new Date().toISOString();
  Object.assign(state.channels[2], { pausedAt, resumesAt: new Date(Date.now() + 60_000).toISOString() });
  state.imageChannel = 'flow';
  await settings({});
  await flowRow.getByText(/视频每段上限 30 积分/).waitFor();
  await flowRow.getByText('已暂停提交', { exact: true }).waitFor();
  await flowRow.getByText(/1 分钟内自动恢复，不用操作/).waitFor();
  assert.equal(await button('恢复提交', flowRow).count(), 0);
  assert.equal(await flowRow.getByText(/冷却剩余/).count(), 0);
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 1100 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const boxes = await page.locator('.channel').evaluateAll((all) => all.map((c) => ({ width: Math.round(c.getBoundingClientRect().width), fits: c.scrollWidth <= c.clientWidth })));
      assert.ok(boxes.every((b) => b.fits && b.width === boxes[0].width), JSON.stringify({ width, boxes }));
      await flowRow.scrollIntoViewIfNeeded();
      await shot(`flow-settings-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  await button('图片工作台').click();
  await provider.selectOption('auto');
  assert.ok(await button('Flow 已暂停提交').isDisabled());
  await provider.selectOption('chatgpt');
  assert.equal(await button('Flow 已暂停提交').count(), 0);
  await button('视频工作台').click();
  await provider.selectOption('flow');
  assert.ok(await button('Flow 已暂停提交').isDisabled());
  await form.getByText(/已暂停提交，1 分钟内自动恢复，不用操作/).waitFor();
  // The pause ends by itself: the page needs no click of anybody.
  const written = writes.length;
  delete state.channels[2].pausedAt;
  delete state.channels[2].resumesAt;
  state.rev = String(+state.rev + 1);
  await button('Flow 已暂停提交').waitFor({ state: 'detached' });
  assert.equal(writes.length, written);
  await button('管理渠道').click();
  await flowRow.getByText(/视频每段上限 30 积分/).waitFor();
  // Only a damaged record has no end.
  state.channels[2].pausedAt = pausedAt;
  await settings({});
  const resume = page.getByRole('dialog', { name: '恢复 Flow 提交？' });
  await button('恢复提交', flowRow).click();
  await button('取消', resume).click();
  assert.equal(state.channels[2].pausedAt, pausedAt);
  await button('恢复提交', flowRow).click();
  await button('确认恢复', resume).click();
  await button('恢复提交', flowRow).waitFor({ state: 'detached' });
  assert.deepEqual(writes.at(-1), { op: 'resume_flow', params: { pausedAt } });
  delete state.imageChannel;
  await button('视频工作台').click();
  await provider.selectOption('auto');
  // The form still holds a clip, which Flow does not take.
  assert.equal((await choices())[0], '自动选择（用 Muse）');
  await provider.selectOption('flow');
  await form.getByText('最多 10 张图片，不能用视频').waitFor();
  assert.equal(await button('请减少参考文件').isDisabled(), true);
  await references.first().getByRole('button').click();
  await form.getByText('可不加；只能用图片').waitFor();
  const flowModel = page.getByRole('combobox', { name: '视频模型' });
  await flowModel.selectOption('veo-3.1-lite');
  assert.deepEqual(await length.locator('option').evaluateAll((all) => all.slice(1).map((o) => o.value)), ['4', '6', '8']);
  await flowModel.selectOption('omni-flash-1.2');
  assert.equal(await length.locator('option[value="11"]').count(), 1);
  await provider.selectOption('auto');
  assert.equal(await flowModel.count(), 0);
  assert.deepEqual(await choices(), ['自动选择（用 Flow）', 'Gemini', 'Flow', 'Muse']);
  await form.getByText('每段视频都要用账号里的积分').waitFor();
  assert.deepEqual(await ratios(), ['默认', '16:9', '9:16']);
  assert.deepEqual(await length.locator('option').evaluateAll((all) => all.slice(1).map((o) => o.value)), Array.from({ length: 13 }, (_, i) => String(i + 3)));
  assert.equal(await length.locator('option').first().innerText(), '默认（8 秒）');
  for (const width of [400, 700, 1280]) {
    await page.setViewportSize({ width, height: 840 });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      assert.ok(await page.locator('.composer .fields').evaluate((el) => el.scrollWidth <= el.clientWidth), `${width}`);
      await length.scrollIntoViewIfNeeded();
      await shot(`flow-video-${width}-${colorScheme}`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.emulateMedia({ colorScheme: 'light' });
  await button('1 段').click();
  await page.locator('#wib-prompt').fill('纸船');
  await button('开始生成').click();
  await button('取消任务').waitFor();
  assert.equal(writes.at(-1).params.paid, true);
  assert.equal(writes.at(-1).params.model, undefined, 'an explicit model cannot leak into automatic routing');
  // Nothing has been sent yet: it is cancelled at once.
  const cancelled = () => writes.filter(({ op }) => op === 'cancel_job').length;
  const task = (now) => {
    Object.assign(state.jobs[0], now);
    state.rev = String(+state.rev + 1);
  };
  const cancels = cancelled();
  task({ videoJob: 'paid', stage: 'typing' });
  await page.locator('.progress').getByText('填写提示词').waitFor();
  await button('取消任务').click();
  await canvas.getByText('任务已取消').waitFor();
  assert.equal(cancelled(), cancels + 1);
  task({ status: 'running', stage: 'drawing', note: undefined });
  await button('取消任务').click();
  const question = page.getByRole('dialog', { name: '不再等待这个视频？' });
  await question.getByText(/用掉的积分不会退回/).waitFor();
  await shot('flow-cancel');
  await question.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(cancelled(), cancels + 1, 'the question was answered with no');
  await button('取消任务').click();
  await button('不再等待', question).click();
  await canvas.getByText('用掉的积分不会因为取消而退回。').waitFor();
  assert.equal(cancelled(), cancels + 2);
  // Paid for and not received: it can be fetched, and there is no button that would pay for another one.
  task({ status: 'failed', note: undefined, open: true, error: { code: 'DOWNLOAD_FAILED', reason: '保存到本地失败。', credits: '积分：已经扣除，不要重新提交。', recovery: ['取回：在终端运行 node cli.js'] } });
  await canvas.getByText('积分：已经扣除，不要重新提交。').waitFor();
  assert.deepEqual([await button('再试一次', canvas).count(), await canvas.getByText('在终端运行').count()], [0, 0]);
  await shot('flow-open');
  await button('取回视频').click();
  await button('取消任务').waitFor();
  assert.deepEqual(writes.at(-1), { op: 'resume_job', params: { id: state.jobs[0].id } });
  // The static Flow picker uses model, not another channel's mode.
  await button('图片工作台').click();
  await provider.selectOption('flow');
  assert.equal(await page.locator('#wib-mode').inputValue(), 'nano-banana-2.1');
  assert.equal(await page.locator('#wib-reasoning').count(), 0);
  await page.locator('#wib-mode').selectOption('nano-banana-2-lite');
  await button('4 张').click();
  await button('开始生成').click();
  assert.equal(writes.at(-1).params.model, 'nano-banana-2-lite');
  assert.equal(writes.at(-1).params.mode, undefined);
  assert.equal(writes.at(-1).params.paid, undefined);

  // A refusal or a task stopped locally must never offer a one-click retry.
  state.channels[2].pausedAt = new Date().toISOString();
  await button('取消第 4 张').waitFor();
  for (const [i, job] of state.jobs.slice(0, 4).reverse().entries()) {
    job.status = 'failed';
    job.error = { code: i ? 'FLOW_PAUSED' : 'RECAPTCHA_UNUSUAL_ACTIVITY', reason: i ? '本机已拦下这个任务。' : 'Flow 报告了异常活动。', recovery: ['请手动确认网页已恢复正常。'] };
  }
  state.rev = String(+state.rev + 1);
  await button('第 1 张，异常活动，查看详情').waitFor();
  assert.equal(await canvas.getByRole('button', { name: /未提交，查看详情/ }).count(), 3);
  await button('第 1 张，异常活动，查看详情').click();
  await button('查看渠道', canvas).waitFor();
  assert.equal(await button('再试一次', canvas).count(), 0);
  assert.equal(await button('修改后再试', canvas).count(), 0);
  assert.ok(await button('Flow 已暂停提交').isDisabled());
  await button('返回本批图片').click();
  await button('第 2 张，未提交，查看详情').click();
  await canvas.getByText('本机已拦下这个任务。').waitFor();
  assert.equal(await button('再试一次', canvas).count(), 0);
  await button('查看渠道', canvas).click();
  await flowRow.getByText(/请先手动打开 Flow/).waitFor();
  await button('恢复提交', flowRow).waitFor();
  // Extra sites need only one row each and the rest of settings stays reachable.
  for (let i = 0; i < 8; i++) state.channels.push({ id: 'extra' + i, label: '示例 ' + i, on: { image: true }, login: 'logged_in' });
  await settings({});
  await list.locator('.channel').nth(11).waitFor();
  assert.ok(await list.evaluate((el) => el.scrollHeight > el.clientHeight && el.clientHeight <= 420));
  await button('视频', page.getByRole('group', { name: '筛选渠道' })).click();
  assert.equal(await list.locator('.channel').count(), 3);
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
        const session = await openSession({ provider: 'chatgpt', visibility: 'headless', heldKeys: ['studio-ui'] });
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
