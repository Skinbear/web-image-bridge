/** How the adapter of Google Flow reads its page, without a browser. The whole way through a page: flow-*-smoke.mjs. */
import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { selectorsFor } from '../src/providers/config.js';
import { codeOf, matches, numberIn, readPicture, squash, type Label } from '../src/providers/flow-page.js';
import { bestFreeSize, cardsOf, costOf, exactSize, mediaKey, mentions, sizesOf, type Card, type Wish } from '../src/providers/flow-results.js';
import { FlowMemory } from '../src/providers/flow-state.js';
import { FlowPause } from '../src/providers/flow-pause.js';
import { ProviderError } from '../src/providers/types.js';
import { InvalidInputError } from '../src/utils/input.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-flow-page-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const cfg = selectorsFor('flow');
const flow = cfg.flow!;

test('Flow pauses across clients, preserves the rejection and only permits fresh requests after an early recovery by hand', async () => {
  const file = path.join(dir, 'pause', 'flow-pause.json');
  const first = new FlowPause(file);
  const other = new FlowPause(file);
  const queued = Date.now() - 100;
  assert.equal(await first.resume(), false);
  assert.equal(fs.existsSync(file), false);
  const ordinary = new ProviderError('QUOTA_EXCEEDED', 'flow: too many');
  await assert.rejects(first.guard(queued, async () => { throw ordinary; }), (e) => e === ordinary);
  assert.equal(other.pausedAt, undefined);
  const rejected = Object.assign(new ProviderError('RECAPTCHA_UNUSUAL_ACTIVITY', 'flow: unusual activity'), { charged: 'maybe' });
  await assert.rejects(first.guard(queued, async () => { throw rejected; }), (e) => e === rejected && e.charged === 'maybe');
  const when = other.pausedAt!;
  assert.ok(Number.isFinite(Date.parse(when)));
  const stopped = { code: 'FLOW_PAUSED', charged: 'no' };
  await assert.rejects(other.guard(Date.now(), async () => assert.fail('must not prepare the page')), stopped);
  await assert.rejects(other.resume(new Date(0).toISOString()), InvalidInputError);
  assert.equal(first.pausedAt, when, 'a stale confirmation is ignored');
  assert.equal(await other.resume(when), true);
  assert.equal(first.pausedAt, undefined);
  assert.throws(() => first.check(queued), stopped, 'old queued requests do not start on resume');
  assert.equal(await first.guard(Date.now(), async () => 'new'), 'new');
  for (const broken of ['{', '{"pausedAt":"2025-01-01"}', '{"pausedAt":null,"resumedAt":0}']) {
    fs.writeFileSync(file, broken, 'utf-8');
    assert.throws(() => other.check(Date.now()), stopped, 'corruption does not silently restore submissions');
    assert.deepEqual([other.pausedAt, other.resumesAt], ['unknown', undefined]);
    assert.equal(await other.resume('unknown'), true);
  }
});

/** A pause with a clock of its own. */
function clocked(name: string) {
  const file = path.join(dir, name, 'flow-pause.json');
  const time = { now: Date.parse('2026-12-29T08:13:20.500Z') };
  return { file, time, pause: new FlowPause(file, () => time.now), other: new FlowPause(file, () => time.now) };
}
const stopped = { code: 'FLOW_PAUSED', charged: 'no' };

test('a pause of Flow ends by itself after a minute, for new requests only', async () => {
  const { file, time, pause, other } = clocked('ends');
  await pause.pause();
  assert.equal(other.resumesAt, '2026-12-29T08:14:20.500Z');
  const saved = fs.readFileSync(file, 'utf-8');
  time.now += 59_999;
  assert.throws(() => other.check(time.now), stopped);
  const early = time.now;
  time.now += 1;
  assert.deepEqual([other.pausedAt, other.resumesAt], [undefined, undefined]);
  assert.throws(() => other.check(early), stopped, 'what was asked for before the end is not sent');
  assert.equal(await other.guard(time.now, async () => 'new'), 'new');
  assert.equal(await other.resume(), false, 'there is nothing left to lift');
  assert.equal(fs.readFileSync(file, 'utf-8'), saved);
});

test('each warning of Flow stops it for a minute from then on', async () => {
  const { time, pause, other } = clocked('again');
  for (const wait of [0, 30_000, 60_000, 3600_000]) {
    time.now += wait;
    await pause.pause();
    assert.equal(Date.parse(other.resumesAt!) - time.now, 60_000, String(wait));
  }
});

test('a clock that is set back does not make a pause of Flow longer', async () => {
  const { time, pause } = clocked('clock');
  await pause.pause();
  time.now -= 3600_000;
  assert.equal(pause.pausedAt, undefined);
  pause.check(time.now);
  await pause.pause();
  assert.equal(await pause.resume(), true);
  time.now -= 3600_000;
  pause.check(time.now);
});

test('a pause that cannot be saved stops this process for the same time', async () => {
  const { file, time, pause } = clocked('disk');
  // A file in the place of the folder.
  fs.writeFileSync(path.dirname(file), '', 'utf-8');
  await pause.pause();
  assert.throws(() => pause.check(time.now), stopped);
  time.now += 60_000;
  assert.equal(pause.pausedAt, undefined);
  pause.check(time.now);
});

test('a price is one number, or none', () => {
  for (const [text, number] of [
    ['0 个点数', 0], ['1,050 个 Google Flow 点数', 1050], ['1,234,567 credits', 1234567], ['This takes 24 credits.', 24], ['x4', 4],
    // An old and a new price, a fraction, or a comma where none belongs: better no price than a wrong one.
    ['24 12 credits', undefined], ['1.5 credits', undefined], ['1,05', undefined], ['10,000.50', undefined], ['free', undefined], ['', undefined],
  ] as const) assert.equal(numberIn(text), number, text);
});

test('what the site says, in both languages and in the names of its errors', () => {
  for (const [text, code] of [
    ['PUBLIC_ERROR_UNUSUAL_ACTIVITY', 'RECAPTCHA_UNUSUAL_ACTIVITY'], ['We noticed some unusual activity.', 'RECAPTCHA_UNUSUAL_ACTIVITY'], ['我们检测到一些异常活动', 'RECAPTCHA_UNUSUAL_ACTIVITY'],
    ['点数不足', 'INSUFFICIENT_CREDITS'], ["You don't have enough credits for this", 'INSUFFICIENT_CREDITS'], ['Insufficient Google AI credits', 'INSUFFICIENT_CREDITS'],
    ['目前是高峰时段', 'PEAK_HOURS_RESTRICTED'], ['Not available during peak hours', 'PEAK_HOURS_RESTRICTED'],
    ['PUBLIC_ERROR_USER_QUOTA_REACHED', 'QUOTA_EXCEEDED'], ['REQUESTS_THROTTLED (HTTP 429)', 'QUOTA_EXCEEDED'], ['您已达到用量限额', 'QUOTA_EXCEEDED'], ['You reached your usage limit', 'QUOTA_EXCEEDED'],
    ['This is not available in your country yet', 'REGION_UNSUPPORTED'], ['PUBLIC_ERROR_MODEL_ACCESS_DENIED', 'FEATURE_UNAVAILABLE'],
    ['PUBLIC_ERROR_HIGH_TRAFFIC', 'SUBMIT_FAILED'], ['此提示可能违反了我们的政策', 'REFUSED'], ['This prompt might violate our policies', 'REFUSED'],
    ['出了点问题，请稍后重试', undefined], ['HTTP 500', undefined], ['', undefined],
  ] as const) assert.equal(codeOf(text, flow), code, text);
  for (const [text, free] of [['本次生成不计费', true], ["You won't be charged for this", true], ['You were not charged', true], ['我们将退还本次生成的费用', false], ['You were charged 10 credits', false]] as const) {
    assert.equal(matches(flow.notCharged, text), free, text);
  }
  assert.deepEqual(['https://flow.google.com/asb/abc=s512', 'https://flow-content.google/image/abc?x=1'].map((url) => matches(cfg.imageSrcExclude, url)), [true, false], 'a small copy is never saved');
});

test('only pictures that the site takes are handed over', async () => {
  const file = (name: string, bytes: Buffer) => {
    fs.writeFileSync(path.join(dir, name), bytes);
    return path.join(dir, name);
  };
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
  const { ext, mimeType, buffer } = await readPicture(file('a.png', jpeg));
  assert.deepEqual([ext, mimeType, buffer.length], ['jpg', 'image/jpeg', 104], 'by its content, not by its name');
  await assert.rejects(readPicture(file('b.png', Buffer.concat([Buffer.from('BM'), Buffer.alloc(100)]))), InvalidInputError);
  await assert.rejects(readPicture(file('c.jpg', Buffer.concat([jpeg, Buffer.alloc(20 * 1024 * 1024)]))), /20 MB/);
});

const id = (n: number) => `0a1b2c3d-0000-4000-8000-00000000000${n}`;

test('a file keeps its name when its address is signed anew', () => {
  const signed = (host: string, n: number, time: number) => `https://${host}/video/${id(n)}?Expires=${time}&Signature=${time}x`;
  assert.equal(mediaKey(signed('flow-content.google', 1, 100)), id(1));
  assert.equal(mediaKey(signed('flow-content.google', 1, 700)), mediaKey(signed('other.example', 1, 100)));
  assert.equal(mediaKey(id(1).toUpperCase()), id(1), 'the page also gives the id alone');
  assert.equal(mediaKey('https://a.example/pictures/xyz=s512-c'), mediaKey('https://a.example/pictures/xyz=s0'));
  assert.notEqual(mediaKey('https://a.example/pictures/xyz'), mediaKey('https://a.example/pictures/xya'));
  assert.deepEqual(['', 'blob:https://flow.google.com/' + id(1), 'data:image/png;base64,AAAA'].map(mediaKey), [undefined, undefined, undefined], 'these mean nothing in another page');
});

test('which cards are the results of a request', () => {
  const card = (n: number, label = '', about: Partial<Card> = {}): Card => ({ kind: 'image', keys: [id(n)], label, state: 'ready', error: '', ...about });
  const pending = (label = '') => card(0, label, { state: 'pending', keys: [] });
  const failed = (n: number, label: string) => card(n, label, { state: 'failed', keys: [`failed-x-${n}`], error: 'No.' });
  const wish: Wish = { kind: 'image', prompt: 'A red boat, at sea', count: 1, before: [id(1), 'failed-x-1'], ids: [] };
  const seen = (cards: Card[], about: Partial<Wish> = {}, prompts: Record<string, string> = {}) => {
    const { ready, pending, failed, unknown } = cardsOf(cards, { ...wish, ...about }, ({ keys }) => prompts[keys[0]]);
    const names = (list: Card[]) => list.map(({ keys }) => keys[0].slice(-1)).join('');
    return `${names(ready)}${pending ? ' pending' : ''}${failed.length ? ` failed ${names(failed)}` : ''}${unknown.length ? ` unknown ${names(unknown)}` : ''}`;
  };
  const prompt = wish.prompt;
  assert.equal(seen([card(1, prompt), failed(1, prompt)]), '', 'whatever was there before, also with the same prompt');
  assert.equal(seen([card(3, prompt), card(2, 'something else')], { ids: [id(2)] }), '2', 'the id decides, when the site has told it');
  assert.equal(seen([pending(prompt), card(2, 'x')], { ids: [id(2), id(3)], count: 2 }), '2 pending');
  assert.equal(seen([card(2, 'a red  boat at sea'), card(3, 'A blue boat')]), ' unknown 23', 'the case makes a difference');
  assert.equal(seen([card(2, 'A red boat at\n sea'), card(3, 'A blue boat')]), '2 unknown 3', 'breaks and commas do not');
  assert.equal(seen([pending(prompt), card(2, prompt)]), ' pending', 'the finished one may be from somebody else');
  assert.equal(seen([pending()]), ' pending');
  assert.equal(seen([pending('A blue boat'), card(2, prompt)]), '2', 'the user works in the same project');
  assert.equal(seen([failed(2, prompt), failed(3, 'A blue boat')]), ' failed 2');
  assert.equal(seen([card(2, 'wib-0123456789.png'), card(3, prompt)]), '3', 'our own references');
  assert.equal(seen([card(2, prompt, { kind: 'video' }), card(3, prompt, { kind: undefined })]), '3');
  assert.equal(seen([card(2, prompt, { kind: 'video' }), card(3, prompt)], { kind: 'video' }), '2');
  // The site has given them names of its own: the prompt has to be looked up.
  const titles = [card(4, 'Sunset'), card(3, 'Sea'), card(2, 'Boat')];
  assert.equal(seen(titles), ' unknown 432');
  assert.equal(seen(titles, {}, { [id(4)]: 'A blue boat', [id(3)]: prompt }), '3 unknown 2');
  assert.equal(seen(titles, {}, { [id(4)]: '', [id(3)]: 'x', [id(2)]: 'y' }), ' unknown 4', 'this one shows no prompt');
  assert.equal(squash('纸船，在海上！'), '纸船在海上');
});

test('the request with our prompt in it, however it is packed', () => {
  const prompt = 'Ein "roter" Boot,\nzweite Zeile\t& 100% \\ 纸船 🚤 + C:\\new';
  const packed = (text: string) => {
    const inner = JSON.stringify([null, [text, 1], 'x']);
    const outer = JSON.stringify([[['name', inner, null, 'generic']]]);
    const ascii = (json: string) => json.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return [
      JSON.stringify({ prompt: text }), JSON.stringify({ prompt: text }, null, 2), ascii(JSON.stringify({ prompt: text })), inner, outer,
      `f.req=${encodeURIComponent(outer)}&at=token`, new URLSearchParams({ 'f.req': ascii(outer), at: 'token' }).toString(),
    ];
  };
  for (const body of packed(prompt)) assert.equal(mentions(body, prompt), true, body);
  // A suggestion while one types, a longer one, and what else a page sends.
  for (const other of [prompt.slice(0, -4), `${prompt} at night`, `Please: ${prompt}`, 'x', '']) for (const body of packed(other)) assert.equal(mentions(body, prompt), false, body);
  assert.equal(mentions('', 'x'), false);
});

test('what a larger file costs, and which one is taken', () => {
  const models = Object.values(flow.models).flat();
  for (const [caption, cost] of [
    ['', 0], ['原始尺寸', 0], ['Original size (720p)', 0], ['Veo 3.1 - Lite', 0], ['已高清重塑', 0], ['Upscaled · 50 credits', 50], ['50 个点数', 50], ['Omni 1.2 Flash · 1 credit', 1],
    ['100 50 credits', undefined], ['1.5 credits', undefined],
  ] as const) assert.equal(costOf(caption, models), cost, caption);

  const label = (text: string, caption = '', off = false): Label => ({ icons: [], text, caption, on: false, off });
  const clip = sizesOf([label('270p', '动画 GIF'), label('720p', '原始尺寸'), label('1080p', '已升频'), label('4K', '50 个点数')], models);
  const at = (size: { at: number }) => size.at;
  assert.deepEqual(clip.map(at), [1, 2, 3], 'the animated picture is never a choice, and the others keep their places');
  assert.deepEqual(sizesOf([label('Animated GIF', '270p'), label('270p'), label('1080p', '', true)], models), []);
  const spent: number[] = [];
  const spend = (credits: number) => void spent.push(credits);
  assert.deepEqual([at(exactSize(clip, '720p')), at(exactSize(clip, '1080p', spend)), spent], [1, 2, []]);
  assert.throws(() => exactSize(clip, '4k'), /4k is not to be had for free here, only 720p, 1080p, 4K \(50 credits\)/);
  assert.deepEqual([at(exactSize(clip, '4k', spend)), spent], [3, [50]]);
  assert.throws(() => exactSize(clip, '4k', () => { throw new Error('too much'); }), /too much/);
  assert.throws(() => exactSize(clip, '360p', spend), /360p is not/);
  const unclear = sizesOf([label('720p'), label('4K', '100 50 credits')], models);
  assert.throws(() => exactSize(unclear, '4k', spend), /4K \(\? credits\)/, 'a price that cannot be read is not paid');
  assert.deepEqual(spent, [50]);
  assert.deepEqual(['4k', '1080p', '720p', '360p'].map((wanted) => at(bestFreeSize(clip, wanted))), [2, 2, 1, 1]);
  const picture = sizesOf([label('1K', '原始尺寸'), label('2K', '已高清重塑'), label('4K', '25 credits')], models);
  assert.deepEqual(['1k', '2k', '8k'].map((wanted) => at(bestFreeSize(picture, wanted))), [0, 1, 1]);
  assert.equal(at(bestFreeSize(sizesOf([label('Original')], models), '1k')), 0, 'the only one, whatever it is called');
  assert.throws(() => bestFreeSize(sizesOf([label('4K', '50 credits')], models), '4k'), /nothing is to be had for free/);
});

test('what is remembered: each entry for itself, and a damaged file is no reason to stop', async () => {
  const file = path.join(dir, 'state', 'flow-state.json');
  const memory = new FlowMemory(file);
  assert.deepEqual(memory.read(), {});
  const [projectUrl, at] = ['https://flow.google.com/project/a-1', new Date().toISOString()];
  await Promise.all([memory.save({ projectUrl }), new FlowMemory(file).save({ credits: { amount: 1050, plan: 'PRO', at } })]);
  assert.deepEqual(memory.read(), { projectUrl, credits: { amount: 1050, plan: 'PRO', at } });
  await memory.save({ credits: undefined });
  assert.deepEqual(memory.read(), { projectUrl });
  for (const content of ['{"projectUrl": "htt', '{"projectUrl": 7, "credits": {"amount": "many", "at": "x"}}', '{"credits": {"amount": 5, "at": "soon"}}', '[]', 'null']) {
    fs.writeFileSync(file, content, 'utf-8');
    assert.deepEqual(memory.read(), {}, content);
  }
  await memory.save({ projectUrl });
  assert.deepEqual(memory.read(), { projectUrl });
});
