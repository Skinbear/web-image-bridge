import './setup.js';
import assert from 'node:assert/strict';
import { execFile, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { heldLocks, runExclusive } from '../src/browser/queue.js';
import { describeError, formatErrorReport } from '../src/errors.js';
import { errorOf, isActive, JobStore, resultOf, type VideoJob } from '../src/jobs/store.js';
import { ProviderError, type ProviderErrorCode } from '../src/providers/types.js';
import { InvalidInputError } from '../src/utils/input.js';
import { PROJECT, Site } from './job-site.js';

delete process.env.WIB_SERIAL;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-jobs-'));
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

const newSite = () => new Site(fs.mkdtempSync(path.join(dir, 'site-')));
const facts = ({ status, charged, errorCode }: VideoJob) => [status, charged, errorCode].filter(Boolean).join(' ');
const locks = () => heldLocks().map((l) => l.key).sort().join('+');
/** As the terminal and a chat show it. */
const report = (job: VideoJob) => formatErrorReport(describeError(errorOf(job)));

async function until(done: () => unknown): Promise<void> {
  for (const end = Date.now() + 8000; !done(); await delay(10)) assert.ok(Date.now() < end, 'timed out');
}
function withEnv(t: TestContext, values: Record<string, string>): void {
  Object.assign(process.env, values);
  t.after(() => { for (const name of Object.keys(values)) delete process.env[name]; });
}
/** The same site and the same home in another process. `code` has: s, jobs, start(), say(). */
function elsewhere(s: Site, code: string): Promise<{ code: number | string | null; out: string }> {
  const script = `import os from 'node:os'; os.homedir = () => process.argv[1];
    const { Site } = await import('./test/job-site.ts');
    const s = new Site(process.argv[2]); const jobs = s.manager({ render: 8000 });
    const say = (what) => process.stdout.write(what + '\\n');
    const start = (options) => jobs.start(s.request(), options);
    const die = () => process.kill(process.pid, 'SIGKILL');
    ${code}`;
  return new Promise((resolve) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, os.homedir(), s.dir], { encoding: 'utf-8', timeout: 30_000 },
    (e: ExecFileException | null, out, err) => {
      if (err.trim()) out += err;
      resolve({ code: e ? e.code ?? e.signal ?? 1 : 0, out: out.trim() });
    }));
}

test('from the price to the file: "maybe" is on the disk before the click, and pictures wait only until it', async () => {
  const s = newSite();
  const jobs = s.manager();
  const seen: string[] = [];
  const note = (at: string) => () => seen.push(`${at}: ${facts(s.store.list()[0])}, ${locks()}`);
  s.on = { prepare: note('prepare'), click: note('click'), look: note('look'), download: note('download') };
  const { jobId } = await jobs.start(s.request());
  const job = await jobs.wait(jobId);
  assert.deepEqual(seen, [
    'prepare: submitting no, flow-submit+flow-video', 'click: submitting maybe, flow-submit+flow-video',
    'look: running yes, flow-video', 'download: running yes, flow-video',
  ]);
  assert.equal(facts(job), 'done yes');
  const [file] = job.savedFiles;
  assert.deepEqual(fs.readFileSync(file), s.video(s.sent[0].key), 'byte for byte, with its watermark');
  const { provider, savedFiles, estimatedCredits, charged, projectUrl, mediaMeta, durationMs } = resultOf(job);
  assert.deepEqual([provider, savedFiles, estimatedCredits, charged, projectUrl], ['flow', [file], 10, 'yes', PROJECT]);
  assert.deepEqual([mediaMeta?.width, mediaMeta?.height, mediaMeta?.durationSec, mediaMeta?.bytes], [1280, 720, 4, fs.statSync(file).size]);
  assert.ok(durationMs >= 0);
  assert.deepEqual([job.mediaIds, job.mediaKeys], [[s.sent[0].key], [s.sent[0].key]], 'by its id the video is found again, whoever looks');
  assert.deepEqual([s.pages, locks(), s.sent.length], [0, '', 1]);
  assert.deepEqual(fs.readdirSync(s.store.dir), [`${jobId}.json`], 'nothing but the job is left');
});

test('nothing is sent when the price is too high or cannot be read, and nobody has paid', async (t) => {
  type Case = [price: number | undefined, sent: boolean, env?: Record<string, string>, maxCredits?: number];
  const cases: Case[] = [
    [30, true], [31, false], [undefined, false], [NaN, false], [-1, false], [Infinity, false],
    [10, false, {}, 9], [10, true, {}, 10], [31, false, {}, 100], // a request can lower the limit of the user, never raise it
    [1, false, { FLOW_MAX_CREDITS_PER_CALL: '0' }], [5, false, { FLOW_ALLOW_VIDEO_SPEND: 'false' }],
    [0, true, { FLOW_MAX_CREDITS_PER_CALL: '0', FLOW_ALLOW_VIDEO_SPEND: 'false' }, 0],
  ];
  for (const [price, sent, env = {}, maxCredits] of cases) {
    await t.test(`${price} credits, limits ${JSON.stringify({ ...env, maxCredits })}`, async (t) => {
      withEnv(t, env);
      const s = newSite();
      s.price = price;
      const jobs = s.manager();
      const job = await jobs.wait((await jobs.start(s.request('a boat', { maxCredits }))).jobId);
      assert.equal(facts(job), sent ? 'done yes' : 'failed no CREDIT_CAP_EXCEEDED');
      assert.deepEqual([s.sent.length, s.log.includes('click')], [sent ? 1 : 0, sent]);
      if (!sent) assert.match(report(job), /^\[CREDIT_CAP_EXCEEDED\][\s\S]*积分：没有扣除/);
    });
  }
  withEnv(t, { FLOW_MAX_CREDITS_PER_CALL: 'lots' });
  const s = newSite();
  await assert.rejects(s.manager().start(s.request()), InvalidInputError);
  assert.deepEqual([s.log, s.store.list()], [[], []], 'a limit that makes no sense stops it before a page is opened');
});

test('the price alone: nothing is sent, and a video that is being made does not hold it up', async () => {
  const s = newSite();
  s.after = 60_000;
  const jobs = s.manager();
  const { jobId } = await jobs.start(s.request());
  await until(() => s.log.includes('look'));
  const { durationMs, ...price } = await jobs.quote(s.request('another', { dryRun: true }));
  assert.ok(durationMs >= 0);
  assert.deepEqual(price, { provider: 'flow', actualProvider: 'flow', savedFiles: [], estimatedCredits: 10, charged: 'no', projectUrl: PROJECT });
  assert.match((await jobs.quote(s.request('another', { maxCredits: 9 }))).notes!, /would not be sent.*10 credits.*no more than 9/);
  s.price = undefined;
  await assert.rejects(jobs.quote(s.request('another')), { code: 'CREDIT_CAP_EXCEEDED', charged: 'no' }, 'no price is not a price of 0');
  await assert.rejects(jobs.start(s.request('another', { dryRun: true })), /dry run/);
  assert.deepEqual([s.sent.length, s.store.list().length], [1, 1]);
  assert.equal(facts(await jobs.cancel(jobId)), 'canceled yes');
});

test('after the click nothing is ever sent again, whatever has gone wrong', async (t) => {
  const start = async (s: Site) => {
    const jobs = s.manager({ render: 300 });
    return jobs.wait((await jobs.start(s.request())).jobId);
  };
  await t.test('the page is lost right after the click: the video is found in a new one', async () => {
    const s = newSite();
    s.on.clicked = () => { throw new Error('Target page has been closed'); };
    assert.equal(facts(await start(s)), 'done yes');
    assert.deepEqual([s.log, s.sent.length], [['prepare', 'click', 'clicked', 'open', 'look', 'download'], 1]);
  });
  await t.test('the page is lost at the click: nobody knows, and an equal request looks instead of sending', async () => {
    const s = newSite();
    s.on.click = () => { throw new Error('Target page has been closed'); };
    const job = await start(s);
    assert.equal(facts(job), 'failed maybe TIMEOUT');
    assert.deepEqual([s.copies, job.debugDir], [['TIMEOUT'], path.join(s.dir, 'copy-1')]);
    assert.match(report(job), /^\[TIMEOUT\][\s\S]*积分：可能已经扣除，不要重新提交/);
    assert.match(report(job), new RegExp(`video-status --job ${job.jobId}[\\s\\S]*${PROJECT}`), 'the way back to it');
    assert.doesNotMatch(report(job), /timeout_ms|再试|重试/);
    s.on = {};
    const again = await start(s);
    assert.deepEqual([again.jobId, facts(again), again.projectUrl], [job.jobId, 'failed maybe TIMEOUT', PROJECT]);
    assert.deepEqual([s.sent.length, s.log.filter((m) => m === 'click').length], [0, 1]);
  });
  await t.test('an error of the page after the click ends it at once, and it is still worth a look', async () => {
    const s = newSite();
    s.on.clicked = () => { throw new ProviderError('SUBMIT_FAILED', 'flow: nothing seems to happen'); };
    assert.equal(facts(await start(s)), 'failed maybe SUBMIT_FAILED');
    s.on = {};
    assert.equal(facts(await start(s)), 'done yes');
    assert.equal(s.sent.length, 1);
  });
  await t.test('the site turns it down: it has cost nothing, and an equal request is a new one', async () => {
    const s = newSite();
    s.on.click = () => { throw Object.assign(new ProviderError('RECAPTCHA_UNUSUAL_ACTIVITY', 'flow: unusual activity', 'C:/debug/x'), { charged: 'no' }); };
    const job = await start(s);
    assert.deepEqual([facts(job), job.debugDir, s.log], ['failed no RECAPTCHA_UNUSUAL_ACTIVITY', 'C:/debug/x', ['prepare', 'click']]);
    s.on = {};
    const next = await start(s);
    assert.notEqual(next.jobId, job.jobId);
    assert.deepEqual([facts(next), s.sent.length], ['done yes', 1]);
  });
  await t.test('the site has taken it and says at once that there will be no video', async () => {
    const s = newSite();
    s.on.clicked = () => { throw new ProviderError('REFUSED', 'flow: against the rules'); };
    const job = await start(s);
    assert.deepEqual([facts(job), s.log.at(-1)], ['failed yes REFUSED', 'clicked']);
    s.on = {};
    assert.notEqual((await start(s)).jobId, job.jobId);
  });
  await t.test('before the click every error ends it, without another try', async () => {
    for (const [e, code] of [[new Error('net::ERR_FAILED'), 'INTERNAL_ERROR'], [new ProviderError('SELECTOR_DRIFT', 'flow: no model picker'), 'SELECTOR_DRIFT']] as const) {
      const s = newSite();
      s.on.prepare = () => { throw e; };
      assert.deepEqual([facts(await start(s)), s.log, s.sent.length], [`failed no ${code}`, ['prepare'], 0]);
    }
  });
});

test('a video that takes too long may have been paid for: it is not sent again, and can be fetched later', async () => {
  const s = newSite();
  s.after = 700;
  const jobs = s.manager({ render: 100, look: 100 });
  const { jobId } = await jobs.start(s.request());
  assert.equal(facts(await jobs.wait(jobId)), 'failed maybe TIMEOUT');
  await delay(700);
  // Another process, much later: it knows nothing but the file.
  const later = s.manager({ render: 100, look: 100 });
  assert.equal(facts(await later.resume(jobId)), 'running maybe');
  const job = await later.wait(jobId);
  assert.deepEqual([facts(job), job.savedFiles.length, s.sent.length, s.log.filter((m) => m === 'prepare').length], ['done yes', 1, 1, 1]);
  assert.equal(facts(await later.resume(jobId)), 'done yes', 'nothing is left to do');
});

test('nothing is left in the project: after the longest time that a video takes, and a page opened anew, that is final', async () => {
  const s = newSite();
  s.gone = true;
  const jobs = s.manager({ render: 200 });
  const started = Date.now();
  const job = await jobs.wait((await jobs.start(s.request())).jobId);
  assert.equal(facts(job), 'failed maybe NO_IMAGES');
  assert.ok(Date.now() - started >= 200, 'not before that time');
  assert.equal(s.log.filter((m) => m === 'open').length, 1, 'the first page could be out of date');
  assert.deepEqual([s.copies, job.final, s.sent.length], [['NO_IMAGES'], true, 1]);
  assert.match(report(job), new RegExp(`^\\[NO_IMAGES\\][\\s\\S]*积分：[\\s\\S]*${PROJECT}`));
  assert.doesNotMatch(report(job), /video-status|get_media_task/, 'there is nothing to go back to');
  const { length } = s.log;
  assert.equal(facts(await jobs.resume(job.jobId)), 'failed maybe NO_IMAGES');
  assert.equal(s.log.length, length, 'no page is opened for it any more');
  s.gone = false;
  const next = await jobs.wait((await jobs.start(s.request())).jobId);
  assert.deepEqual([facts(next), next.jobId === job.jobId, s.sent.length], ['done yes', false, 2], 'a new wish is a new video');
});

test('nothing is in the project yet, or it comes after the page was opened anew: the video is not given up', async () => {
  const s = newSite();
  s.gone = true;
  s.on.look = () => { if (s.log.filter((m) => m === 'look').length === 5) s.gone = false; };
  const early = s.manager();
  assert.equal(facts(await early.wait((await early.start(s.request())).jobId)), 'done yes');
  s.on = { open: () => (s.gone = false) };
  s.gone = true;
  const late = s.manager({ render: 100 });
  assert.equal(facts(await late.wait((await late.start(s.request('another'))).jobId)), 'done yes');
  // The user wants to wait less than a video may take: that proves nothing.
  s.on = {};
  s.gone = true;
  const job = await early.wait((await early.start(s.request('a third', { timeoutMs: 50 }))).jobId);
  assert.deepEqual([facts(job), job.final], ['failed maybe TIMEOUT', undefined]);
  assert.equal(s.sent.length, 3);
});

test('a video that nobody has fetched, and that is gone: whoever comes back hears it soon', async () => {
  const s = newSite();
  const { jobId } = await s.manager().start(s.request(), { follow: false });
  await until(() => s.store.read(jobId)?.charged === 'yes' && !s.store.taken(jobId));
  await delay(120);
  s.gone = true;
  const later = s.manager({ render: 100, look: 60_000 });
  await later.resume(jobId);
  assert.equal(facts(await later.wait(jobId, 5000)), 'failed maybe NO_IMAGES');
});

test('one key, one video: also after it is done, but never for another request', async () => {
  const s = newSite();
  const jobs = s.manager();
  const run = async (prompt: string, idempotencyKey?: string, more = {}) => jobs.wait((await jobs.start(s.request(prompt, { idempotencyKey, ...more }))).jobId);
  const first = await run('a boat', 'k1');
  assert.deepEqual(await run('a boat', 'k1', { outputDir: path.join(s.dir, 'elsewhere'), maxCredits: 20 }), first, 'where it is saved and what it may cost does not make it another video');
  await assert.rejects(run('a train', 'k1'), (e) => e instanceof InvalidInputError && /idempotency_key/.test(e.message));
  assert.equal(s.sent.length, 1);
  assert.notEqual((await run('a boat', 'k2')).jobId, first.jobId, 'whoever wants another one says so with a new key');
  assert.notEqual((await run('a boat')).jobId, first.jobId, 'a video that is done does not keep anybody from making the next one');
  assert.equal(s.sent.length, 3);
  // Nothing was sent for this key: it may be tried again, also with something cheaper.
  s.price = 100;
  assert.equal(facts(await run('a long film', 'k3')), 'failed no CREDIT_CAP_EXCEEDED');
  s.price = 10;
  assert.equal(facts(await run('a short film', 'k3')), 'done yes');
});

test('an equal request joins the video that is being made', async () => {
  const s = newSite();
  s.after = 200;
  const frame = path.join(s.dir, 'frame.png');
  fs.writeFileSync(frame, 'one');
  const jobs = s.manager();
  const start = (more = {}) => jobs.start(s.request('a boat', { firstFrame: frame, ...more }));
  const [a, b] = await Promise.all([start(), start({ outputDir: path.join(s.dir, 'b') })]);
  assert.equal(a.jobId, b.jobId);
  fs.writeFileSync(frame, 'another picture under the same name');
  const c = await start();
  assert.notEqual(c.jobId, a.jobId);
  assert.notEqual((await start({ durationSeconds: 8 })).jobId, c.jobId);
  await Promise.all(s.store.list().map((j) => jobs.wait(j.jobId)));
  assert.equal(s.sent.length, 3);
});

test('a process that is killed at the click leaves a video that the next one fetches, and none that was sent twice', { timeout: 60_000 }, async () => {
  const s = newSite();
  assert.notEqual((await elsewhere(s, 's.on.clicked = die; await jobs.wait((await start()).jobId);')).code, 0);
  const [left] = s.store.list();
  assert.equal(facts(left), 'submitting maybe');
  const jobs = s.manager();
  const { jobId } = await jobs.start(s.request());
  assert.equal(jobId, left.jobId);
  assert.equal(facts(await jobs.wait(jobId)), 'done yes');
  assert.deepEqual([s.sent.length, s.log], [1, ['open', 'look', 'download']]);
});

test('a process that is killed before the click has sent nothing, so the request may start again', { timeout: 60_000 }, async () => {
  const s = newSite();
  assert.notEqual((await elsewhere(s, 's.on.prepare = die; await jobs.wait((await start()).jobId);')).code, 0);
  const [left] = s.store.list();
  assert.equal(facts(left), 'submitting no');
  const jobs = s.manager();
  assert.equal(facts(await jobs.get(left.jobId)), 'failed no INTERRUPTED');
  assert.match(report(await jobs.get(left.jobId)), /^\[INTERRUPTED\][\s\S]*积分：没有扣除/);
  assert.equal(facts(await jobs.wait((await jobs.start(s.request())).jobId)), 'done yes');
  assert.equal(s.sent.length, 1);
});

test('equal requests of several processes at the same time make one video, and all of them get it', { timeout: 60_000 }, async () => {
  const s = newSite();
  const code = 's.after = 1500; const job = await jobs.wait((await start()).jobId); say(JSON.stringify([job.jobId, job.status, job.savedFiles.length]));';
  const all = await Promise.all([1, 2, 3, 4].map(() => elsewhere(s, code)));
  const [{ jobId }] = s.store.list();
  assert.deepEqual(all, all.map(() => ({ code: 0, out: JSON.stringify([jobId, 'done', 1]) })));
  assert.deepEqual([s.sent.length, s.store.list().length], [1, 1]);
});

test('cancelling: before the click nothing is sent, afterwards only the waiting ends', { timeout: 60_000 }, async (t) => {
  await t.test('while the page is being set up, and while it waits for its turn', async () => {
    const s = newSite();
    s.on.prepare = () => new Promise(() => undefined);
    const jobs = s.manager();
    const [first, second] = [await jobs.start(s.request('first')), await jobs.start(s.request('second'))];
    await until(() => s.log.includes('prepare'));
    assert.equal(facts(await jobs.cancel(second.jobId)), 'canceled no');
    assert.equal(facts(await jobs.cancel(first.jobId)), 'canceled no');
    assert.deepEqual([s.sent.length, s.pages, locks()], [0, 0, '']);
  });
  await t.test('in the instant between the form and the click', async () => {
    let [late, stopped] = [0, 0];
    for (let steps = 0; steps < 12; steps++) {
      const s = newSite();
      const jobs = s.manager();
      let canceled: Promise<VideoJob> | undefined;
      s.on.prepare = () => {
        void (async () => {
          for (let i = 0; i < steps; i++) await null;
          canceled = jobs.cancel(s.store.list()[0].jobId);
        })();
      };
      s.on.click = () => { if (canceled) late++; };
      await jobs.wait((await jobs.start(s.request())).jobId);
      if (facts((await canceled)!) === 'canceled no') stopped++;
      else assert.equal(s.sent.length, 1);
    }
    assert.equal(late, 0, 'nothing is sent once it has been cancelled');
    assert.ok(stopped > 1, `${stopped} came in time`);
  });
  await t.test('at the click: it is finished first, so that it is known what has happened', async () => {
    const s = newSite();
    const jobs = s.manager();
    let canceled: Promise<VideoJob> | undefined;
    s.on.click = async () => {
      canceled = jobs.cancel(s.store.list()[0].jobId);
      await delay(100);
    };
    await jobs.wait((await jobs.start(s.request())).jobId);
    assert.deepEqual([facts((await canceled)!), s.sent.length], ['canceled yes', 1]);
  });
  await t.test('from another process, and after that an equal request is a new one', async () => {
    const s = newSite();
    const other = elsewhere(s, "s.after = 60_000; s.on.look = () => say('look'); const job = await jobs.wait((await start()).jobId); say(job.status + s.pages);");
    await until(() => s.store.list()[0]?.status === 'running');
    const jobs = s.manager();
    const [{ jobId }] = s.store.list();
    assert.equal(facts(await jobs.cancel(jobId)), 'canceled yes');
    assert.match((await other).out, /^look[\s\S]*canceled0$/);
    assert.equal(facts(await jobs.cancel(jobId)), 'canceled yes');
    assert.notEqual((await jobs.wait((await jobs.start(s.request())).jobId)).jobId, jobId);
    assert.equal(s.sent.length, 2);
    assert.deepEqual(fs.readdirSync(s.store.dir).filter((f) => !f.endsWith('.json')), []);
  });
  await t.test('a video that was lost sight of is given up', async () => {
    const s = newSite();
    s.after = 60_000;
    const jobs = s.manager({ render: 50, look: 50 });
    const { jobId } = await jobs.start(s.request());
    assert.equal(facts(await jobs.wait(jobId)), 'failed maybe TIMEOUT');
    assert.match(facts(await jobs.cancel(jobId)), /^canceled maybe/);
    s.after = 0;
    assert.notEqual((await jobs.start(s.request())).jobId, jobId);
    await until(() => !s.store.list().some(isActive));
  });
});

test('one video at a time, and some seconds between two that are sent', async () => {
  const s = newSite();
  s.after = 60;
  const jobs = s.manager({ gap: [250, 300] });
  const said: string[] = [];
  const all = [await jobs.start(s.request('one')), await jobs.start(s.request('two'), { onProgress: (m) => said.push(m) })];
  // A picture of the same platform is held up by neither of them, nor by the wait between them.
  await until(() => s.log.includes('look'));
  let picture = 0;
  await runExclusive('flow', () => runExclusive('flow-submit', async () => { picture = Date.now(); }));
  await Promise.all(all.map((j) => jobs.wait(j.jobId)));
  assert.deepEqual(s.log.filter((m) => m !== 'look'), ['prepare', 'click', 'clicked', 'download', 'prepare', 'click', 'clicked', 'download']);
  const [one, two] = s.sent;
  assert.ok(two.at - one.at >= 250, `${two.at - one.at} ms`);
  assert.ok(picture < two.at);
  assert.ok(said.some((m) => /^Queued: the next video is sent in \d+ s/.test(m)), said.join('\n'));
});

test('whoever only sends leaves the video to the next one, which fetches it before it sends its own', async () => {
  const s = newSite();
  const before = s.manager();
  const { jobId } = await before.start(s.request('one'), { follow: false });
  const sent = await before.wait(jobId);
  assert.deepEqual([facts(sent), s.log, s.pages, locks()], ['running yes', ['prepare', 'click', 'clicked'], 0, '']);
  const jobs = s.manager();
  const next = await jobs.start(s.request('two'));
  assert.equal(facts(await jobs.wait(next.jobId)), 'done yes');
  assert.equal(facts(await jobs.get(jobId)), 'done yes');
  assert.deepEqual(s.log.slice(3).filter((m) => m !== 'look'), ['open', 'download', 'prepare', 'click', 'clicked', 'download']);
});

test('only a whole file is saved: the next way is tried, and a failed download never costs another video', async () => {
  const s = newSite();
  const half = (bytes: Buffer) => bytes.subarray(0, bytes.length - 1000);
  s.ways = [half, () => { throw new Error('no link'); }, (bytes) => bytes];
  const jobs = s.manager();
  const job = await jobs.wait((await jobs.start(s.request())).jobId);
  assert.deepEqual([facts(job), s.log.filter((m) => m === 'download').length], ['done yes', 3]);
  assert.deepEqual(fs.readFileSync(job.savedFiles[0]), s.video(s.sent[0].key));

  s.ways = [half, () => Buffer.from('<html>Sign in</html>')];
  const broken = s.manager();
  const lost = await broken.wait((await broken.start(s.request('another'))).jobId);
  assert.equal(facts(lost), 'failed yes DOWNLOAD_FAILED');
  assert.match(lost.errorMessage!, /cut off after \d+ bytes; .*too small/);
  assert.match(report(lost), /积分：已经扣除，不要重新提交/);
  assert.equal(fs.readdirSync(path.join(s.dir, 'videos')).length, 1, 'no broken file is left');
  s.ways = [(bytes) => bytes];
  const repaired = s.manager();
  assert.equal((await repaired.start(s.request('another'))).jobId, lost.jobId);
  assert.equal(facts(await repaired.wait(lost.jobId)), 'done yes');
  assert.equal(s.sent.length, 2);
});

test('several videos of one request: all of them, or those that there are, and none twice', async () => {
  const s = newSite();
  const jobs = s.manager({ render: 150, look: 150 });
  // One click makes both.
  s.on.clicked = () => {
    const [last] = s.sent.slice(-1);
    fs.appendFileSync(path.join(s.dir, 'requests.jsonl'), JSON.stringify({ ...last, key: last.key + '-b', at: last.at + (last.prompt === 'late' ? 60_000 : 0) }) + '\n');
  };
  const both = await jobs.wait((await jobs.start(s.request('two boats', { count: 2, filename: 'boats' }))).jobId);
  assert.deepEqual([facts(both), both.savedFiles.map((f) => path.basename(f)), both.notes], ['done yes', ['boats.mp4', 'boats_2.mp4'], undefined]);
  const one = await jobs.wait((await jobs.start(s.request('late', { count: 2 }))).jobId);
  assert.deepEqual([facts(one), one.savedFiles.length], ['done yes', 1]);
  assert.match(one.notes!, /^1 of 2 videos/);
  const single = await jobs.wait((await jobs.start(s.request('three boats'))).jobId);
  assert.equal(single.savedFiles.length, 1, 'one was asked for');
});

test('a larger file that costs credits once more: within the same limit, and never twice', async (t) => {
  const s = newSite();
  const spent: number[] = [];
  let lost = true;
  const larger = (bytes: Buffer, spend: (credits: number) => void) => {
    spend(50);
    spent.push(50);
    if (lost) throw new Error('the connection is gone');
    return bytes;
  };
  s.ways = [larger, (bytes) => bytes];
  const make = async (prompt: string, maxCredits?: number) => {
    const jobs = s.manager();
    return jobs.wait((await jobs.start(s.request(prompt, { resolution: '4k', maxCredits }))).jobId);
  };
  const small = await make('one');
  assert.deepEqual([facts(small), spent, resultOf(small).estimatedCredits], ['done yes', [], 10]);
  assert.match(small.notes!, /^720p instead of 4k: the larger file takes 50 credits more: together with the video it takes 60 credits, and no more than 30 are allowed$/);
  withEnv(t, { FLOW_MAX_CREDITS_PER_CALL: '60' });
  assert.equal((await make('two', 59)).paidExtras, undefined);

  s.ways = [larger];
  const paid = await make('three');
  assert.deepEqual([facts(paid), spent, resultOf(paid).estimatedCredits], ['failed yes DOWNLOAD_FAILED', [50], 60]);
  lost = false;
  s.ways = [larger, (bytes) => bytes];
  const again = await make('three');
  assert.deepEqual([again.jobId, facts(again), spent, resultOf(again).estimatedCredits], [paid.jobId, 'done yes', [50], 60]);
  assert.match(again.notes!, /paid for before/);
  assert.equal(facts(await make('four')), 'done yes');
  assert.deepEqual([spent, s.sent.length], [[50, 50], 4]);
});

test('the site gives up: that is final, its credits come back, and a new wish is a new video', async () => {
  const s = newSite();
  s.failed = Object.assign(new ProviderError('REFUSED', 'flow: against the rules'), { reply: 'No.' });
  const jobs = s.manager();
  const job = await jobs.wait((await jobs.start(s.request())).jobId);
  assert.equal(facts(job), 'failed yes REFUSED');
  assert.deepEqual([s.copies, job.debugDir], [['REFUSED'], path.join(s.dir, 'copy-1')]);
  assert.match(report(job), /^\[REFUSED\].*「No\.」[\s\S]*积分：.*1 小时内自动退回/);
  assert.doesNotMatch(report(job), /video-status/, 'there is nothing to go back to');
  // Some failures cost nothing, and the site says so.
  Object.assign(s.failed, { charged: 'no' });
  assert.equal(facts(await jobs.wait((await jobs.start(s.request('for free'))).jobId)), 'failed no REFUSED');
  assert.equal(facts(await jobs.resume(job.jobId)), 'failed yes REFUSED');
  s.failed = undefined;
  assert.notEqual((await jobs.wait((await jobs.start(s.request())).jobId)).jobId, job.jobId);
  assert.equal(s.sent.length, 3);
});

test('a page that has stopped answering is replaced, three times at most', async () => {
  const s = newSite();
  let looks = 0;
  s.on.look = () => (++looks === 1 ? new Promise(() => undefined) : undefined);
  const jobs = s.manager({ page: 100 });
  assert.equal(facts(await jobs.wait((await jobs.start(s.request())).jobId)), 'done yes');
  assert.deepEqual([looks, s.pages], [2, 0]);
  s.on.look = () => { looks++; throw new Error('Target crashed'); };
  looks = 0;
  const lost = await jobs.wait((await jobs.start(s.request('another'))).jobId);
  assert.deepEqual([facts(lost), looks, s.sent.length], ['failed yes INTERNAL_ERROR', 3, 2]);
  assert.match(report(lost), /积分：已经扣除，不要重新提交/);
});

test('when the program ends, what has been sent stays open and what has not is over', async () => {
  const s = newSite();
  s.after = 60_000;
  const jobs = s.manager();
  const [one, two] = [await jobs.start(s.request('one')), await jobs.start(s.request('two'))];
  await until(() => s.log.includes('look'));
  await jobs.close();
  assert.deepEqual([s.pages, locks()], [0, '']);
  const next = s.manager();
  assert.deepEqual([facts(await next.get(one.jobId)), facts(await next.get(two.jobId))], ['running yes', 'failed no INTERRUPTED']);
  assert.equal(facts(await next.wait(one.jobId)), 'running yes', 'nobody works on it, so there is nothing to wait for');
});

test('waiting ends after the time that was asked for, the video goes on', async () => {
  const s = newSite();
  s.after = 300;
  const jobs = s.manager();
  const { jobId } = await jobs.start(s.request());
  await until(() => s.log.includes('look'));
  assert.equal(facts(await jobs.wait(jobId, 50)), 'running yes');
  assert.equal(facts(await jobs.wait(jobId, Infinity, { signal: AbortSignal.abort() })), 'running yes');
  const said: string[] = [];
  assert.equal(facts(await jobs.wait(jobId, 5000, { onProgress: (m) => said.push(m) })), 'done yes');
  assert.match(said.join('\n'), /^Waiting for the video \(\d+ s\)[\s\S]*Got 1 video\(s\)/);
});

test('WIB_SERIAL has one lock for everything, and a job does not wait for itself', async (t) => {
  withEnv(t, { WIB_SERIAL: '1' });
  const s = newSite();
  const jobs = s.manager();
  s.on.prepare = () => assert.equal(locks(), 'all-providers');
  assert.equal(facts(await jobs.wait((await jobs.start(s.request())).jobId)), 'done yes');
  assert.equal((await jobs.quote(s.request())).estimatedCredits, 10);
});

test('the folder of the jobs: no file outside of it, one damaged file, and nothing older than a month', async () => {
  const store = new JobStore(path.join(dir, 'store'));
  assert.deepEqual(store.list(), []);
  for (const id of ['', '..', '../../settings', 'C:\\x', 'a b', 'x'.repeat(50)]) {
    assert.throws(() => store.read(id), InvalidInputError, id);
    await assert.rejects(newSite().manager().get(id), InvalidInputError, id);
  }
  await assert.rejects(newSite().manager().get('a'.repeat(16)), /没有找到这个任务/);
  const at = new Date().toISOString();
  const job = (jobId: string, code?: ProviderErrorCode): VideoJob => ({
    jobId, kind: 'video', provider: 'flow', status: code ? 'failed' : 'done', fingerprint: 'x', prompt: '纸船', options: { outputDir: dir }, createdAt: at, updatedAt: at, charged: 'yes', savedFiles: [], errorCode: code,
  });
  store.save(job('a'.repeat(16)));
  store.save(job('b'.repeat(16), 'NO_IMAGES'));
  fs.writeFileSync(path.join(store.dir, `${'c'.repeat(16)}.json`), '{"jobId": "cc', 'utf-8');
  assert.deepEqual(store.list().map((j) => [j.jobId[0], j.prompt]).sort(), [['a', '纸船'], ['b', '纸船']]);
  assert.throws(() => store.read('c'.repeat(16)), /无法读取.*已保留原文件/);
  assert.equal((errorOf(store.read('b'.repeat(16))!) as ProviderError).code, 'NO_IMAGES');
  store.prune(Date.now() + 29 * 24 * 60 * 60_000);
  assert.equal(fs.readdirSync(store.dir).length, 3);
  store.prune(Date.now() + 31 * 24 * 60 * 60_000);
  assert.deepEqual(fs.readdirSync(store.dir), []);
});
