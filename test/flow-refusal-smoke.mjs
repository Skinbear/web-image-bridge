/**
 * Optional integration test: everything that can go wrong with Google Flow, in a real browser without a window. What
 * matters is what it has cost, and that nothing is ever sent twice. The page is made up (flow-site.mjs), the selectors
 * are those of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { bench, png } from './flow-site.mjs';

const ROBOT = { status: 403, reason: 'PUBLIC_ERROR_UNUSUAL_ACTIVITY', toast: '我们检测到一些异常活动' };
const RULES = { title: '生成失败', text: '此提示可能违反了我们的政策。', charge: '本次生成不计费。' };

test('what goes wrong with Flow', { timeout: 400_000 }, async (t) => {
  const { site, outputDir, step, close } = await bench('refusal');
  const { FlowProvider } = await import('../dist/providers/flow.js');
  const { flowPause } = await import('../dist/providers/flow-pause.js');
  const { generate, videoJobs, videoRequest } = await import('../dist/runner.js');
  const { describeError, formatErrorReport } = await import('../dist/errors.js');
  const { errorOf } = await import('../dist/jobs/store.js');
  const jobs = videoJobs(new FlowProvider(), {}, { render: 20_000, look: 1500, poll: 200, gap: [0, 0], page: 30_000, long: 60_000 });
  const ref = path.join(outputDir, 'ref.png');
  fs.writeFileSync(ref, png(64, 64, 5));

  const picture = async (options) => {
    try {
      return { facts: `done: ${JSON.stringify(await generate({ provider: 'flow', allowFallback: false }, { prompt: 'a boat in trouble', outputDir, ...options }))}` };
    } catch (e) {
      return { facts: `${e.code} ${e.charged}`, e };
    }
  };
  const video = async (options) => {
    const job = await jobs.wait((await jobs.start(videoRequest({ prompt: 'a film in trouble', outputDir, ...options }))).jobId);
    const facts = job.errorCode ? `${job.errorCode} ${job.charged}` : `done: ${JSON.stringify(job)}`;
    // Otherwise the next equal request would go on with this one.
    await jobs.cancel(job.jobId);
    return { facts, e: errorOf(job) };
  };

  try {
    site.addProject('web-image-bridge');
    await step(t, 'a late warning from another task stops the current form before upload or click', async () => {
      for (const [stage, files] of [['Uploading picture', [ref]], ['Ready to send', []]]) {
        const before = [site.made.length, site.uploads.length];
        let warning;
        await assert.rejects(generate({ provider: 'flow', allowFallback: true }, {
          prompt: 'a boat that must not be sent', outputDir, referenceImages: files,
        }, {
          onProgress(message) {
            if (message.startsWith(stage)) warning = flowPause.pause();
          },
        }), { code: 'FLOW_PAUSED', charged: 'no' });
        await warning;
        assert.ok(warning);
        assert.deepEqual([site.made.length, site.uploads.length], before);
        await flowPause.resume();
      }
    });
    for (const [name, make, about, expected, sent] of [
      ['Google takes it for a robot', picture, { quirks: { answer: ROBOT } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['the same, and the page says nothing', picture, { quirks: { silent: true, answer: ROBOT } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['the network warns but the page has a generic toast', picture, { quirks: { answer: { ...ROBOT, toast: '出了点问题' } } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['only the toast warns while the card still says pending', picture, { quirks: { stalePending: true, answer: { status: 403, toast: ROBOT.toast } }, options: { timeoutMs: 1500 } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['an upload is blocked before the prompt is sent', picture, { quirks: { refuseUpload: true, uploadError: ROBOT.toast }, options: { referenceImages: [ref] } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 0],
      ['a rejection on the result card after acceptance', picture, { renderMs: 2500, quirks: { answer: { ...RULES, text: '我们发现了一些异常活动。' } } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['too many today', picture, { quirks: { answer: { status: 429, toast: '您已达到用量限额' } } }, 'QUOTA_EXCEEDED no', 1],
      ['against the rules, said on the card', picture, { quirks: { answer: RULES } }, 'REFUSED no', 1],
      ['it fails without a reason', picture, { quirks: { answer: { ...RULES, text: '出了点问题。' } } }, 'NO_IMAGES no', 1],
      ['nothing comes in time', picture, { renderMs: 60_000, options: { timeoutMs: 1500 } }, 'TIMEOUT no', 1],
      ['a picture is not free here', picture, { quirks: { picturePrice: 4 } }, 'CREDIT_CAP_EXCEEDED no', 0],
      ['the page does not say what it takes', picture, { quirks: { noPrice: true } }, 'CREDIT_CAP_EXCEEDED no', 0],
      ['only the chat of the Agent is there', picture, { quirks: { agentOnly: true } }, 'AGENT_UI_UNSUPPORTED no', 0],
      ['a dialog wants an answer from the user', picture, { quirks: { stubborn: true } }, 'PROMPT_NOT_FOUND no', 0],
      ['the site does not take the file', picture, { quirks: { refuseUpload: true }, options: { referenceImages: [ref] } }, 'UPLOAD_FAILED no', 0],
      ['the model does not take the file', picture, { quirks: { refuseFile: true }, options: { referenceImages: [ref] } }, 'FEATURE_UNAVAILABLE no', 0],

      ['the site cannot be reached', video, { quirks: { drop: Infinity } }, 'INTERNAL_ERROR no', 0],
      ['a video costs more than is allowed', video, { options: { maxCredits: 9 } }, 'CREDIT_CAP_EXCEEDED no', 0],
      ['the page does not say what a video takes', video, { quirks: { noPrice: true } }, 'CREDIT_CAP_EXCEEDED no', 0],
      ['not enough credits on the account', video, { account: { credits: 9, plan: 'PRO' } }, 'INSUFFICIENT_CREDITS no', 0],
      ['4K without the plan for it', video, { options: { resolution: '4k' } }, 'FEATURE_UNAVAILABLE no', 0],
      ['Google takes a video for the work of a robot', video, { quirks: { answer: ROBOT } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['the same on a slow connection, long after the page has drawn the video', video, { quirks: { answer: ROBOT, answerMs: 9500 } }, 'RECAPTCHA_UNUSUAL_ACTIVITY no', 1],
      ['a gateway gives up: nobody knows', video, { quirks: { answer: { status: 504 } } }, 'SUBMIT_FAILED maybe', 1],
      ['a video against the rules', video, { quirks: { answer: { ...RULES, charge: '我们将退还本次生成的费用。' } } }, 'REFUSED yes', 1],
      ['a video against the rules that has cost nothing', video, { quirks: { answer: RULES } }, 'REFUSED no', 1],
      ['no video comes in time', video, { renderMs: 60_000, options: { timeoutMs: 1000 } }, 'TIMEOUT maybe', 1],
    ]) {
      await step(t, `${name}: ${expected}, ${sent ? 'sent once' : 'nothing is sent'}`, async () => {
        const before = site.made.length;
        const { options, ...rest } = about;
        Object.assign(site, rest);
        const { facts, e } = await make(options);
        assert.equal(facts, expected, String(e?.stack));
        assert.equal(site.made.length, before + sent);
        const { debugDir, code } = describeError(e, 'flow');
        // The price is what it is: nobody has to look at the page for that.
        if (make === picture || code !== 'CREDIT_CAP_EXCEEDED') assert.ok(fs.existsSync(path.join(debugDir ?? '', 'dom.html')), 'with a copy of the page');
        const report = formatErrorReport(describeError(e, 'flow'));
        assert.match(report, { no: /积分：没有扣除/, yes: /积分：.*已经扣除/, maybe: /积分：可能已经扣除，不要重新提交/ }[e.charged], report);
        if (rest.quirks?.stubborn) assert.match(e.reply, /请先确认新的条款/);
        if (rest.quirks?.drop) assert.match(report, /网络连接失败（ERR_/);
        if (code === 'RECAPTCHA_UNUSUAL_ACTIVITY') {
          const { pausedAt } = flowPause;
          assert.ok(pausedAt);
          const uploads = site.uploads.length;
          const blocked = await picture({ referenceImages: [ref] });
          const stopped = await video({ firstFrame: ref });
          assert.equal(blocked.facts, 'FLOW_PAUSED no');
          assert.equal(stopped.facts, 'FLOW_PAUSED no');
          assert.deepEqual([site.made.length, site.uploads.length, flowPause.pausedAt], [before + sent, uploads, pausedAt]);
          await flowPause.resume(pausedAt);
        } else assert.equal(flowPause.pausedAt, undefined);
      });
    }
    await step(t, 'it fails while nobody looks, and the project no longer shows it: that is said once, and is final', async () => {
      const before = site.made.length;
      const quick = videoJobs(new FlowProvider(), {}, { render: 5000, look: 1000, poll: 200, gap: [0, 0], page: 30_000, long: 60_000 });
      const wish = () => videoRequest({ prompt: 'a film that nobody saw fail', outputDir });
      Object.assign(site, { renderMs: 3000, quirks: { answer: RULES } });
      const { jobId } = await quick.start(wish(), { follow: false });
      const sent = await quick.wait(jobId);
      assert.deepEqual([sent.status, sent.charged], ['running', 'yes']);
      await delay(3000);
      await quick.resume(jobId);
      const job = await quick.wait(jobId);
      assert.deepEqual([job.errorCode, job.charged, job.final, site.made.length], ['NO_IMAGES', 'maybe', true, before + 1], job.errorMessage);
      const report = formatErrorReport(describeError(errorOf(job), 'flow'));
      assert.match(report, /^\[NO_IMAGES\][\s\S]*没有[\s\S]*积分：/);
      assert.doesNotMatch(report, /video-status|get_media_task/);
      // Still in the making after that time is something else.
      Object.assign(site, { renderMs: 60_000, quirks: {} });
      const slow = await quick.wait((await quick.start(wish())).jobId);
      assert.deepEqual([slow.errorCode, slow.charged, slow.final, slow.jobId === jobId], ['TIMEOUT', 'maybe', undefined, false], slow.errorMessage);
      await quick.cancel(slow.jobId);
    });
    assert.deepEqual([site.files, site.created], [[], 0]);
  } finally {
    await jobs.close();
    await close();
  }
});
