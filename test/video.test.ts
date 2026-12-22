import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { describeError } from '../src/errors.js';
import { ProviderError } from '../src/providers/types.js';
import { normalizeOptions } from '../src/runner.js';
import { ImageSaver, videoMarkdown } from '../src/utils/image.js';
import { InvalidInputError } from '../src/utils/input.js';
import { LongCalls } from '../src/utils/long-calls.js';
import { promptRule } from '../src/utils/settings.js';
import { detectVideoExt, validateVideo, videoInfo, VideoSaver } from '../src/utils/video.js';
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
    { kind: 'video', durationSec: 3 }, { kind: 'video', durationSec: 31 }, { kind: 'video', durationSec: 4.5 }, { kind: 'video', durationSec: NaN },
    { durationSec: 5 }, { kind: 'image', durationSec: 5 },
    { referenceImages: [clip] }, { kind: 'video', referenceImages: [path.join(dir, 'missing.mp4')] },
  ] as const) {
    assert.throws(() => normalizeOptions({ ...base, ...invalid }), InvalidInputError, JSON.stringify(invalid));
  }
});

test('a failed video is explained as a video, with what Muse said', () => {
  const failure = (code: ConstructorParameters<typeof ProviderError>[0], reply?: string) => {
    const e = new ProviderError(code, `muse: ${code}`);
    e.kind = 'video';
    e.reply = reply;
    const { reason, recovery } = describeError(e);
    return [reason, ...recovery].join('\n');
  };
  assert.match(failure('AUTH_REQUIRED'), /视频只能由 Muse 生成[\s\S]*login -P muse/);
  assert.match(failure('QUOTA_EXCEEDED'), /没有可以切换的平台/);
  assert.match(failure('NO_IMAGES', '想要什么风格？'), /没有找到视频。它的回复：「想要什么风格？」/);
  assert.match(failure('REFUSED', '我不能做这个。'), /没有按这条提示词生成视频。它的回复：「我不能做这个。」/);
  assert.match(failure('TIMEOUT'), /生成视频超时[\s\S]*900000/);
  for (const code of ['UPLOAD_FAILED', 'PROMPT_NOT_FOUND', 'DOWNLOAD_FAILED', 'SUBMIT_FAILED'] as const) {
    assert.doesNotMatch(failure(code), /图片|参考图| gen -P/, code);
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

test('the rule for prompts says what a video needs, and nothing more when polishing is off', () => {
  assert.match(promptRule(true, 'video'), /已开启.*动作怎样发展、镜头怎样移动、有什么声音/);
  assert.doesNotMatch(promptRule(true), /镜头怎样移动/);
  assert.equal(promptRule(false, 'video'), promptRule(false));
});
