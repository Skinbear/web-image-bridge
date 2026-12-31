/**
 * Optional integration test: videos of Google Flow, from the price to the file, in a real browser without a window and
 * in several processes. The page is made up (flow-site.mjs), the selectors are those of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { bench, png } from './flow-site.mjs';

test('videos of Flow', { timeout: 300_000 }, async (t) => {
  const { site, outputDir, state, cli, step, close } = await bench('video');
  const { FlowProvider } = await import('../dist/providers/flow.js');
  const { flowPause } = await import('../dist/providers/flow-pause.js');
  const { videoJobs, videoRequest } = await import('../dist/runner.js');
  const jobs = videoJobs(new FlowProvider(), {}, { render: 20_000, look: 4000, poll: 200, gap: [0, 0], page: 30_000, long: 60_000 });
  const wish = (prompt, more = {}) => videoRequest({ prompt, outputDir, ...more });
  const run = async (prompt, more) => jobs.wait((await jobs.start(wish(prompt, more))).jobId);
  const facts = (job) => [job.status, job.charged, job.errorCode].filter(Boolean).join(' ');
  const succeeded = (job) => assert.equal(facts(job), 'done yes', String(job.errorMessage));
  const last = () => {
    const { request, project, ...rest } = site.made.at(-1);
    assert.equal(project, site.projects[0].id);
    return rest;
  };
  const newest = () => site.filmOf(site.projects[0].cards[0]);
  const boat = ['-P', 'flow', '-p', 'a paper boat', '--model', 'omni-flash-1.2', '--resolution', '360p', '--duration', '4', '-o', outputDir];

  try {
    site.addProject('12月 24 - 09:00');
    site.addProject('web-image-bridge');

    await step(t, 'status: signed in, the project and the credits, without sending or changing anything', async () => {
      const { out, err } = await cli('status', '--check', '-P', 'flow', '--json');
      const { login, flow, fix } = JSON.parse(out || err);
      const { at, ...credits } = flow.credits;
      assert.deepEqual([login, fix], [{ flow: 'logged_in' }, undefined]);
      assert.deepEqual([flow.project, credits], [`${site.origin}/project/${site.projects[0].id}`, { amount: 1050, plan: 'PRO' }]);
      assert.ok(Date.now() - Date.parse(at) < 60_000);
    });

    await step(t, '--dry-run: the price of the page, and nothing is sent', async () => {
      const { out, err, code } = await cli('video', ...boat, '--dry-run', '--json');
      assert.equal(code, 0, err);
      const { estimatedCredits, charged, savedFiles, notes } = JSON.parse(out);
      assert.deepEqual([estimatedCredits, charged, savedFiles, site.made], [4, 'no', [], []]);
      assert.match(notes, /omni-flash-1\.2, 360p, 16:9, 4 s, x1/);
    });

    await step(t, '--no-wait sends it once, and another process can fetch it even while new submissions are paused', async () => {
      const { out, err, code } = await cli('video', ...boat, '-f', 'boat', '--max-credits', '4', '--no-wait', '--json');
      assert.equal(code, 0, err);
      const { status, charged, jobId, projectUrl } = JSON.parse(out);
      assert.deepEqual([status, charged, projectUrl], ['running', 'yes', `${site.origin}/project/${site.projects[0].id}`]);
      assert.deepEqual(last(), { kind: 'video', type: 'ingredients', ratio: '16:9', model: 'Omni 1.2 Flash', size: '360p', seconds: 4, count: 1, prompt: 'a paper boat', files: [] });
      await flowPause.pause();
      const later = await cli('video-status', '--job', jobId, '--json');
      assert.equal(later.code, 0, later.err);
      const result = JSON.parse(later.out);
      assert.deepEqual([result.status, result.jobId, result.estimatedCredits, result.savedFiles], ['done', jobId, 4, [path.join(outputDir, 'boat.mp4')]]);
      assert.ok(fs.readFileSync(result.savedFiles[0]).equals(newest()), 'byte for byte');
      assert.deepEqual([site.made.length, site.files], [1, ['360p']]);
      assert.ok(flowPause.pausedAt, 'fetching an existing result does not lift the pause');
      assert.equal((await cli('flow-resume')).code, 0);
      assert.equal(flowPause.pausedAt, undefined);
      assert.match((await cli('video-status')).out, new RegExp(`^${jobId} .* done +charged: yes +a paper boat`));
    });

    await step(t, 'what each wish costs, read from the page', async () => {
      const price = async (more) => {
        const { estimatedCredits, notes } = await jobs.quote(wish('how much', more));
        return `${estimatedCredits}: ${notes}`;
      };
      assert.equal(await price({}), '10: veo-3.1-lite, 720p, 16:9, 8 s, x1');
      // This account has Veo for 8 seconds only.
      assert.equal(await price({ durationSeconds: 4, aspectRatio: '9:16' }), '12: omni-flash-1.2, 720p, 9:16, 4 s, x1');
      assert.equal(await price({ durationSeconds: 15, resolution: '360p', count: 2 }), '30: omni-flash-1.2, 360p, 16:9, 15 s, x2');
      assert.match(await price({ durationSeconds: 3, maxCredits: 5 }), /^9: .*3 s, x1; it would not be sent: it takes 9 credits, and no more than 5 are allowed$/);
      await assert.rejects(price({ model: 'veo-3.1-lite', durationSeconds: 4 }), { code: 'FEATURE_UNAVAILABLE', charged: 'no' });
      assert.equal(site.made.length, 1);
    });

    await step(t, 'from a first and a last picture', async () => {
      const [first, end] = ['first', 'last'].map((name, i) => {
        const file = path.join(outputDir, `${name}.png`);
        fs.writeFileSync(file, png(320, 180, 70 + i));
        return file;
      });
      const job = await run('from here to there', { firstFrame: first, lastFrame: end, durationSeconds: 8 });
      succeeded(job);
      const { type, model, files } = last();
      const names = files.map((id) => site.uploads.find((u) => u.id === id).body).map((body) => (body.equals(fs.readFileSync(first)) ? 'first' : body.equals(fs.readFileSync(end)) ? 'last' : '?'));
      assert.deepEqual([type, model, names, job.estimatedCredits], ['frames', 'Veo 3.1 - Lite', ['first', 'last'], 10]);
      // A single --ref is the first picture, as for the other channels.
      const { code, err } = await cli('video', ...boat, '-r', first, '--json');
      assert.equal(code, 0, err);
      assert.deepEqual([last().type, last().files.map((id) => site.uploads.find((u) => u.id === id).body.equals(fs.readFileSync(first)))], ['frames', [true]]);
    });

    await step(t, 'two at once with a picture of what appears in them, larger than the site makes them', async () => {
      const ref = path.join(outputDir, 'ref.png');
      fs.writeFileSync(ref, png(200, 200, 80));
      site.files.length = 0;
      const job = await run('two boats', { referenceImages: [ref], count: 2, resolution: '1080p', filename: 'two' });
      succeeded(job);
      assert.deepEqual([last().type, last().size, last().files.length, job.savedFiles.map((f) => path.basename(f)), job.estimatedCredits], ['ingredients', '720p', 1, ['two.mp4', 'two_2.mp4'], 20]);
      assert.deepEqual(site.files, ['1080p', '1080p']);
    });

    await step(t, '4K costs once more: only for who may have it, and only within the limit', async () => {
      const before = site.made.length;
      const job = await run('a large boat', { resolution: '4k' });
      assert.equal(facts(job), 'failed no FEATURE_UNAVAILABLE');
      assert.equal(site.made.length, before);

      site.account = { credits: 1050, plan: 'ULTRA' };
      fs.rmSync(state);
      site.files.length = 0;
      const free = await run('a large boat', { resolution: '4k' });
      succeeded(free);
      assert.deepEqual([site.files, free.estimatedCredits, free.paidExtras], [['1080p'], 10, undefined]);
      assert.match(free.notes, /instead of 4k: the larger file takes 50 credits more: together with the video it takes 60 credits, and no more than 30 are allowed/);

      process.env.FLOW_MAX_CREDITS_PER_CALL = '60';
      site.files.length = 0;
      const paid = await run('a very large boat', { resolution: '4k' });
      delete process.env.FLOW_MAX_CREDITS_PER_CALL;
      succeeded(paid);
      assert.deepEqual([site.files, Object.values(paid.paidExtras)], [['4K paid'], [50]]);
    });

    await step(t, 'fetching an existing video during a pause never starts a paid 4K upgrade', async () => {
      site.account = { credits: 1050, plan: 'ULTRA' };
      site.files.length = 0;
      const before = site.made.length;
      process.env.FLOW_MAX_CREDITS_PER_CALL = '60';
      try {
        const { jobId } = await jobs.start(wish('already submitted', { resolution: '4k' }), { follow: false });
        assert.equal(facts(await jobs.wait(jobId)), 'running yes');
        await flowPause.pause();
        await jobs.resume(jobId);
        const fetched = await jobs.wait(jobId);
        succeeded(fetched);
        assert.deepEqual([site.made.length, site.files, fetched.paidExtras], [before + 1, ['1080p'], undefined]);
        assert.ok(flowPause.pausedAt);
      } finally {
        delete process.env.FLOW_MAX_CREDITS_PER_CALL;
        await flowPause.resume();
      }
    });

    await step(t, 'the download of the page fails: the whole film comes from where the page plays it', async () => {
      site.broken = true;
      const job = await run('a boat without a button');
      succeeded(job);
      assert.ok(fs.readFileSync(job.savedFiles[0]).equals(newest()), 'not only the piece that the player has asked for');
    });

    await step(t, 'the site takes ten seconds to accept it: the video is sent once and fetched', async () => {
      const before = site.made.length;
      site.quirks = { answerMs: 9500 };
      succeeded(await run('a boat on a slow connection'));
      assert.equal(site.made.length, before + 1);
    });

    await step(t, 'the connection drops again and again: the page is opened once more, and the video is sent once', async () => {
      const before = site.made.length;
      site.quirks = { drop: 3 };
      const { out, err, code } = await cli('video', ...boat.map((s) => (s === 'a paper boat' ? 'a boat in bad weather' : s)), '--no-wait', '--json');
      assert.equal(code, 0, err);
      assert.equal(site.quirks.drop, 0);
      // The same on the way back to a video that has been paid for.
      site.quirks = { drop: 3 };
      const later = await cli('video-status', '--job', JSON.parse(out).jobId, '--json');
      assert.equal(later.code, 0, later.err);
      assert.deepEqual([JSON.parse(later.out).status, site.quirks.drop, site.made.length], ['done', 0, before + 1]);
    });

    assert.deepEqual([site.created, site.renamed], [0, []]);
  } finally {
    await jobs.close();
    await close();
  }
});
