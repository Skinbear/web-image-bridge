import './setup.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { describeError } from '../src/errors.js';
import { MAKES } from '../src/providers/router.js';
import { ProviderError, PROVIDERS, VIDEO_LIMITS } from '../src/providers/types.js';
import { checkVideo, normalizeOptions } from '../src/runner.js';
import { ImageSaver, videoMarkdown } from '../src/utils/image.js';
import { InvalidInputError } from '../src/utils/input.js';
import { CancelledError } from '../src/utils/cancel.js';
import { LongCalls, type LongResult, type Task } from '../src/utils/long-calls.js';
import { promptRule } from '../src/utils/settings.js';
import { detectVideoExt, Mp4Saver, mp4Problem, pieceProblem, probeVideo, validateVideo, videoInfo, VideoSaver } from '../src/utils/video.js';
import { mp4 } from './media.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-video-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('size and length of a clip are read from its header, wherever that is', () => {
  assert.deepEqual(videoInfo(mp4()), { width: 1280, height: 720, durationSec: 4 });
  assert.deepEqual(videoInfo(mp4({ headerLast: true, seconds: 12.5 })), { width: 1280, height: 720, durationSec: 12.5 });
  assert.deepEqual(videoInfo(mp4({ turned: true })), { width: 720, height: 1280, durationSec: 4 });
  const file = path.join(dir, 'clip.mov');
  fs.writeFileSync(file, mp4({ brand: 'qt  ', headerLast: true }));
  assert.deepEqual(videoInfo(file), { width: 1280, height: 720, durationSec: 4 });
  // Cut off in the middle, or not a video at all: unknown, never an error.
  for (const bytes of [mp4({ headerLast: true }).subarray(0, 12_000), Buffer.alloc(0), Buffer.from('text')]) {
    assert.deepEqual(videoInfo(bytes), { width: null, height: null, durationSec: null });
  }
});

test('videos are told from pictures that use the same container', () => {
  assert.equal(detectVideoExt(mp4()), 'mp4');
  assert.equal(detectVideoExt(mp4({ brand: 'qt  ' })), 'mov');
  assert.equal(detectVideoExt(Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('....webm....')])), 'webm');
  for (const text of ['0000ftypavif', '0000ftypheic', 'GIF89a......', '<html></html>']) assert.equal(detectVideoExt(Buffer.from(text)), null, text);
  assert.equal(validateVideo(mp4().subarray(0, 500)).ok, false, 'too small to be a clip');
  assert.equal(validateVideo(Buffer.alloc(50_000)).ok, false);
});

test('saving a video: its own name, never over another file, its facts, a link for the chat', () => {
  const saver = new VideoSaver(dir, 'muse', '红色纸船', 'boat.mp4');
  const file = saver.save(mp4())!;
  assert.equal(file, path.join(dir, 'boat.mp4'));
  assert.deepEqual(saver.saved, [{ path: file, width: 1280, height: 720, durationSec: 4, bytes: mp4().length }]);
  assert.equal(new VideoSaver(dir, 'muse', '', 'boat').save(mp4({ fill: 1 })), path.join(dir, 'boat-1.mp4'));
  assert.throws(() => saver.save(Buffer.from('<html>'.repeat(5000))), /Invalid video/);
  assert.match(path.basename(new VideoSaver(dir, 'muse', 'a red boat').save(mp4({ fill: 2 }))!), /^muse-\d{8}-\d{6}-a_red_boat\.mp4$/);
  assert.throws(() => new ImageSaver(dir, 'muse', '').save(mp4()), /Invalid image/, 'a clip is not a picture');
  assert.match(videoMarkdown(file, '红色\n纸船'), /^\[[^\]]*红色 纸船[^\]]*\]\(<[^<>]+boat\.mp4>\)$/, 'a link: chats show no player');
});

const KB = 1024;

test('a clip that has cost credits is saved only when it is whole, byte for byte', () => {
  const whole = mp4({ bytes: 60 * KB });
  for (const clip of [whole, mp4({ bytes: 60 * KB, headerLast: true }), mp4({ bytes: 60 * KB, brand: 'qt  ' })]) assert.equal(mp4Problem(clip), undefined);
  // What a player has loaded begins like the whole file.
  for (const clip of [whole.subarray(0, -1), whole.subarray(0, 55 * KB), mp4({ bytes: 60 * KB, headerLast: true }).subarray(0, 60 * KB)]) assert.match(mp4Problem(clip) ?? '', /cut off after \d+ bytes/);
  assert.match(mp4Problem(whole.subarray(-55 * KB)) ?? '', /not an MP4/, 'a piece from the middle');
  assert.match(mp4Problem(mp4({ bytes: 49 * KB })) ?? '', /too small/);
  assert.match(mp4Problem(Buffer.from('<html>'.repeat(20 * KB))) ?? '', /not an MP4/);
  assert.match(mp4Problem(Buffer.concat([whole.subarray(0, 24), Buffer.alloc(60 * KB)])) ?? '', /cut off/, 'nothing but zeros after its first box');

  const saver = new Mp4Saver(path.join(dir, 'paid'), 'flow', 'a boat', 'boat');
  assert.throws(() => saver.save(whole.subarray(0, 55 * KB)), /Invalid video data: cut off/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'paid')), []);
  assert.deepEqual(fs.readFileSync(saver.save(whole)!), whole);
});

test('the answer of a server is the whole file, or an error', () => {
  assert.equal(pieceProblem(200, { 'content-length': '100' }, 100), undefined);
  assert.equal(pieceProblem(200, {}, 100), undefined, 'not every server says how long it is');
  assert.equal(pieceProblem(200, { 'content-length': '60', 'content-encoding': 'gzip' }, 100), undefined, 'the length of what was sent, not of the file');
  assert.match(pieceProblem(206, { 'content-range': 'bytes 0-99/5000', 'content-length': '100' }, 100)!, /206.*bytes 0-99\/5000/);
  assert.match(pieceProblem(200, { 'content-range': 'bytes 0-99/5000' }, 100)!, /0-99/);
  assert.match(pieceProblem(200, { 'content-length': '100' }, 60)!, /60 of 100/);
  for (const status of [204, 302, 403, 404, 500]) assert.match(pieceProblem(status, {}, 100)!, new RegExp(String(status)));
});

test('facts about a clip come from ffprobe where it is installed, else from the header', async (t) => {
  const file = path.join(dir, 'facts.mp4');
  fs.writeFileSync(file, mp4({ bytes: 60 * KB, seconds: 8 }));
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; });
  const header = { bytes: fs.statSync(file).size, width: 1280, height: 720, durationSec: 8 };
  process.env.PATH = '';
  assert.deepEqual(await probeVideo(file), header);
  // One that does not work, and one that lies in the folder of whoever has started the program.
  const broken = path.join(dir, 'bin');
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'), 'not a program', 'utf-8');
  for (const found of [broken, '.', path.relative(process.cwd(), broken)]) {
    process.env.PATH = found;
    assert.deepEqual(await probeVideo(file), header, found);
  }
  process.env.PATH = PATH;
  const real = path.join(dir, 'real.mp4');
  const make = (...args: string[]) => spawnSync('ffmpeg', [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', ...args, real,
  ], { windowsHide: true, encoding: 'utf-8' });
  if (make().status !== 0 || spawnSync('ffprobe', ['-version'], { windowsHide: true }).status !== 0) return t.diagnostic('no ffmpeg here: its part is not tested');
  assert.deepEqual(await probeVideo(real), { bytes: fs.statSync(real).size, width: 640, height: 360, durationSec: 4, fps: 24, hasAudio: true });
  // In one piece, for a player on the web, and in many pieces.
  for (const flags of [[], ['-movflags', '+faststart'], ['-movflags', 'frag_keyframe+empty_moov']]) {
    assert.equal(make(...flags).status, 0);
    const bytes = fs.readFileSync(real);
    assert.equal(mp4Problem(bytes), undefined, flags.join(' '));
    assert.match(mp4Problem(bytes.subarray(0, bytes.length - 100)) ?? '', /cut off/, flags.join(' '));
  }
});

test('input of a video: length, clips as references, and a waiting time of its own', () => {
  const clip = path.join(dir, 'reference.mp4');
  fs.writeFileSync(clip, mp4({ fill: 3 }));
  const base = { prompt: ' a boat ', outputDir: dir };
  const video = normalizeOptions({ ...base, kind: 'video', durationSec: 4, aspectRatio: '9:16', referenceImages: [clip] }, { timeoutMs: 60_000 });
  assert.deepEqual([video.kind, video.durationSec, video.prompt, video.referenceImages], ['video', 4, 'a boat', [clip]]);
  assert.equal(video.timeoutMs, undefined, 'the saved waiting time is meant for pictures');
  assert.equal(normalizeOptions({ ...base, kind: 'video', timeoutMs: 1000 }).timeoutMs, 1000);
  assert.equal(normalizeOptions({ ...base }, { timeoutMs: 60_000 }).timeoutMs, 60_000);
  assert.equal('durationSec' in normalizeOptions({ ...base, kind: 'image' }), false);
  for (const invalid of [
    { kind: 'video', durationSec: 2 }, { kind: 'video', durationSec: 31 }, { kind: 'video', durationSec: 4.5 }, { kind: 'video', durationSec: NaN },
    { durationSec: 5 }, { kind: 'image', durationSec: 5 },
    { referenceImages: [clip] }, { kind: 'video', referenceImages: [path.join(dir, 'missing.mp4')] },
  ] as const) {
    assert.throws(() => normalizeOptions({ ...base, ...invalid }), InvalidInputError, JSON.stringify(invalid));
  }
});

test('what a channel cannot make is said at once, with the one that can', () => {
  for (const p of PROVIDERS) assert.equal(p in VIDEO_LIMITS, MAKES[p].includes('video'), `the limits of ${p}`);
  const refused = (what: Partial<Parameters<typeof checkVideo>[1]>, provider: Parameters<typeof checkVideo>[0] = 'gemini') => {
    try {
      checkVideo(provider, { pictures: 0, clips: 0, ...what });
    } catch (e) {
      assert.ok(e instanceof InvalidInputError);
      const { reason, recovery } = describeError(e);
      return [reason, ...recovery].join('\n');
    }
  };
  for (const fine of [{}, { aspectRatio: '16:9' }, { aspectRatio: '9:16', pictures: 5, clips: 1 }]) assert.equal(refused(fine), undefined);
  assert.match(refused({ aspectRatio: '1:1' })!, /^Gemini 只能生成 16:9 或 9:16 的视频[\s\S]*改用 Muse/);
  assert.equal(refused({ aspectRatio: '1:1', clips: 1 }), undefined, 'the clip decides, whatever is asked for');
  for (const many of [{ pictures: 6 }, { clips: 2 }]) assert.match(refused(many)!, /^Gemini 生成视频时，最多用 5 张参考图和 1 段参考视频[\s\S]*改用 Muse/);
  assert.equal(refused({ aspectRatio: '3:2', pictures: 8, clips: 2 }, 'muse'), undefined, 'Muse is asked in words');
  // Nobody is sent to a channel that takes credits, or to one that cannot make it, either.
  assert.match(refused({ clips: 1 }, 'flow')!, /^Flow 生成视频时只能用图片当参考[\s\S]*改用 Muse 或 Gemini 生成/);
  assert.match(refused({ clips: 1, aspectRatio: '1:1', pictures: 6 }, 'flow')!, /^Flow 只能生成 16:9 或 9:16[\s\S]*改用 Muse 生成/);
  assert.match(refused({ durationSec: 20 }, 'flow')!, /^Flow 的视频时长应为 3 到 15 秒[\s\S]*改用 Muse 生成/);
  const short = refused({ durationSec: 3 }, 'muse')!;
  assert.match(short, /^Muse 的视频时长应为 4 到 30 秒/);
  assert.doesNotMatch(short, /改用 (Gemini|Flow)/);
  assert.equal(refused({ durationSec: 20 }), undefined, 'Gemini decides by itself, and says so in the result');
});

test('a failed video is explained as a video, with what the channel said', () => {
  const failure = (code: ConstructorParameters<typeof ProviderError>[0], reply?: string, provider = 'muse') => {
    const e = new ProviderError(code, `${provider}: ${code}`);
    e.kind = 'video';
    e.reply = reply;
    const { reason, recovery } = describeError(e);
    return [reason, ...recovery].join('\n');
  };
  assert.match(failure('AUTH_REQUIRED'), /login -P muse[\s\S]*视频不会自动换渠道，也可以指定用 Gemini 生成/);
  assert.match(failure('AUTH_REQUIRED', undefined, 'gemini'), /login -P gemini[\s\S]*视频不会自动换渠道，也可以指定用 Muse 生成/);
  for (const provider of ['muse', 'gemini']) {
    assert.match(failure('QUOTA_EXCEEDED', undefined, provider), /视频不会自动换渠道/);
    assert.doesNotMatch(failure('QUOTA_EXCEEDED', undefined, provider), /allow_fallback/, 'a switch that does nothing for videos');
  }
  assert.match(failure('PAGE_NOT_READY', undefined, 'gemini'), /没有出现生成视频的功能[\s\S]*提示词还没有发送[\s\S]*Google AI 会员[\s\S]*inspect -P gemini --video/);
  assert.match(failure('REFUSED', '我是一个文本 AI，这超出了我的能力范围。', 'gemini'), /它的回复：「我是一个文本 AI[\s\S]*过一会儿再试[\s\S]*用视频当参考/);
  assert.doesNotMatch(failure('REFUSED', '我不能做这个。'), /过一会儿再试/, 'Muse means what it says');
  assert.match(failure('NO_IMAGES', '想要什么风格？'), /没有找到视频。它的回复：「想要什么风格？」/);
  assert.match(failure('REFUSED', '我不能做这个。'), /没有按这条提示词生成视频。它的回复：「我不能做这个。」/);
  assert.match(failure('TIMEOUT'), /生成视频超时[\s\S]*1800000/);
  for (const code of ['UPLOAD_FAILED', 'PROMPT_NOT_FOUND', 'PAGE_NOT_READY', 'DOWNLOAD_FAILED', 'SUBMIT_FAILED'] as const) {
    for (const provider of ['muse', 'gemini']) assert.doesNotMatch(failure(code, undefined, provider), /图片|参考图| gen -P/, code);
  }
});

test('a call that outlasts the client goes on, and the same call fetches its result: nothing is made twice', async () => {
  const quiet = () => undefined;
  let made = 0;
  let finish!: (file: string) => void;
  const work = (report: (m: string) => void) => {
    made++;
    return new Promise<string>((resolve) => (finish = (file) => (report('ready'), resolve(file))));
  };
  const calls = new LongCalls<string>(40);
  const heard: string[] = [];
  assert.equal((await calls.call('a', work, () => heard.push('first'))).done, false);
  // The client gave up: a cancelled call leaves the result to the next one.
  const cancelled = new AbortController();
  const second = calls.call('a', work, () => heard.push('second'), cancelled.signal);
  cancelled.abort();
  assert.equal((await second).done, false);
  const third = calls.call('a', work, () => heard.push('third'));
  finish('a.mp4');
  assert.deepEqual([await third, made, heard], [{ done: true, result: 'a.mp4' }, 1, ['third']]);

  // Once fetched, the same words mean another video. Other words are never mixed up with it.
  const again = calls.call('a', work, quiet);
  const other = calls.call('b', async () => 'b.mp4', quiet);
  assert.deepEqual(await other, { done: true, result: 'b.mp4' });
  finish('a2.mp4');
  assert.deepEqual([await again, made], [{ done: true, result: 'a2.mp4' }, 2]);

  // A failed or successful result belongs to the next live caller, even if a canceled call arrives first.
  await assert.rejects(calls.call('c', async () => { throw new Error('quota'); }, quiet), /quota/);
  assert.equal((await calls.call('d', work, quiet)).done, false);
  finish('d.mp4');
  await Promise.resolve();
  assert.equal((await calls.call('d', work, quiet, cancelled.signal)).done, false);
  assert.deepEqual(await calls.call('d', work, quiet), { done: true, result: 'd.mp4' });
  assert.equal(made, 3);
  await assert.rejects(calls.call('never', work, quiet, cancelled.signal), { name: 'AbortError' });
  assert.equal(made, 3, 'an already canceled request must not start a video');
});

test('a call that is over leaves an id: with it the video is waited for, fetched again, or cancelled', async () => {
  const quiet = () => undefined;
  const calls = new LongCalls<string>(20);
  let finish!: (file: string) => void;
  let task!: Task;
  const work = (_report: unknown, given: Task) => {
    task = given;
    return new Promise<string>((resolve, reject) => {
      finish = resolve;
      given.signal.addEventListener('abort', () => reject(given.signal.reason));
    });
  };
  const idOf = async (call: Promise<LongResult<string>> | undefined) => {
    const now = await call;
    assert.ok(now && !now.done);
    return now.id;
  };
  const own = await idOf(calls.call('a', work, quiet));
  assert.equal(calls.join('unknown', quiet), undefined);
  assert.equal(await idOf(calls.join(own, quiet, undefined, 1)), own);
  // The id of a job goes on being valid when this process has ended, so it is the one that is told. Both find it.
  task.alias('job');
  assert.equal(await idOf(calls.join(own, quiet)), 'job');
  task.alias();
  assert.equal(await idOf(calls.join('job', quiet)), own, 'another channel has taken over, without a job');
  const heard: string[] = [];
  const waiting = calls.join('job', (message) => heard.push(message));
  finish('a.mp4');
  assert.deepEqual(await waiting, { done: true, result: 'a.mp4' });
  for (const id of [own, 'job']) assert.deepEqual(await calls.join(id, quiet), { done: true, result: 'a.mp4' }, 'the answer can be lost on its way');
  assert.deepEqual(await calls.cancel(own), { id: own, result: 'a.mp4' }, 'too late to cancel it');

  // Cancelled: whoever waits hears it, and the same words are a new wish.
  const next = await idOf(calls.call('a', work, quiet));
  assert.notEqual(next, own);
  const interrupted = assert.rejects(calls.join(next, quiet, undefined, 60_000)!, CancelledError);
  assert.deepEqual([await calls.cancel(next), await calls.cancel(next)], [{ id: next }, undefined]);
  await interrupted;
  assert.notEqual(await idOf(calls.call('a', work, quiet)), next);

  // A failure is told once. Afterwards the job has to be asked, which may still find the video.
  await assert.rejects(calls.call('b', async (_report, { alias }) => {
    alias('lost');
    throw new Error('no video so far');
  }, quiet), /no video so far/);
  assert.equal(calls.join('lost', quiet), undefined);
});

test('one key, one video, also for a channel that knows nothing of keys', async () => {
  const quiet = () => undefined;
  let made = 0;
  const calls = new LongCalls<number>(20);
  const work = async () => ++made;
  const once = { once: 'shot-1' };
  for (let i = 0; i < 2; i++) assert.deepEqual(await calls.call('a', work, quiet, undefined, once), { done: true, result: 1 });
  await assert.rejects(calls.call('b', work, quiet, undefined, once), /已经用在另一个视频上/);
  assert.deepEqual(await calls.call('b', work, quiet), { done: true, result: 2 });
  // What has failed made nothing: the key is free for a request that has been corrected.
  await assert.rejects(calls.call('c', async () => { throw new Error('wrong length'); }, quiet, undefined, { once: 'shot-2' }), /wrong length/);
  assert.deepEqual(await calls.call('d', work, quiet, undefined, { once: 'shot-2' }), { done: true, result: 3 });
});

test('an unclaimed video remains available even after a long pause between calls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = new LongCalls<string>(210_000);
  let finish!: (file: string) => void;
  const first = calls.call('a', () => new Promise((resolve) => { finish = resolve; }), () => {});
  t.mock.timers.tick(210_000);
  assert.equal((await first).done, false);
  finish('first.mp4');
  await Promise.resolve();
  t.mock.timers.tick(60 * 60_000);
  assert.deepEqual(await calls.call('a', async () => 'duplicate.mp4', () => {}), { done: true, result: 'first.mp4' });
});

test('equal pictures at the same time are each drawn, and one that its client has given up goes to the next equal call', async () => {
  const finish: ((file: string) => void)[] = [];
  const work = () => new Promise<string>((resolve) => finish.push(resolve));
  const calls = new LongCalls<string>(60_000, undefined, 60_000);
  const draw = (signal?: AbortSignal) => calls.call('a cat', work, () => undefined, signal);
  const done = (result: string) => ({ done: true, result });

  // "Draw three of them": nobody gets the picture of somebody else.
  const clients = [new AbortController(), new AbortController()];
  const given = clients.map((client) => draw(client.signal));
  const kept = draw();
  assert.equal(finish.length, 3);

  // Two clients run out of time. The next calls may come in the same moment: each of them goes on with one of the two.
  clients.forEach((client) => client.abort());
  const again = [draw(), draw()];
  assert.equal(finish.length, 3, 'nothing is drawn twice');
  ['1.png', '2.png', '3.png'].forEach((file, i) => finish[i](file));
  assert.deepEqual(await Promise.all([...again, kept]), ['1.png', '2.png', '3.png'].map(done));
  assert.deepEqual((await Promise.all(given)).map((call) => call.done), [false, false]);

  // Somebody has each of them, so the same words now mean another picture.
  const another = draw();
  assert.equal(finish.length, 4);
  finish[3]('4.png');
  assert.deepEqual(await another, done('4.png'));
});

test('a picture that nobody has fetched is kept for a while only, and its failure is no answer to the next call', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let made = 0;
  const calls = new LongCalls<number>(60_000, undefined, 10_000);
  const soon = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** The client gives up, and only then it ends. */
  const giveUp = async (end: () => number) => {
    const client = new AbortController();
    const call = calls.call('a cat', () => soon().then(end), () => undefined, client.signal);
    client.abort();
    assert.equal((await call).done, false);
  };
  const draw = () => calls.call('a cat', async () => ++made, () => undefined);
  const signedOut = () => { throw new Error('signed out'); };

  await giveUp(() => ++made);
  await soon();
  t.mock.timers.tick(9_000);
  assert.deepEqual(await draw(), { done: true, result: 1 }, 'it is there when the user says: try again');
  await giveUp(() => ++made);
  await soon();
  t.mock.timers.tick(11_000);
  assert.deepEqual(await draw(), { done: true, result: 3 }, 'hours later the same words are a new wish');
  // The user may have signed in again in the meantime.
  await giveUp(signedOut);
  await soon();
  assert.deepEqual(await draw(), { done: true, result: 4 });
  // A call that waits for it is told, of course.
  await giveUp(signedOut);
  await assert.rejects(draw(), /signed out/);
  assert.equal(made, 4);
});

test('the rule for prompts says what a video needs, and nothing more when polishing is off', () => {
  assert.match(promptRule(true, 'video'), /已开启.*动作怎样发展、镜头怎样移动、有什么声音/);
  assert.doesNotMatch(promptRule(true), /镜头怎样移动/);
  assert.equal(promptRule(false, 'video'), promptRule(false));
});
