/**
 * Optional integration test: the studio with Google Flow. Its service in a process of its own, its page in a real browser
 * without a window, and a made-up site (flow-site.mjs). No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bench } from './flow-site.mjs';

test('the studio with Google Flow', { timeout: 300_000 }, async (t) => {
  const { site, step, close } = await bench('studio', /^studio-page$|-preview$/);
  site.addProject('web-image-bridge');
  const { callStudio, ensureStudio, stopStudio } = await import('../dist/studio/client.js');
  const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
  const { runExclusive } = await import('../dist/browser/queue.js');
  const { flowPause } = await import('../dist/providers/flow-pause.js');
  const { stopSharedBrowser } = await import('../dist/browser/broker.js');

  const state = () => callStudio('state', { muse: true, flow: true });
  /** The newest jobs, when they are as wanted. */
  async function jobs(what, wanted, count = 1) {
    for (const end = Date.now() + 90_000; ; await new Promise((r) => setTimeout(r, 200))) {
      const newest = (await state()).jobs.slice(0, count);
      if (newest.length === count && newest.every(wanted)) return newest;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(newest)}`);
    }
  }
  const drawing = (job) => job.status === 'running' && job.stage === 'drawing';
  const ended = (job) => ['done', 'failed', 'canceled'].includes(job.status);
  /** As after an update, or when nobody has used it for ten minutes. */
  async function startAgain() {
    const { pid } = await ensureStudio();
    assert.equal(await stopStudio(true), true);
    assert.notEqual((await ensureStudio()).pid, pid);
  }

  try {
    await callStudio('check_login', { provider: 'flow' });
    for (const end = Date.now() + 60_000; (await state()).channels.find((c) => c.id === 'flow').login !== 'logged_in';) {
      assert.ok(Date.now() < end, 'the login was not found');
      await new Promise((r) => setTimeout(r, 300));
    }

    await step(t, 'two pictures at once: two requests for one free picture each', async () => {
      await callStudio('save_settings', { imageModels: { flow: 'nano-banana-2.1' } });
      await callStudio('generate', { provider: 'flow', prompt: 'a paper boat', aspectRatio: '4:3', count: 2 });
      const made = await jobs('pictures', ended, 2);
      const { images } = await state();
      assert.deepEqual(made.map((j) => [j.status, j.provider, j.videoJob, j.images.length]), [['done', 'flow', undefined, 1], ['done', 'flow', undefined, 1]], JSON.stringify(made));
      const [a, b] = made.map((j) => images[j.images[0]]);
      assert.ok(!fs.readFileSync(a.path).equals(fs.readFileSync(b.path)), 'each has its own');
      assert.deepEqual(site.made.map((m) => [m.kind, m.count, m.ratio]), [['image', 1, '4:3'], ['image', 1, '4:3']]);
      assert.deepEqual(site.made.map((m) => m.model), ['Nano Banana 2.1', 'Nano Banana 2.1']);
    });

    await step(t, 'a page that does not know of credits never gets a video that takes some', async () => {
      const before = site.made.length;
      const { videoChannel, flow, channels } = await callStudio('state', { muse: true });
      assert.deepEqual([videoChannel, flow, channels.some((c) => c.id === 'flow')], ['gemini', undefined, false]);
      await callStudio('generate', { kind: 'video', provider: 'auto', prompt: 'an old page' });
      const [job] = await jobs('old page', ended);
      assert.deepEqual([job.request.provider, job.error?.code, site.made.length], ['gemini', 'AUTH_REQUIRED', before]);
    });

    await step(t, 'one rejected submission stops the entire Flow batch before the next upload, across restarts', async () => {
      const before = site.made.length;
      const uploads = site.uploads.length;
      const ref = (await state()).jobs.find((j) => j.images.length).images[0];
      site.quirks.answer = { status: 403, reason: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY', toast: '我们发现了一些异常活动。' };
      await callStudio('generate', { provider: 'flow', prompt: 'the remaining boats', count: 4, references: [ref] });
      const stopped = await jobs('stopped', ended, 4);
      assert.deepEqual(stopped.map((j) => j.error?.code).sort(), ['FLOW_PAUSED', 'FLOW_PAUSED', 'FLOW_PAUSED', 'RECAPTCHA_UNUSUAL_ACTIVITY']);
      assert.deepEqual([site.made.length, site.uploads.length], [before + 1, uploads + 1]);
      const { pausedAt } = flowPause;
      assert.ok(pausedAt);
      await startAgain();
      const paused = async () => (await state()).channels.find((c) => c.id === 'flow').pausedAt;
      assert.equal(await paused(), pausedAt);
      await callStudio('clear_cooldown', { provider: 'flow' });
      assert.equal(await paused(), pausedAt);
      await assert.rejects(callStudio('resume_flow', { pausedAt: new Date(0).toISOString() }));
      assert.equal(await paused(), pausedAt);
      // A minute later. Nobody has clicked anything, and what was stopped stays stopped.
      fs.writeFileSync(flowPause.file, JSON.stringify({ pausedAt: new Date(Date.now() - 60_000).toISOString() }), 'utf-8');
      assert.equal(await paused(), undefined);
      assert.deepEqual((await jobs('later', (j) => ended(j), 4)).map((j) => j.error?.code).sort(), stopped.map((j) => j.error?.code).sort());
      assert.deepEqual([site.made.length, site.uploads.length], [before + 1, uploads + 1], 'nothing is replayed');
    });

    const target = resolveBrowser();
    try {
      await runExclusive('studio-page', async () => {
        const session = await openSession({ provider: 'chatgpt', visibility: 'headless', heldKeys: ['studio-page'] });
        const page = await session.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.setDefaultTimeout(60_000);
        const button = (name, within = page) => within.getByRole('button', { name, exact: true });
        const canvas = page.locator('.canvas');
        /** The service has another address and key after each start. */
        async function open() {
          const { port, token } = await ensureStudio();
          await page.addInitScript((t) => sessionStorage.setItem('web-image-studio:token', t), token);
          await page.goto(`http://127.0.0.1:${port}/`);
          await button('视频工作台').click();
        }
        try {
          await step(t, 'the page tells what a video takes, and the video survives the end of the service', async () => {
            const before = site.made.length;
            site.renderMs = 9000;
            await open();
            const form = page.locator('.composer');
            await form.getByText('超过 30 积分就不提交。上次查到还剩 1050 积分。').waitFor();
            assert.equal(await page.locator('#wib-provider option').first().innerText(), '自动选择（用 Flow）');
            await page.locator('#wib-prompt').fill('a boat that comes back');
            await page.locator('#wib-length').selectOption('5');
            await button('开始生成').click();
            const [sent] = await jobs('sent', drawing);
            assert.ok(sent.videoJob, JSON.stringify(sent));
            await startAgain();
            const [done] = await jobs('fetched', ended);
            assert.deepEqual([done.id, done.status, done.provider, done.images.length, site.made.length], [sent.id, 'done', 'flow', 1, before + 1], JSON.stringify(done));
            const { images } = await state();
            const film = images[done.images[0]];
            assert.deepEqual([film.kind, path.basename(path.dirname(film.path))], ['video', 'web-image-bridge']);
            const { seconds, count, ratio } = site.made.at(-1);
            assert.deepEqual([seconds, count, ratio], [5, 1, '16:9']);
          });

          await step(t, 'cancelling asks once it has been sent. What waits for its turn has taken nothing', async () => {
            const before = site.made.length;
            site.renderMs = 60_000;
            await open();
            await callStudio('generate', { kind: 'video', provider: 'flow', model: 'omni-flash-1.2', prompt: 'two of a kind', count: 2 });
            const [second, first] = await jobs('the first one is sent', (job, i) => (i ? drawing(job) : job.videoJob), 2);
            assert.notEqual(first.videoJob, second.videoJob, 'in a batch each is one of its own');
            assert.equal(site.made.at(-1).model, 'Omni 1.2 Flash');
            await button('取消第 2 段').click();
            await jobs('the second one', (job) => job.status === 'canceled' && /没有扣除积分/.test(job.note));
            await button('取消第 1 段').click();
            const question = page.getByRole('dialog', { name: '不再等待这个视频？' });
            await button('不再等待', question).click();
            await button('第 1 段，已取消，查看详情').click();
            await canvas.getByText(/用掉的积分不会因为取消而退回/).waitFor();
            assert.equal(site.made.length, before + 1);
          });
          assert.deepEqual(errors, []);
        } finally {
          await session.close();
        }
      });
    } finally {
      await stopSharedBrowser(target.id);
    }
  } finally {
    await stopStudio(true);
    await close();
  }
});
