/**
 * Optional integration test: Google Flow through the MCP server, as an AI client uses it, in a real browser without a
 * window. The page is made up (flow-site.mjs), the selectors are those of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { aiClient, bench } from './flow-site.mjs';

test('Flow through the MCP server', { timeout: 300_000 }, async (t) => {
  const { site, outputDir, step, close } = await bench('mcp');
  const project = site.addProject('web-image-bridge');
  const project_url = `${site.origin}/project/${project.id}`;
  const ai = await aiClient();
  const { call, fetched, sent } = ai;
  const picture = (prompt, more = {}) => call('generate_web_image', { prompt, output_dir: outputDir, ...more });
  const video = (prompt, more = {}) => call('generate_web_video', { prompt, resolution: '360p', duration_seconds: 4, output_dir: outputDir, wait_seconds: 1, ...more });

  try {
    await step(t, 'both names of the login check tell the project and the credits', async () => {
      const one = await call('check_media_auth', { provider: 'flow' });
      assert.deepEqual([one.status, one.flow.project, one.flow.credits.amount, one.fix], [{ flow: 'logged_in' }, project_url, 1050, {}]);
      const all = await call('check_web_image_auth');
      assert.deepEqual([all.status.flow, all.status.muse, all.videoLogin], ['logged_in', undefined, undefined], 'nobody misses Muse');
    });

    await step(t, 'a picture that ChatGPT and Gemini cannot make comes from Flow, and takes no credits', async () => {
      const made = await picture('a paper boat', { filename: 'boat' });
      assert.deepEqual([made.actualProvider, made.attemptedProviders, made.savedFiles], ['flow', ['chatgpt', 'gemini', 'flow'], [path.join(outputDir, 'boat.png')]], String(made));
      assert.match(made.fallbackReason, /ChatGPT 未登录.*Gemini 未登录/);
      const two = await picture('two boats', { provider: 'flow', resolution: '2k', count: 2, aspect_ratio: '1:8' });
      assert.deepEqual([two.images?.map((i) => i.width), site.made.at(-1).ratio], [[2752, 2752], '1:8'], String(two));
    });

    await step(t, 'what only Flow can do is asked of nobody else', async () => {
      const before = site.made.length;
      assert.match(await picture('x', { provider: 'gemini', count: 2 }), /^\[INVALID_INPUT\] 只有 Flow 能一次生成多张图片。/);
      assert.match(await picture('x', { resolution: '4k' }), /^\[INVALID_INPUT\] 只有 Flow 能选择清晰度。/, 'the first one is ChatGPT');
      assert.match(await picture('x', { provider: 'flow', mode: 'Pro' }), /^\[INVALID_INPUT\] Flow 没有 mode/);
      assert.equal(site.made.length, before);
    });

    await step(t, 'dry_run: the price, and nothing is sent', async () => {
      const before = site.made.length;
      const price = await video('a boat', { dry_run: true, wait_seconds: 45 });
      assert.deepEqual([price.status, price.provider, price.estimatedCredits, price.charged, price.savedFiles, site.made.length], ['dry_run', 'flow', 4, 'no', [], before], String(price));
      assert.match(price.message, /要用 4 积分.*没有提交/);
      const free = await video('a boat', { dry_run: true, provider: 'muse', resolution: undefined });
      assert.deepEqual([free.status, free.provider, free.estimatedCredits, free.charged], ['dry_run', 'muse', 0, 'no'], String(free));
    });

    await step(t, 'a video: the call comes back at once, the task is fetched when it is ready, and it is sent once', async () => {
      const before = site.made.length;
      site.renderMs = 4000;
      const first = await video('a boat on a lake', { filename: 'lake' });
      assert.deepEqual([first.status, first.savedFiles], ['running', []], String(first));
      assert.match(first.message, new RegExp(`get_media_task（job_id 填 ${first.job_id}）`));
      const again = await video('a boat on a lake', { filename: 'lake' });
      assert.equal(again.job_id, first.job_id, 'the same words again join it');
      const now = await sent(first.job_id);
      assert.deepEqual([now.provider, now.estimatedCredits, now.project_url], ['flow', 4, project_url]);
      const done = await fetched({ job_id: first.job_id });
      assert.deepEqual([done.status, done.provider, done.job_id, done.charged, done.estimatedCredits, done.savedFiles], ['done', 'flow', first.job_id, 'yes', 4, [path.join(outputDir, 'lake.mp4')]], String(done));
      assert.ok(fs.readFileSync(done.savedFiles[0]).equals(site.filmOf(project.cards[0])));
      assert.deepEqual([done.videos.length, done.mediaMeta.bytes, done.markdown.startsWith('[')], [1, done.videos[0].bytes, true]);
      assert.deepEqual(await fetched({ job_id: first.job_id }), done, 'an answer that was lost can be asked for again');
      assert.equal(site.made.length, before + 1);
    });

    await step(t, 'a Flow rejection stops new MCP images and videos even when login is still good', async () => {
      const before = site.made.length;
      site.quirks.answer = { status: 403, reason: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY', toast: '我们发现了一些异常活动。' };
      const rejected = await picture('one last boat', { provider: 'flow' });
      assert.match(rejected, /^\[RECAPTCHA_UNUSUAL_ACTIVITY\][\s\S]*1 分钟后自动恢复/);
      const checked = await call('check_media_auth', { provider: 'flow' });
      assert.equal(checked.status.flow, 'logged_in');
      assert.ok(checked.flow.pausedAt);
      assert.ok(Date.parse(checked.flow.resumesAt) > Date.now());
      assert.match(checked.summary, /暂停提交.*自动恢复/);
      const next = await picture('a different boat', { provider: 'flow', allow_fallback: true });
      assert.match(next, /^\[FLOW_PAUSED\].*未提交生成请求/);
      const blocked = await video('no second request', { provider: 'flow', wait_seconds: 45 });
      assert.match(blocked, /^\[FLOW_PAUSED\][\s\S]*积分：没有扣除/);
      assert.equal(site.made.length, before + 1);
    });
    assert.deepEqual([ai.noise, site.created], [[], 0], 'nothing but answers on stdout');
  } finally {
    await ai.close();
    await close();
  }
});
