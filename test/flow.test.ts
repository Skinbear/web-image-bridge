import './setup.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { idleTimeoutMs } from '../src/browser/broker.js';
import { visibilityForProvider } from '../src/browser/visibility.js';
import { describeError, formatErrorReport } from '../src/errors.js';
import { selectorGroups, selectorsFor } from '../src/providers/config.js';
import { FlowPause, flowPause } from '../src/providers/flow-pause.js';
import {
  assertOfficialFlowUrl, checkFlowImage, checkFlowVideo, checkPrice, flowBudget, flowPageOf, flowProjectOf, flowProjectUrl, planFlowVideo, priceProblem,
} from '../src/providers/flow-rules.js';
import { jitter } from '../src/providers/locators.js';
import { DEFAULT_ORDER, MAKES, PROVIDER_CHOICES, providerOrder, takesCredits, videoChoices } from '../src/providers/router.js';
import { shorten } from '../src/providers/base.js';
import { describeSurvey, stateOf, withoutIds, withoutMail, type Look, type Survey } from '../src/providers/survey.js';
import { FIRST_FOR_VIDEOS, ProviderError, type GenerateVideoOptions, type ProviderErrorCode } from '../src/providers/types.js';
import { JobStore, type VideoJob } from '../src/jobs/store.js';
import { channelRule, checkSwitchedOn, flowRequest } from '../src/runner.js';
import { InvalidInputError } from '../src/utils/input.js';
import { defaultOutputDir, defaultVideoDir, routeEnv } from '../src/utils/settings.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-flow-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** What is wrong with it, as the user reads it. */
function refused(work: () => unknown): string | undefined {
  try {
    work();
  } catch (e) {
    assert.ok(e instanceof InvalidInputError, String(e));
    const { reason, recovery } = describeError(e);
    return [reason, ...recovery].join('\n');
  }
  return undefined;
}

test('the browser that is signed in to Google opens only addresses of Flow', () => {
  for (const url of [
    'https://flow.google.com/', 'HTTPS://FLOW.GOOGLE.COM', 'https://flow.google.com:443/project/a-1?tab=2#x', 'https://flow.google.com/u/1/project/a-1',
    'https://labs.google/fx/tools/flow', 'https://labs.google/fx/zh/tools/flow/project/a-1', 'https://labs.google/fx/zh-CN/tools/flow?x=1', 'https://accounts.google.com/signin',
  ]) assert.equal(assertOfficialFlowUrl(url).href, new URL(url).href);
  for (const url of [
    '', 'flow.google.com', 'http://flow.google.com/', 'https://flow.google.com:8443/', 'https://me:secret@flow.google.com/', 'https://flow.google.com@evil.example/',
    'https://flow.google.com.evil.example/', 'https://evil.example/flow.google.com?token=secret', 'https://sub.flow.google.com/', 'https://google.com/',
    'https://labs.google/', 'https://labs.google/fx/tools/flowers', 'https://labs.google/fx/tools/image-fx', 'https://labs.google/fx/a/b/tools/flow',
    'https://labs.google.evil.example/fx/tools/flow', 'javascript:alert(1)', 'file:///C:/x', 'data:text/html,x',
  ]) {
    const why = refused(() => assertOfficialFlowUrl(url));
    assert.match(why ?? '', /不是 Google Flow 的官方地址[\s\S]*https:\/\/flow\.google\.com\//, url);
    assert.doesNotMatch(why!, /secret/);
  }
  assert.match(refused(() => assertOfficialFlowUrl('https://flow.google.com/project/<项目 ID>'))!, /换成你自己的/, 'the example, copied as it is');
});

test('a project address is cut down to the project, whatever has been copied', () => {
  const project = 'https://flow.google.com/project/0a1b-2c';
  for (const url of [project, `${project}/`, `${project}?tab=x#y`, `${project}/scene/9`, 'https://labs.google/fx/tools/flow/project/0a1b-2c', 'https://labs.google/fx/zh/tools/flow/project/0a1b-2c?a']) {
    assert.equal(flowProjectUrl(url), project);
  }
  assert.equal(flowProjectUrl('https://flow.google.com/u/1/project/0a1b-2c?x'), 'https://flow.google.com/u/1/project/0a1b-2c', 'another of several accounts');
  for (const url of ['https://flow.google.com/', 'https://flow.google.com/project/', 'https://accounts.google.com/project/a', 'https://evil.example/project/a']) assert.ok(refused(() => flowProjectUrl(url)), url);
  assert.deepEqual(
    [project, 'https://flow.google.com/', 'https://labs.google/fx/tools/flow', 'https://accounts.google.com/x', 'https://evil.example/project/a', 'about:blank', ''].map(flowPageOf),
    ['project', 'home', 'home', 'sign-in', 'other', 'other', 'other'],
  );
  assert.deepEqual([flowProjectOf({}), flowProjectOf({ FLOW_PROJECT_URL: ' ' }), flowProjectOf({ FLOW_PROJECT_URL: ` ${project}/ ` })], [undefined, undefined, project]);
  assert.match(refused(() => flowProjectOf({ FLOW_PROJECT_URL: 'https://flow.google.com/' }))!, /FLOW_PROJECT_URL/);
});

test('a limit for credits that cannot be understood stops the task, it is never replaced by a higher one', () => {
  assert.deepEqual(flowBudget({}), { maxCredits: 30, allowVideoSpend: true });
  assert.deepEqual(flowBudget({ FLOW_MAX_CREDITS_PER_CALL: ' 0 ', FLOW_ALLOW_VIDEO_SPEND: 'False' }), { maxCredits: 0, allowVideoSpend: false });
  for (const value of ['-1', '1.5', 'none', '1e3', '10 credits', 'NaN']) assert.match(refused(() => flowBudget({ FLOW_MAX_CREDITS_PER_CALL: value }))!, /FLOW_MAX_CREDITS_PER_CALL/, value);
  for (const value of ['0', 'no', 'off', 'ture']) assert.match(refused(() => flowBudget({ FLOW_ALLOW_VIDEO_SPEND: value }))!, /FLOW_ALLOW_VIDEO_SPEND/, value);
});

test('a price is allowed only when it has been read, and is within both limits', () => {
  const [usual, none, saving] = [{ maxCredits: 30, allowVideoSpend: true }, { maxCredits: 0, allowVideoSpend: true }, { maxCredits: 30, allowVideoSpend: false }];
  for (const [credits, limit, budget] of [[30, undefined, usual], [4, 4, usual], [0, 0, none], [0, undefined, saving]] as const) assert.equal(priceProblem(credits, limit, budget), undefined);
  for (const [credits, limit, budget, why] of [
    [31, undefined, usual, /31 credits.*no more than 30/], [31, 500, usual, /no more than 30/], [5, 4, usual, /no more than 4/], [1, undefined, none, /no more than 0/],
    [1, 30, saving, /FLOW_ALLOW_VIDEO_SPEND/], [undefined, 30, usual, /does not say/], [NaN, 30, usual, /does not say/], [-3, 30, usual, /does not say/], [undefined, 0, none, /does not say/],
  ] as const) assert.match(priceProblem(credits, limit, budget) ?? '', why);
  assert.throws(() => checkPrice(31), { code: 'CREDIT_CAP_EXCEEDED', charged: 'no', kind: 'video' });
  assert.doesNotThrow(() => checkPrice(30));
  const pauses = Array.from({ length: 2000 }, () => jitter(1000));
  assert.ok(Math.min(...pauses) >= 750 && Math.max(...pauses) <= 1250 && new Set(pauses).size > 100);
});

test('what no model of Flow can do is refused before a page is opened', () => {
  const pictures = (count: number) => Array.from({ length: count }, (_, i) => `${i}.png`);
  for (const fine of [{}, { model: 'nano-banana-3', resolution: '8k', count: 4, aspectRatio: '1:8', referenceImages: pictures(14) }] as const) assert.equal(refused(() => checkFlowImage(fine)), undefined);
  for (const [wrong, why] of [
    [{ model: 'nano-banana-pro' }, /图片模型应为 nano-banana-3、nano-banana-2\.1 或 nano-banana-2-lite，不能是 nano-banana-pro/],
    [{ aspectRatio: '7:5' }, /图片比例/], [{ resolution: '16k' }, /清晰度/], [{ count: 0 }, /张数/], [{ count: 5 }, /张数/], [{ referenceImages: pictures(15) }, /最多用 14 张参考图/],
  ] as const) assert.match(refused(() => checkFlowImage(wrong as object)) ?? '', why);

  const veo = { model: 'veo-3.1-lite' } as const;
  const omni = { model: 'omni-flash-1.2' } as const;
  for (const fine of [
    {}, { durationSeconds: 3 }, { ...veo, durationSeconds: 6 }, { ...omni, durationSeconds: 15, resolution: '360p', mode: 'extend' },
    { ...veo, mode: 'ingredients', durationSeconds: 8 }, { ...veo, mode: 'frames', durationSeconds: 4, resolution: '720p' }, { maxCredits: 0, count: 1, aspectRatio: '9:16' },
  ] as Partial<GenerateVideoOptions>[]) assert.equal(refused(() => checkFlowVideo(fine)), undefined, JSON.stringify(fine));
  for (const [wrong, why] of [
    [{ model: 'veo-3.1-fast' }, /视频模型/], [{ model: 'omni-flash-1.1' }, /视频模型/], [{ mode: 'remix' }, /视频模式/], [{ aspectRatio: '1:1' }, /16:9 或 9:16/],
    [{ resolution: '270p' }, /清晰度/], [{ count: 5 }, /个数/], [{ maxCredits: -1 }, /积分/], [{ maxCredits: 1.5 }, /积分/], [{ projectUrl: 'https://evil.example/project/a' }, /官方地址/],
    [{ ...veo, durationSeconds: 5 }, /时长应为 4、6 或 8 秒/], [{ ...omni, durationSeconds: 16 }, /3 到 15 秒之间的整数/], [{ ...omni, durationSeconds: 4.5 }, /时长/], [{ durationSeconds: 2 }, /时长/],
    // Not in the list of models, but in support.google.com/flow/answer/16352836.
    [{ ...veo, mode: 'reference', durationSeconds: 4 }, /用参考图时.*8 秒/], [{ ...veo, mode: 'extend' }, /不能修改或续写/], [{ ...veo, mode: 'edit' }, /不能修改或续写/], [{ ...veo, resolution: '360p' }, /360p/],
  ] as const) assert.match(refused(() => checkFlowVideo(wrong as object)) ?? '', why, JSON.stringify(wrong));
});

test('the cheapest model that can make it, and what the page has to be set to', () => {
  const [both, omni] = [['veo-3.1-lite', 'omni-flash-1.2'], ['omni-flash-1.2']];
  const usual = { type: 'ingredients', models: both, resolution: '720p', seconds: 8, files: [] };
  for (const [wish, plan] of [
    [{}, {}],
    [{ durationSeconds: 4 }, { seconds: 4 }],
    [{ durationSeconds: 5 }, { seconds: 5, models: omni }],
    [{ resolution: '360p' }, { resolution: '360p', models: omni }],
    // The site makes these from a video in 720p.
    [{ resolution: '1080p' }, {}],
    [{ resolution: '4k', durationSeconds: 15 }, { seconds: 15, models: omni }],
    [{ model: 'veo-3.1-lite', durationSeconds: 6 }, { models: ['veo-3.1-lite'], seconds: 6 }],
    [{ referenceImages: ['a', 'b'] }, { files: [{ path: 'a' }, { path: 'b' }] }],
    [{ referenceImages: ['a'], mode: 'reference' }, { files: [{ path: 'a' }] }],
    [{ firstFrame: 'a' }, { type: 'frames', files: [{ path: 'a', frame: 0 }] }],
    [{ firstFrame: 'a', mode: 'i2v' }, { type: 'frames', files: [{ path: 'a', frame: 0 }] }],
    [{ firstFrame: 'a', lastFrame: 'b' }, { type: 'frames', files: [{ path: 'a', frame: 0 }, { path: 'b', frame: 1 }] }],
  ] as [Partial<GenerateVideoOptions>, object][]) assert.deepEqual(planFlowVideo(wish), { ...usual, ...plan }, JSON.stringify(wish));
  for (const [wrong, why] of [
    [{ lastFrame: 'b' }, /先有首帧/], [{ mode: 'frames' }, /先有首帧/], [{ mode: 'i2v', firstFrame: 'a', lastFrame: 'b' }, /只用首帧/], [{ mode: 'ingredients' }, /至少要有一张参考图/],
    [{ mode: 't2v', firstFrame: 'a' }, /用不上/], [{ mode: 't2v', referenceImages: ['a'] }, /用不上/], [{ firstFrame: 'a', referenceImages: ['b'] }, /不能混用/], [{ mode: 'ingredients', referenceImages: ['a'], lastFrame: 'b' }, /不能混用/],
  ] as [Partial<GenerateVideoOptions>, RegExp][]) assert.match(refused(() => planFlowVideo(wrong)) ?? '', why, JSON.stringify(wrong));
  for (const mode of ['edit', 'extend'] as const) assert.throws(() => planFlowVideo({ mode }), { code: 'FEATURE_UNAVAILABLE', charged: 'no' });
});

test('a video as every channel is asked for it, in the words of Flow', () => {
  const pictures = ['one', 'two'].map((name) => path.join(dir, `${name}.png`));
  for (const file of pictures) fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  const [one] = pictures;
  const ask = (more: object) => {
    const { prompt, outputDir, firstFrame, lastFrame, referenceImages, ...rest } = flowRequest({ kind: 'video', prompt: 'x', outputDir: 'of the others', ...more });
    assert.deepEqual([prompt, outputDir], ['x', defaultVideoDir('flow')], 'it has a folder of its own');
    return [firstFrame, lastFrame, referenceImages, Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined))];
  };
  assert.deepEqual(ask({ durationSec: 5, aspectRatio: '9:16', timeoutMs: 70_000 }), [undefined, undefined, [], { durationSeconds: 5, aspectRatio: '9:16', timeoutMs: 70_000 }]);
  // One picture starts to move, as with the other channels. Several, or one with this mode, are things that appear.
  assert.deepEqual(ask({ referenceImages: [one] }), [one, undefined, [], {}]);
  assert.deepEqual(ask({ referenceImages: pictures }), [undefined, undefined, pictures, {}]);
  assert.deepEqual(ask({ referenceImages: [one], flowVideo: { mode: 'ingredients', maxCredits: 4 } }), [undefined, undefined, [one], { mode: 'ingredients', maxCredits: 4 }]);
  assert.deepEqual(ask({ flowVideo: { firstFrame: one, lastFrame: pictures[1] } }), [one, pictures[1], [], {}]);
  assert.equal(flowRequest({ kind: 'video', prompt: 'x', outputDir: '' }, dir).outputDir, dir);
  for (const [more, why] of [
    [{ durationSec: 20 }, /3 到 15 秒/], [{ aspectRatio: '1:1' }, /16:9 或 9:16/], [{ referenceImages: ['a.mp4'] }, /不能用视频/], [{ flowVideo: { lastFrame: one } }, /先有首帧/],
    [{ flowVideo: { count: 5 } }, /视频个数/], [{ flowVideo: { model: 'veo-3.1-lite' }, durationSec: 5 }, /4、6 或 8 秒/],
  ] as const) assert.match(refused(() => ask(more)) ?? '', why, JSON.stringify(more));
});

test('Flow is a channel for pictures and for videos, and the only one that takes credits', () => {
  assert.deepEqual([DEFAULT_ORDER, FIRST_FOR_VIDEOS], [['chatgpt', 'gemini', 'flow', 'muse'], ['flow', 'muse']]);
  assert.deepEqual([MAKES.flow, DEFAULT_ORDER.filter(takesCredits)], [['image', 'video'], ['flow']]);
  assert.deepEqual([PROVIDER_CHOICES, videoChoices()], [['auto', 'chatgpt', 'gemini', 'flow', 'muse'], ['auto', 'flow', 'muse', 'gemini']]);
  const env = { DEFAULT_PROVIDER_ORDER: 'flow,muse', DEFAULT_VIDEO_PROVIDER_ORDER: 'gemini,flow' };
  assert.deepEqual([providerOrder(env), providerOrder(env, 'video')], [['flow', 'muse', 'chatgpt', 'gemini'], ['gemini', 'flow', 'muse']]);
  for (const kind of ['image', 'video'] as const) {
    assert.doesNotThrow(() => checkSwitchedOn({ provider: 'flow', kind }, {}));
    assert.throws(() => checkSwitchedOn({ provider: 'flow', kind }, { DISABLED_PROVIDERS: 'flow', DISABLED_VIDEO_PROVIDERS: 'flow' }), InvalidInputError);
  }
  const names = selectorGroups(selectorsFor('flow')).map(([name]) => name);
  for (const name of ['promptInput', 'sendButton', 'flow.price', 'flow.tile']) assert.ok(names.includes(name), name);
});

test('a selector file from before Flow goes on working, and one that lacks something says what', () => {
  const ours = selectorsFor('flow');
  const use = (name: string, content: object) => {
    process.env.WIB_SELECTORS = path.join(dir, `${name}.json`);
    fs.writeFileSync(process.env.WIB_SELECTORS, JSON.stringify(content), 'utf-8');
    return selectorsFor('flow');
  };
  try {
    assert.deepEqual(use('old', { chatgpt: selectorsFor('chatgpt') }), ours);
    const { flow, ...rest } = ours;
    assert.deepEqual(use('general', { flow: rest }).flow, flow);
    assert.throws(() => use('prompt', { flow: { ...ours, promptInput: undefined } }), /flow\.promptInput/);
    assert.throws(() => use('price', { flow: { ...ours, flow: { ...flow, controls: { ...flow!.controls, price: [] } } } }), /flow\.flow\.controls\.price/);
  } finally {
    delete process.env.WIB_SELECTORS;
  }
});

test('the new variables win over the old ones, and the new defaults are those of Flow alone', () => {
  const order = (env: Record<string, string>) => providerOrder(routeEnv(env, { preferredProvider: 'muse' }));
  assert.deepEqual(order({}), ['muse', 'chatgpt', 'gemini', 'flow']);
  assert.deepEqual(order({ DEFAULT_PROVIDER_ORDER: 'gemini' }), ['gemini', 'chatgpt', 'flow', 'muse']);
  assert.deepEqual(order({ DEFAULT_PROVIDER_ORDER: 'gemini', DEFAULT_IMAGE_PROVIDER_ORDER: 'chatgpt,flow,muse' }), ['chatgpt', 'flow', 'muse', 'gemini']);
  assert.deepEqual(
    [{}, { BROWSER_VISIBILITY: 'minimized' }, { BROWSER_VISIBILITY: 'headless', FLOW_VISIBILITY: 'offscreen' }].map((e) => [visibilityForProvider('flow', e), visibilityForProvider('gemini', e)]),
    [['headless', 'headless'], ['minimized', 'minimized'], ['offscreen', 'headless']],
  );
  const env = { ...process.env };
  try {
    const idle = () => ['msedge', 'msedge-gemini', 'chrome-flow'].map(idleTimeoutMs);
    assert.deepEqual(idle(), [300_000, 300_000, 120_000]);
    process.env.BROWSER_IDLE_MS = '5000';
    assert.deepEqual(idle(), [5000, 5000, 5000]);
    process.env.BROWSER_IDLE_CLOSE_MS = '7000';
    assert.deepEqual(idle(), [7000, 7000, 7000]);
    process.env.BROWSER_IDLE_CLOSE_MS = 'soon';
    assert.deepEqual(idle(), [300_000, 300_000, 120_000]);

    delete process.env.WEB_IMAGE_OUTPUT_DIR;
    const saved = { outputDir: path.join(dir, 'pictures') };
    assert.deepEqual([defaultVideoDir('muse', saved), defaultVideoDir(undefined, saved), defaultOutputDir(saved)], Array(3).fill(saved.outputDir));
    assert.equal(defaultVideoDir('flow', saved), path.join(os.homedir(), 'Videos', 'web-image-bridge'));
    process.env.WEB_VIDEO_OUTPUT_DIR = path.join(dir, 'videos');
    assert.deepEqual([defaultVideoDir('muse', saved), defaultVideoDir('flow', saved), defaultOutputDir(saved)], [path.join(dir, 'videos'), path.join(dir, 'videos'), saved.outputDir]);
  } finally {
    process.env = env;
  }
});

test('a chat model is told by name which channel the user has chosen', () => {
  const chosen = { DEFAULT_PROVIDER_ORDER: 'gemini', DEFAULT_VIDEO_PROVIDER_ORDER: 'flow' };
  assert.match(channelRule('image', chosen), /默认生图渠道是 Gemini/);
  assert.match(channelRule('video', chosen), /默认视频渠道是 Flow/);
  for (const kind of ['image', 'video'] as const) assert.match(channelRule(kind, {}), /没有指定默认.*自动选择/);
  // A choice that is switched off is none.
  assert.doesNotMatch(channelRule('image', { ...chosen, DISABLED_PROVIDERS: 'gemini' }), /Gemini/);
  assert.match(channelRule('image', { DISABLED_PROVIDERS: 'chatgpt,gemini,flow,muse' }), /都已.*停用/);
});

test('every way in which Flow can fail says what to do and what it has cost', async () => {
  const report = (code: ProviderErrorCode, about: Partial<ProviderError> = {}) =>
    formatErrorReport(describeError(Object.assign(new ProviderError(code, `flow: ${code}`), { charged: 'no', ...about })));
  const codes = [
    'CREDIT_CAP_EXCEEDED', 'INSUFFICIENT_CREDITS', 'RECAPTCHA_UNUSUAL_ACTIVITY', 'FLOW_PAUSED', 'SELECTOR_DRIFT', 'AGENT_UI_UNSUPPORTED', 'PEAK_HOURS_RESTRICTED', 'REGION_UNSUPPORTED', 'FEATURE_UNAVAILABLE',
  ] as const;
  const reasons = codes.map((code) => {
    for (const kind of ['image', 'video'] as const) assert.match(report(code, { kind }), new RegExp(`^\\[${code}\\] .*[\\u4e00-\\u9fff].*\\n积分：没有扣除。\\n恢复方法：\\n  1\\. `));
    return report(code).split('\n')[0];
  });
  assert.equal(new Set(reasons).size, codes.length);
  for (const code of ['CREDIT_CAP_EXCEEDED', 'INSUFFICIENT_CREDITS', 'RECAPTCHA_UNUSUAL_ACTIVITY', 'SELECTOR_DRIFT'] as const) assert.match(report(code), /不要重试/, code);
  await flowPause.pause();
  for (const code of ['RECAPTCHA_UNUSUAL_ACTIVITY', 'FLOW_PAUSED'] as const) {
    const message = report(code, { kind: 'video' });
    assert.match(message, /不要重试[\s\S]*1 分钟后自动恢复，不用操作[\s\S]*旧任务不会重发/);
    assert.doesNotMatch(message, /flow-resume|VISIBILITY|重新生成|重新提交|也可以指定用/);
  }
  await flowPause.resume();
  for (const code of ['RECAPTCHA_UNUSUAL_ACTIVITY', 'FLOW_PAUSED'] as const) {
    // A task of yesterday: nobody has to lift anything any more.
    assert.match(report(code), /暂停已经结束[\s\S]*旧任务不会重发/);
    assert.doesNotMatch(report(code), /flow-resume|自动恢复/);
  }
  fs.writeFileSync(flowPause.file, '{', 'utf-8');
  assert.match(report('FLOW_PAUSED'), /手动打开 Flow[\s\S]*恢复提交[\s\S]*flow-resume/, 'nobody knows when a damaged record ends');
  await flowPause.resume();
  assert.match(report('FLOW_PAUSED'), /未提交生成请求/);
  assert.match(report('SELECTOR_DRIFT', { kind: 'video' }), /inspect -P flow --url "项目地址"/);
  assert.match(report('TIMEOUT', { kind: 'video', charged: 'maybe' }), /积分：可能已经扣除，不要重新提交/);
  assert.match(report('DOWNLOAD_FAILED', { kind: 'video', charged: 'yes' }), /积分：已经扣除，不要重新提交/);
  assert.doesNotMatch(report('TIMEOUT', { charged: undefined }), /积分/, 'the other platforms know nothing of credits');
  // The site itself says that there is no video. Nobody else can promise that the credits come back.
  for (const code of ['REFUSED', 'NO_IMAGES'] as const) assert.match(report(code, { kind: 'video', charged: 'yes' }), /积分：生成开始时已经扣除。.*1 小时内自动退回/, code);
  for (const charged of ['no', 'maybe'] as const) assert.doesNotMatch(report('REFUSED', { kind: 'video', charged }), /退回/, charged);
  assert.match(report('INTERRUPTED', { kind: 'video' }), /提交之前就退出.*\n积分：没有扣除/);
  // A video that has been sent is fetched. Nobody is told to ask for it again, or to change its settings.
  const sent = { kind: 'video', charged: 'yes', jobId: 'abc123abc123', projectUrl: 'https://flow.google.com/project/a-1' } as const;
  for (const code of ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED', 'PROMPT_NOT_FOUND', 'SUBMIT_FAILED', 'TIMEOUT', 'DOWNLOAD_FAILED', 'FEATURE_UNAVAILABLE', 'RECAPTCHA_UNUSUAL_ACTIVITY'] as const) {
    const said = report(code, sent);
    assert.match(said, /video-status --job abc123abc123/, code);
    assert.doesNotMatch(said, /重新生成视频|再试一次|重试一次|换一个模型|--project-url|timeout_ms/, `${code}: ${said}`);
  }
  const crashed = formatErrorReport(describeError(Object.assign(new Error('Target crashed'), sent), 'flow'));
  assert.match(crashed, /video-status --job abc123abc123[\s\S]*project\/a-1/);
  assert.doesNotMatch(crashed, /重试/);
  for (const [code, reply] of [['REFUSED', '违反政策'], ['UPLOAD_FAILED', '格式不对'], ['SUBMIT_FAILED', '人太多'], ['NO_IMAGES', '出了点问题']] as const) {
    assert.match(report(code, { kind: 'image', reply }), new RegExp(`网页上写着：「${reply}」`), code);
  }
  assert.match(formatErrorReport(describeError(Object.assign(new Error('Target crashed'), { charged: 'yes' }), 'flow')), /^\[INTERNAL_ERROR\].*\n积分：已经扣除，不要重新提交/);
  const offline = (about: object) => formatErrorReport(describeError(Object.assign(new Error('flow: the page cannot be loaded: net::ERR_CONNECTION_CLOSED'), about), 'flow'));
  assert.match(offline({ charged: 'no' }), /^\[INTERNAL_ERROR\] .*网络连接失败（ERR_CONNECTION_CLOSED）.*\n积分：没有扣除[\s\S]*代理.*再重试一次/);
  assert.match(offline(sent), /video-status --job abc123abc123[\s\S]*代理/);
  assert.doesNotMatch(offline(sent), /重试/);
});

const button = (label: string, state: Record<string, string> = {}, role = 'button') => ({ role, label, state, where: 'app-root > button', box: [0, 0, 10, 10] });
const look = (about: Partial<Look> = {}): Look => ({ controls: [], fileInputs: [], overlays: [], backdrops: [], scrollers: [], media: [], ...about });

test('the copies of a page: what is new in it, and what must not be in them', () => {
  const keys = (about: Partial<Look>) => [...stateOf(look(about)).keys()];
  assert.deepEqual(keys({ controls: [button('Making it, 12 %')] }), keys({ controls: [button('Making it, 97 %')] }), 'progress is not news');
  for (const other of [button('Stop'), button('Agent', { checked: 'false' }), button('Agent', { checked: 'true' }, 'switch')]) {
    assert.notDeepEqual(keys({ controls: [button('Agent', { checked: 'true' })] }), keys({ controls: [other] }));
  }
  const picture = { tag: 'img', src: 'https://a.example/1.png', size: [9, 9], shown: [9, 9], label: '', where: '' };
  assert.deepEqual(keys({ media: [picture] }), keys({ media: [picture, { ...picture, src: 'https://a.example/2.png' }] }));
  assert.notDeepEqual(keys({ media: [picture] }), keys({ media: [{ ...picture, tag: 'video' }] }));
  assert.deepEqual([...stateOf({ ...look(), frames: [look({ controls: [button('Credits')] })] }).values()], ['Credits']);

  assert.equal(withoutMail('Account: Some One (some.one+x@mail.example.com)'), 'Account: Some One ((e-mail))');
  assert.equal(withoutIds('/v1/projects/0a1b2c3d-0000-1111-2222-333344445555/flowMediaGenerationList'), '/v1/projects/<id>/flowMediaGenerationList');
  const short = shorten('a'.repeat(700) + 'b'.repeat(500) + 'c'.repeat(300), 1000);
  assert.match(short, /^a{700}\n<!-- 500 characters left out -->\nc{300}$/, 'the layers on top are at the very end');
});

test('the terminal shows what matters on the page, and what is missing', () => {
  const survey: Survey = {
    ...look(), url: 'https://flow.google.com/project/a-1', title: '', language: ['zh-CN', 'zh-CN'], viewport: [1, 1, 1], signedIn: true, frames: [], requests: {},
  };
  const full = describeSurvey({
    ...survey,
    controls: [button('Agent', { checked: 'true' }, 'switch'), button('Describe it', {}, 'textbox'), button('Create', { disabled: 'true' }), button('Create', { disabled: 'true' })],
    fileInputs: [{ accept: 'image/*', multiple: true, where: 'input' }],
    overlays: [{ element: 'div', class: '', text: 'One Two', where: '' }], backdrops: ['x'],
    scrollers: [{ element: 'cdk-virtual-scroll-viewport', class: '', virtual: true, height: [200, 4000], where: '' }],
    media: [{ tag: 'img', src: 'https://a.example/1.png', size: [640, 480], shown: [160, 120], label: '', where: '' }, { tag: 'img', src: 'data:image/png', size: [9, 9], shown: [9, 9], label: '', where: '' }],
  }).join('\n');
  for (const part of [
    '（项目页，语言 zh-CN / zh-CN）', 'Google 登录 有', 'Agent 开关  1 个：switch「Agent」(checked=true)', '输入框      1 个：textbox「Describe it」',
    '按钮和菜单  2 个：switch「Agent」(checked=true)、button「Create」(disabled=true)', '（可多选）', 'div「One Two」；遮罩 1 个', '（CDK 虚拟滚动） 200/4000px', '图片 1 张，视频 0 个', '来自 a.example',
  ]) assert.ok(full.includes(part), `${part}\n${full}`);
  const empty = describeSurvey({ ...survey, url: 'https://flow.google.com/', signedIn: false }).join('\n');
  assert.match(empty, /不是项目页[\s\S]*Google 登录 没有[\s\S]*Agent 开关  没有找到/);
});

/** The command line from source, with a home of its own. What stands in for the browser cannot be started. */
function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const script = [
    "import os from 'node:os'; const [home, ...args] = process.argv.slice(1); os.homedir = () => home;",
    "process.argv = [process.execPath, 'cli', ...args]; await import('./src/cli.ts');",
  ].join('\n');
  return new Promise((resolve) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir, ...args], {
    encoding: 'utf-8', timeout: 20_000, windowsHide: true, env: { ...process.env, BROWSER_CDP_URL: '', BROWSER_PATH: path.resolve('package.json') },
  }, (error, out, err) => resolve({ code: error ? Number(error.code) : 0, out, err })));
}

const video = (...options: string[]) => ['video', '-P', 'flow', '-p', 'x', ...options];

test('the command line refuses what Flow cannot do before it starts a browser', { timeout: 60_000 }, async () => {
  const picture = ['gen', '-P', 'flow', '-p', 'x'];
  const photo = path.join(dir, 'photo.png');
  fs.writeFileSync(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await Promise.all(([
    [['inspect', '--provider', 'flow', '--url', 'https://flow.google.com.evil.example/project/a'], 1, /^\s*\[INVALID_INPUT\] 这不是 Google Flow 的官方地址/],
    [['inspect', '-P', 'flow', '--url', 'https://flow.google.com/project/<项目 ID>'], 1, /\[INVALID_INPUT\][\s\S]*换成你自己的/],
    [['inspect', '-P', 'gemini', '--watch'], 2, /--watch is for Flow only/],
    [['inspect', '-P', 'flow', '--video'], 2, /leave out --video/],
    [['login', 'flow', 'gemini'], 2, /one platform/],
    // An option that limits what is spent, or changes what is made, never does nothing without a word.
    [['video', '-P', 'gemini', '-p', 'x', '--dry-run'], 2, /--dry-run is only for videos of Flow/],
    [['video', '-p', 'x', '--max-credits', '4'], 2, /--max-credits is only for videos of Flow/],
    [['gen', '-p', 'x', '--resolution', '4k'], 2, /--resolution is only for Flow \(-P flow\)/],
    [[...picture, '--dry-run'], 2, /--dry-run is only for videos of Flow/],
    [[...picture, '--mode', 'thinking'], 2, /--model/],
    [[...picture, '--count', '5'], 1, /\[INVALID_INPUT\].*张数/],
    [video('--max-credits', 'lots'), 1, /\[INVALID_INPUT\].*积分/],
    [video('--duration', '20'), 1, /\[INVALID_INPUT\].*时长/],
    [video('--first-frame', path.join(dir, 'none.png')), 1, /\[INVALID_INPUT\]/],
    [video('--ref-image', photo, '--mode', 't2v'), 1, /\[INVALID_INPUT\].*用不上/],
    [video('--ref-image', photo, '--first-frame', photo), 1, /\[INVALID_INPUT\].*用不上[\s\S]*不能混用/],
    [video('-r', path.join(dir, 'clip.mp4')), 1, /\[INVALID_INPUT\] Flow 生成视频时只能用图片当参考，不能用视频[\s\S]*Muse 或 Gemini/],
    [['video-status', '--job', '../../settings'], 1, /\[INVALID_INPUT\] 任务编号无效/],
    [['video-status', '--job', 'z'.repeat(16)], 1, /\[INVALID_INPUT\] 没有找到这个任务/],
    [['video-cancel'], 2, /--job is required/],
    // Nobody has signed in: that is known without a browser.
    [[...picture, '--no-fallback'], 1, /^[\s\S]*\[AUTH_REQUIRED\][\s\S]*login -P flow/],
    [picture, 1, /\[ALL_AUTH_REQUIRED\] Flow、ChatGPT 与 Gemini 均未登录[\s\S]*login -P flow/],
    [video('--dry-run'), 1, /\[AUTH_REQUIRED\][\s\S]*login -P flow/],
  ] as [string[], number, RegExp][]).map(async ([args, code, why]) => {
    const { code: ended, out, err } = await cli(...args);
    assert.match(err, why, args.join(' '));
    assert.deepEqual([ended, out], [code, ''], args.join(' '));
  }));
  const [status, none] = await Promise.all([cli('status', '--check', '-P', 'flow', '--json'), cli('video-status')]);
  const info = JSON.parse(status.out);
  assert.deepEqual([info.login, info.flow], [{ flow: 'logged_out' }, { project: null, maxCreditsPerCall: 30, allowVideoSpend: true }], status.err);
  assert.match(info.fix, /login -P flow$/);
  assert.match(none.out, /^No video/);
  for (const name of ['profiles', 'jobs']) assert.equal(fs.existsSync(path.join(dir, '.web-image-bridge', name)), false, 'no browser was started, and no video');
});

test('CLI status, generation and price quotes share the Flow pause without opening a browser', { timeout: 60_000 }, async () => {
  const pause = new FlowPause(path.join(dir, '.web-image-bridge', 'flow-pause.json'));
  await pause.pause();
  const [status, picture, quote, bad] = await Promise.all([
    cli('status', '--json'), cli('gen', '-P', 'flow', '-p', 'x'), cli(...video('--dry-run')), cli('flow-resume', '--oops'),
  ]);
  const { flow } = JSON.parse(status.out);
  assert.deepEqual([flow.pausedAt, flow.resumesAt], [pause.pausedAt, pause.resumesAt]);
  assert.match(status.err + status.out, /自动恢复/);
  assert.equal(bad.code, 2);
  for (const result of [picture, quote]) {
    assert.equal(result.code, 1);
    assert.match(result.err, /\[FLOW_PAUSED\].*未提交生成请求[\s\S]*积分：没有扣除/);
    assert.doesNotMatch(result.err, /AUTH_REQUIRED|切换到/);
  }
  assert.equal(fs.existsSync(path.join(dir, '.web-image-bridge', 'profiles')), false);
  assert.match((await cli('flow-resume')).out, /旧任务不会重发/);
  assert.equal(pause.pausedAt, undefined);
  assert.match((await cli('flow-resume')).out, /没有暂停/);
});

test('what the command line says about a video that was sent before', { timeout: 60_000 }, async () => {
  const store = new JobStore(path.join(dir, '.web-image-bridge', 'jobs'));
  const [at, projectUrl] = [new Date().toISOString(), 'https://flow.google.com/project/a-1'];
  const add = (letter: string, about: Partial<VideoJob>): string => {
    const jobId = letter.repeat(16);
    store.save({
      jobId, kind: 'video', provider: 'flow', status: 'running', fingerprint: letter, prompt: `纸船 ${letter}`, options: { outputDir: dir }, createdAt: at, updatedAt: at,
      charged: 'yes', estimatedCredits: 4, projectUrl, savedFiles: [], ...about,
    });
    return jobId;
  };
  const file = path.join(dir, 'boat.mp4');
  fs.writeFileSync(file, 'x');
  const running = add('a', {});
  const done = add('b', { status: 'done', savedFiles: [file], finishedAt: at });
  const lost = add('c', { status: 'failed', charged: 'maybe', errorCode: 'TIMEOUT', errorMessage: 'flow: no video 900 s after it was sent' });
  const [now, json, ready, late, list] = await Promise.all([
    cli('video-status', '--job', running, '--no-wait'), cli('video-status', '--job', running, '--no-wait', '--json'), cli('video-status', '--job', done), cli('video-status', '--job', lost, '--no-wait'), cli('video-status'),
  ]);
  assert.match(now.out, new RegExp(`^running: job ${running}, 4 credits \\(charged: yes\\)\\n  fetch it with: node .*video-status --job ${running}\\n  project: ${projectUrl}`), now.err);
  assert.deepEqual(JSON.parse(json.out), { status: 'running', jobId: running, charged: 'yes', estimatedCredits: 4, projectUrl });
  assert.match(ready.out, /^✔ flow: 1 video\(s\) in 0\.0s, 4 credits\n.*boat\.mp4\n  project: /, ready.err);
  assert.match(late.err, new RegExp(`\\[TIMEOUT\\][\\s\\S]*积分：可能已经扣除，不要重新提交[\\s\\S]*video-status --job ${lost}`));
  assert.deepEqual([now, json, ready, late, list].map((r) => r.code), [0, 0, 0, 1, 0]);
  assert.deepEqual(list.out.trim().split('\n').map((line) => /^(\w+) .*charged: (\w+) +纸船/.exec(line)?.slice(1).join(' ')).sort(), [`${running} yes`, `${done} yes`, `${lost} maybe`]);

  const [canceled, over] = await Promise.all([cli('video-cancel', '--job', running), cli('video-cancel', '--job', done)]);
  assert.match(canceled.out, /is canceled\.\n它已经提交，Flow 会继续生成，用掉的积分不会因为取消而退回.*project\/a-1/, canceled.err);
  assert.match(over.out, /has ended before: done/);
  assert.deepEqual([store.read(running)?.status, store.read(running)?.charged], ['canceled', 'yes']);
});
