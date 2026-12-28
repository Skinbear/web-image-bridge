/**
 * Optional integration test: what becomes of a video of Google Flow when the AI client is started again, cancels it or
 * asks twice. In a real browser without a window, with a made-up page (flow-site.mjs). No account is used.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { aiClient, bench } from './flow-site.mjs';

test('tasks of the MCP server', { timeout: 300_000 }, async (t) => {
  const { site, outputDir, step, close } = await bench('task');
  const project = site.addProject('web-image-bridge');
  const ai = await aiClient();
  const { call, fetched, sent } = ai;
  const video = (prompt, more = {}) => call('generate_web_video', { provider: 'flow', prompt, resolution: '360p', duration_seconds: 4, output_dir: outputDir, wait_seconds: 1, ...more });

  try {
    await call('check_media_auth', { provider: 'flow' });

    await step(t, 'started again while the video is being made: it is found by its project', async () => {
      site.renderMs = 9000;
      const { job_id } = await video('a boat at night', { filename: 'night' });
      await sent(job_id);
      await ai.open();
      const { tasks: [task] } = await call('get_media_task');
      assert.deepEqual([task.job_id, task.status, task.charged, task.prompt], [job_id, 'running', 'yes', 'a boat at night']);
      const done = await fetched({ project_url: `https://flow.google.com/project/${project.id}?tab=1` });
      assert.deepEqual([done.status, done.job_id, done.charged, done.savedFiles, site.made.length], ['done', job_id, 'yes', [path.join(outputDir, 'night.mp4')], 1], String(done));
      assert.match(await call('get_media_task', { project_url: 'https://flow.google.com/project/somebody-elses' }), /^\[INVALID_INPUT\] 这个项目里没有找到/);
      assert.match(await call('get_media_task', { job_id: 'zzzzzzzzzzzz' }), /^\[INVALID_INPUT\] 没有找到这个任务/);
    });

    await step(t, 'cancelled after it was sent: the waiting ends, and nobody promises that the credits come back', async () => {
      const before = site.made.length;
      site.renderMs = 60_000;
      const { job_id } = await video('a boat that is not wanted');
      await sent(job_id);
      const waiting = call('get_media_task', { job_id, wait_seconds: 40 });
      const gone = await call('cancel_media_task', { job_id });
      assert.deepEqual([gone.status, gone.charged, gone.job_id], ['canceled', 'yes', job_id], String(gone));
      assert.match(gone.message, /已经提交，Flow 会继续生成，用掉的积分不会因为取消而退回/);
      assert.equal((await waiting).status, 'canceled', 'whoever waits hears it, too');
      assert.equal((await call('get_media_task', { job_id })).status, 'canceled');
      assert.equal(site.made.length, before + 1);
      // Now the same words are a new wish. It is cancelled before its turn has come.
      const next = await video('a boat that is not wanted');
      assert.notEqual(next.job_id, job_id);
      const nothing = await call('cancel_media_task', { job_id: next.job_id });
      assert.deepEqual([nothing.status, nothing.charged, site.made.length], ['canceled', 'no', before + 1], String(nothing));
      assert.match(nothing.message, /没有扣除积分/);
      assert.match(await call('cancel_media_task', { job_id: 'zzzzzzzzzzzz' }), /^\[INVALID_INPUT\] 没有找到这个任务/);
    });

    await step(t, 'one idempotency_key, one video: also after it is done, but not for other words', async () => {
      const before = site.made.length;
      const key = { idempotency_key: 'shot-1', wait_seconds: 45 };
      const first = await video('a boat with a key', key);
      assert.equal(first.status, 'done', String(first));
      assert.deepEqual(await video('a boat with a key', key), first);
      assert.match(await video('another boat with this key', key), /^\[INVALID_INPUT\] 这个 idempotency_key 已经用在另一个视频上/);
      await ai.open();
      const later = await video('a boat with a key', key);
      assert.deepEqual([later.status, later.job_id, later.savedFiles, site.made.length], ['done', first.job_id, first.savedFiles, before + 1], String(later));
    });

    assert.deepEqual([ai.noise, site.created], [[], 0], 'nothing but answers on stdout');
  } finally {
    await ai.close();
    await close();
  }
});
