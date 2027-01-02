import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { browserIdFor, profileDirFor, setConnection } from '../src/browser/profiles.js';
import { resolveBrowser } from '../src/browser/session.js';
import { describeError } from '../src/errors.js';
import { selectorsFor } from '../src/providers/config.js';
import { flowPause } from '../src/providers/flow-pause.js';
import { FileQuotaStore } from '../src/providers/quota-state.js';
import type { RoutedResult, RouteRequest } from '../src/providers/router.js';
import { ProviderError, type ProviderName, type RunHooks } from '../src/providers/types.js';
import { modelForAttempt } from '../src/runner.js';
import { JobQueue, type JobDeps } from '../src/studio/jobs.js';
import { Library, recordGenerated } from '../src/studio/library.js';
import { Previews } from '../src/studio/previews.js';
import { startService } from '../src/studio/service.js';
import { sidebarCall } from '../src/studio/sidebar.js';
import { JsonStore } from '../src/studio/store.js';
import { Studio } from '../src/studio/studio.js';
import type { ImageView, Job, SavedPrompt, StudioSettings, StudioState } from '../src/studio/types.js';
import { Updates } from '../src/studio/updates.js';
import { cancellable, CancelledError, ProcessEnds } from '../src/utils/cancel.js';
import { readSettings, saveSettings } from '../src/utils/settings.js';
import { mp4 } from './media.js';

delete process.env.WIB_SERIAL;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-studio-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let folders = 0;
const newDir = () => fs.mkdirSync(path.join(dir, String(++folders)), { recursive: true })!;

function png(byte = 0) {
  const bytes = Buffer.alloc(4096, byte);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(1024, 16);
  bytes.writeUInt32BE(768, 20);
  return bytes;
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), 'the expected state was not reached');
};

test('a store shares changes between processes and never overwrites a damaged file', async () => {
  const file = path.join(newDir(), 'a.json');
  const [a, b] = [new JsonStore<number[]>(file, []), new JsonStore<number[]>(file, [])];
  assert.deepEqual(a.read(), []);
  await Promise.all([a.update((v) => v.push(1)), b.update((v) => v.push(2)), a.update((v) => v.push(3))]);
  assert.deepEqual([...a.read()].sort(), [1, 2, 3]);
  assert.deepEqual(a.read(), b.read());
  const stamp = a.stamp();
  await a.update(() => false);
  assert.equal(a.stamp(), stamp);
  fs.writeFileSync(file, '{"not": "a list"}');
  assert.throws(() => a.read(), /无法读取/);
  await assert.rejects(a.update((v) => v.push(4)), /无法读取/);
  assert.equal(fs.readFileSync(file, 'utf-8'), '{"not": "a list"}');
});

describe('library', () => {
  test('generated images keep their prompt and the references that are in the library', async () => {
    const [home, out] = [newDir(), newDir()];
    const library = new Library(home);
    const source = await library.import('原图.png', png(1), out);
    assert.equal(source.path, path.join(out, 'imported', '原图.png'));
    assert.deepEqual([source.name, source.source, source.width, source.height], ['原图', 'imported', 1024, 768]);

    const file = path.join(out, 'chatgpt-20261220-101500-a-cat.png');
    fs.writeFileSync(file, png(2));
    const result = { images: [{ path: file, width: 1024, height: 768, bytes: 4096 }], actualProvider: 'chatgpt' } as RoutedResult;
    await recordGenerated(result, { prompt: '一只猫\n在窗台上', outputDir: out, aspectRatio: '4:3', referenceImages: [source.path, path.join(out, 'elsewhere.png')] }, library);
    const [made] = library.byPath([file]);
    assert.equal(made.name, '一只猫 在窗台上');
    assert.deepEqual([made.provider, made.aspectRatio, made.references], ['chatgpt', '4:3', [source.id]]);
    await recordGenerated(result, { prompt: 'again', outputDir: out }, library);
    assert.equal(library.size, 2, 'the same file is listed once');
    if (process.platform === 'win32') assert.equal(library.byPath([file.toUpperCase()]).length, 1);
  });

  test('a new file in the place of a deleted one has nothing of the old one, a file that is recorded twice keeps all of it', async () => {
    const [library, out] = [new Library(newDir()), newDir()];
    const file = path.join(out, 'cover.png');
    const record = async (prompt: string, bytes: Buffer, width: number) => {
      fs.writeFileSync(file, bytes);
      await recordGenerated({ images: [{ path: file, width, height: 768, bytes: bytes.length }], actualProvider: 'gemini' } as RoutedResult, { prompt, outputDir: out }, library);
      return library.byPath([file])[0];
    };
    const old = await record('红色的门', png(1), 1024);
    await library.update([old.id], (item) => Object.assign(item, { favorite: true, tags: ['封面'] }));
    // A video of Flow can be fetched again and again.
    assert.deepEqual(await record('红色的门', png(1), 1024), { ...old, favorite: true, tags: ['封面'] });
    fs.unlinkSync(file);
    const next = await record('蓝色的门', Buffer.concat([png(2), png(3)]), 2048);
    assert.deepEqual([next.prompt, next.width, next.bytes, next.favorite, next.tags], ['蓝色的门', 2048, 8192, undefined, undefined]);
    assert.notEqual(next.id, old.id, 'the thumbnails belong to the id');
    assert.deepEqual([library.size, library.get([old.id])], [1, []]);
  });

  test('imports: identical bytes once, no foreign formats, no overwriting', async () => {
    const library = new Library(newDir());
    const out = newDir();
    const a = await library.import('x.png', png(1), out);
    assert.equal((await library.import('y.png', png(1), out)).id, a.id);
    const b = await library.import('x.png', png(2), out);
    assert.notEqual(b.path, a.path);
    assert.deepEqual(fs.readFileSync(a.path), png(1));
    await assert.rejects(library.import('x.svg', Buffer.from('<svg xmlns="x"/>'), out), /不是可用的图片/);
    await assert.rejects(library.import('x.heic', Buffer.from('0000ftypheic'), out), /不是可用的图片/);
  });

  test('concurrent imports share one file and never point an old reference at new content', async () => {
    const [home, out] = [newDir(), newDir()];
    const a = new Library(home);
    const b = new Library(home);
    const [first, second] = await Promise.all([a.import('a.png', png(1), out), b.import('b.png', png(1), out)]);
    assert.equal(first.id, second.id);
    assert.equal(fs.readdirSync(path.join(out, 'imported')).length, 1);
    assert.equal(a.get([first.id])[0].name, first.name);
    fs.unlinkSync(first.path);
    const next = await b.import(path.basename(first.path), png(2), out);
    assert.notEqual(next.id, first.id);
    assert.notEqual(next.path, first.path);
    assert.equal(a.get([next.id])[0].path, next.path);
    await b.update([next.id], (item) => { item.name = 'edited'; });
    assert.equal(a.get([next.id])[0].name, 'edited');
    await b.remove([next.id], true);
    assert.deepEqual(a.get([next.id]), []);
  });

  test('scan finds older images once and leaves other files alone', async () => {
    const library = new Library(newDir());
    const out = newDir();
    fs.mkdirSync(path.join(out, 'imported'));
    fs.writeFileSync(path.join(out, 'gemini-20260101-080000-sunset.png'), png(3));
    fs.writeFileSync(path.join(out, 'imported', 'photo.png'), png(4));
    fs.writeFileSync(path.join(out, 'fake.png'), 'text');
    fs.writeFileSync(path.join(out, 'notes.txt'), 'text');
    await library.firstScan(out);
    assert.equal(library.size, 2);
    const { items } = library.list({ sort: 'oldest' });
    assert.deepEqual(items.map((i) => [i.name, i.source, i.provider]).sort(), [['photo', 'imported', undefined], ['sunset', 'generated', 'gemini']]);
    fs.writeFileSync(path.join(out, 'later.png'), png(5));
    await library.firstScan(out);
    assert.equal(library.size, 2, 'the automatic scan runs once');
    assert.equal(await library.scan(out), 1);
    assert.equal(await library.scan(out), 0);
  });

  test('scanning yields to the service, reads short PNG headers and tolerates a file disappearing', async (t) => {
    const library = new Library(newDir());
    const out = newDir();
    const picture = path.join(out, 'kept.png');
    const removed = path.join(out, 'gone.png');
    fs.writeFileSync(picture, Buffer.concat([png(), Buffer.alloc(512 * 1024)]));
    fs.writeFileSync(removed, png(2));
    const open = fs.openSync;
    const read = fs.readSync;
    let fd: number | undefined;
    let requested = 0;
    t.mock.method(fs, 'openSync', (file: string, flags: string, mode?: number) => {
      if (file === removed) throw Object.assign(new Error('moved during scan'), { code: 'ENOENT' });
      const result = open(file, flags, mode);
      if (file === picture) fd = result;
      return result;
    });
    t.mock.method(fs, 'readSync', (file: number, buffer: Buffer, ...args: unknown[]) => {
      if (file === fd) requested += buffer.length;
      return Reflect.apply(read, fs, [file, buffer, ...args]);
    });
    const scanning = library.scan(out);
    assert.equal(requested, 0);
    assert.equal(await scanning, 1);
    assert.ok(requested > 0 && requested <= 4096);
    assert.equal(library.list().items[0].width, 1024);
  });

  test('what cannot be read, and the recycle bin of a drive, do not keep the scan from the rest', async (t) => {
    const library = new Library(newDir());
    const out = newDir();
    const at = (...names: string[]) => path.join(out, ...names);
    for (const folder of ['System Volume Information', '$RECYCLE.BIN', 'trip']) fs.mkdirSync(at(folder));
    for (const [i, file] of [at('$RECYCLE.BIN', '$R1.png'), at('locked.png'), at('trip', 'kept.png')].entries()) fs.writeFileSync(file, png(i));
    const refuse = (code: string) => { throw Object.assign(new Error(code), { code }); };
    const opendir = fs.promises.opendir;
    const open = fs.openSync;
    t.mock.method(fs.promises, 'opendir', async (folder: string) =>
      (folder === at('System Volume Information') ? refuse('EPERM') : opendir(folder)));
    t.mock.method(fs, 'openSync', (file: string, flags: string, mode?: number) => (file === at('locked.png') ? refuse('EBUSY') : open(file, flags, mode)));
    await library.firstScan(out);
    assert.deepEqual(library.list().items.map((i) => i.name), ['kept']);
    t.mock.method(fs.promises, 'opendir', async () => refuse('EACCES'));
    await assert.rejects(library.scan(out), /EACCES/, 'the chosen folder itself has to be readable');
  });

  test('a JPEG with a long metadata block keeps its dimensions on scan', async () => {
    const library = new Library(newDir());
    const out = newDir();
    const jpg = Buffer.alloc(4096);
    Buffer.from('ffd8ffe10800', 'hex').copy(jpg); // 2048 bytes including the length field
    Buffer.from('ffc000110803000400', 'hex').copy(jpg, 4 + 2048);
    fs.writeFileSync(path.join(out, 'large-header.jpg'), jpg);
    assert.equal(await library.scan(out), 1);
    const [item] = library.list().items;
    assert.deepEqual([item.width, item.height], [1024, 768]);
  });

  test('videos: generated, imported and found in the folder, with their size and length', async () => {
    const library = new Library(newDir());
    const out = newDir();
    const picture = await library.import('船.png', png(1), out);
    const clip = await library.import('湖面.mov', mp4({ brand: 'qt  ', headerLast: true, seconds: 6 }), out);
    assert.deepEqual([clip.kind, clip.name, clip.width, clip.height, clip.durationSec], ['video', '湖面', 1280, 720, 6]);
    assert.equal(path.basename(clip.path), '湖面.mov');
    const file = path.join(out, 'muse-20261222-101500-boat.mp4');
    fs.writeFileSync(file, mp4({ fill: 1 }));
    const videos = [{ path: file, width: 1280, height: 720, bytes: 20_000, durationSec: 4 }];
    await recordGenerated({ images: [], videos, actualProvider: 'muse' } as unknown as RoutedResult, { kind: 'video', prompt: '纸船', outputDir: out, referenceImages: [picture.path, clip.path] }, library);
    const [made] = library.byPath([file]);
    assert.deepEqual([made.kind, made.provider, made.durationSec, made.references], ['video', 'muse', 4, [picture.id, clip.id]]);
    fs.writeFileSync(path.join(out, 'muse-20261222-111500-second.mp4'), mp4({ fill: 2, turned: true }));
    fs.writeFileSync(path.join(out, 'fake.mp4'), 'text');
    assert.equal(await library.scan(out), 1);
    const names = (filter: 'video' | 'picture') => library.list({ filter }).items.map((i) => i.name).sort();
    assert.deepEqual(names('video'), ['second', '湖面', '纸船']);
    assert.deepEqual(names('picture'), ['船']);
    const second = library.list({ query: 'second' }).items[0];
    assert.deepEqual([second.provider, second.width, second.height], ['muse', 720, 1280]);
  });

  test('search, filters, tags, pages', async () => {
    const library = new Library(newDir());
    const base = { width: 1, height: 1, bytes: 1 };
    const items = await library.add([
      { ...base, path: path.join(dir, 'a.png'), source: 'generated', createdAt: 1, prompt: '红色 跑车', provider: 'chatgpt' },
      { ...base, path: path.join(dir, 'b.png'), source: 'generated', createdAt: 2, prompt: '红色 气球', provider: 'gemini' },
      { ...base, path: path.join(dir, 'c.png'), source: 'imported', createdAt: 3 },
    ]);
    await library.update([items[0].id, items[2].id], (i) => (i.tags = ['素材']));
    await library.update([items[1].id], (i) => (i.favorite = true));
    const names = (q: Parameters<Library['list']>[0]) => library.list(q).items.map((i) => path.basename(i.path));
    assert.deepEqual(names({}), ['c.png', 'b.png', 'a.png']);
    assert.deepEqual(names({ query: '红色 气球' }), ['b.png']);
    assert.deepEqual(names({ query: '素材', sort: 'oldest' }), ['a.png', 'c.png']);
    assert.deepEqual(names({ filter: 'favorite' }), ['b.png']);
    assert.deepEqual(names({ filter: 'generated', provider: 'chatgpt' }), ['a.png']);
    assert.deepEqual(names({ tag: '素材', filter: 'imported' }), ['c.png']);
    assert.deepEqual(names({ offset: 1, limit: 1 }), ['b.png']);
    assert.equal(library.list({ limit: 1 }).total, 3);
    assert.deepEqual(library.list().tags, [{ name: '素材', count: 2 }]);
    assert.equal(await library.remove([items[2].id], true), 1);
    assert.equal(library.size, 2);
  });
});

test('previews of one moment are made together, once, and failures are not repeated', async () => {
  const calls: string[][] = [];
  const previews = new Previews(newDir(), async (files) => {
    calls.push(files);
    return files.map((f) => (f === 'bad' ? null : { data: Buffer.from(f).toString('base64'), mimeType: 'image/jpeg' }));
  });
  const get = (id: string, file = id) => previews.get({ id, path: file }, 'thumb');
  const [a, bad, b] = await Promise.all([get('a'), get('x', 'bad'), get('b')]);
  assert.equal(fs.readFileSync(a!, 'utf-8'), 'a');
  assert.ok(b);
  assert.equal(bad, null);
  await Promise.all([get('a'), get('x', 'bad')]);
  assert.deepEqual(calls, [['a', 'bad', 'b']]);
  previews.remove(['a']);
  assert.ok(!fs.existsSync(a!));

  let fail = true;
  const retried = new Previews(newDir(), async () => {
    if (fail) throw new Error('browser is busy');
    return [{ data: 'AAAA', mimeType: 'image/jpeg' }];
  });
  assert.equal(await retried.get({ id: 'a', path: 'a' }, 'view'), undefined);
  fail = false;
  assert.ok(await retried.get({ id: 'a', path: 'a' }, 'view'));
});

test('removing an item discards pending and in-flight previews', async () => {
  const dir = newDir();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  const previews = new Previews(dir, async (files) => {
    started = true;
    await held;
    return files.map(() => ({ data: 'AAAA', mimeType: 'image/jpeg' }));
  });
  const waiting = previews.get({ id: 'a', path: 'a.png' }, 'thumb');
  await until(() => started);
  previews.remove(['a']);
  release();
  assert.equal(await waiting, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('previews: a page never waits long, what is looked at comes before what was prepared, each is there at once', async () => {
  const calls: string[][] = [];
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  const jpeg = { data: 'AAAA', mimeType: 'image/jpeg' };
  const previews = new Previews(newDir(), async (files, _side, each) => {
    calls.push(files);
    each(0, jpeg);
    await held;
    return files.map(() => jpeg);
  });
  const item = (id: string) => ({ id, path: id });
  previews.prepare(Array.from({ length: 60 }, (_, i) => item('p' + i)), 'thumb');
  assert.ok(await previews.get(item('p0'), 'thumb'), 'ready before the others of its group');
  const immediate = await Promise.race([previews.get(item('p50'), 'thumb', false), new Promise((resolve) => setImmediate(resolve, 'waited'))]);
  assert.equal(immediate, undefined);
  go();
  assert.ok(await previews.get(item('p59'), 'thumb'));
  assert.equal(calls[0].length, 24);
  assert.deepEqual(calls[1].slice(0, 2), ['p50', 'p59']);
  assert.equal(new Set(calls.flat()).size, 60);
  assert.equal(calls.flat().length, 60);
});

describe('jobs', () => {
  function queue(generate: (prompt: string, hooks: RunHooks, route: RouteRequest) => Promise<string[]>, file = path.join(newDir(), 'jobs.json'), onHold = (_: ProviderName) => false) {
    const ended: string[] = [];
    const deps: JobDeps = {
      file,
      generate: async (route, { request }, hooks) => {
        const savedFiles = await cancellable(() => generate(request.prompt, hooks, route), hooks.signal);
        return { savedFiles, actualProvider: route.provider === 'gemini' ? 'gemini' : 'chatgpt' } as RoutedResult;
      },
      fetch: () => Promise.reject(new Error('no video that is paid for')),
      cancelVideo: () => Promise.reject(new Error('no video that is paid for')),
      idsOf: (files) => files.map((f) => 'id-' + f),
      describe: describeError,
      firstChannel: (route) => (route.kind === 'video' ? 'muse' : route.provider === 'gemini' ? 'gemini' : 'chatgpt'),
      onChange: () => undefined,
      onHold,
      onDone: (job) => ended.push(job.request.prompt),
    };
    return { queue: new JobQueue(deps), ended, file, deps };
  }
  const running = (q: JobQueue) => q.list().filter((j) => j.status === 'running').length;
  const states = (q: JobQueue) => Object.fromEntries(q.list().map((j) => [j.request.prompt, j.status]));

  test('a library or preview error after saving is not a generation failure', async () => {
    const { queue: q, deps } = queue(async () => ['picture.png']);
    deps.onDone = () => { throw new Error('preview offline'); };
    const [picture] = await q.submit({ prompt: 'saved' });
    await until(() => !q.active);
    assert.deepEqual([picture.status, picture.images], ['done', ['id-picture.png']]);
    deps.idsOf = () => { throw new Error('index offline'); };
    const [missing] = await q.submit({ prompt: 'also saved' });
    await until(() => !q.active);
    assert.deepEqual([missing.status, missing.images, missing.error], ['done', [], undefined]);
  });

  test('a finished job tells what was saved in place of the original', async () => {
    const { queue: q, deps } = queue(async () => []);
    deps.generate = async () => ({ savedFiles: ['small.png'], actualProvider: 'gemini', warning: '没能下载原图' }) as unknown as RoutedResult;
    const [job] = await q.submit({ prompt: 'small' });
    await until(() => !q.active);
    assert.deepEqual([job.status, job.note], ['done', '没能下载原图']);
  });

  test('one at a time per platform, stages, results and errors', async () => {
    const running: string[] = [];
    const release = new Map<string, () => void>();
    const { queue: q, ended } = queue(async (prompt, hooks) => {
      running.push(prompt);
      hooks.onProvider?.('chatgpt');
      hooks.onProgress?.('Typing prompt');
      await new Promise<void>((r) => release.set(prompt, r));
      if (prompt === 'b') throw new Error('boom');
      return [prompt + '.png'];
    });
    await q.submit({ prompt: 'a' });
    await q.submit({ prompt: 'b' });
    await q.submit({ prompt: 'g', provider: 'gemini' });
    await until(() => running.length === 2);
    assert.deepEqual(running, ['a', 'g'], 'the other platform does not wait');
    assert.equal(q.list().find((j) => j.request.prompt === 'a')!.stage, 'typing');
    assert.equal(q.active, 3);
    release.get('a')!();
    await until(() => running.includes('b'));
    release.get('b')!();
    release.get('g')!();
    await until(() => q.active === 0);
    assert.deepEqual(states(q), { a: 'done', b: 'failed', g: 'done' });
    const [g, b, a] = q.list();
    assert.deepEqual([a.images, a.provider, a.stage, g.provider], [['id-a.png'], 'chatgpt', undefined, 'gemini']);
    assert.equal(b.error!.code, 'INTERNAL_ERROR');
    assert.deepEqual(ended.sort(), ['a', 'g']);
  });

  test('four videos of one batch leave the pictures their own places, unless everything is done one by one', async (t) => {
    t.after(() => { delete process.env.WIB_SERIAL; });
    const started: string[] = [];
    let release!: () => void;
    const ended = new Promise<void>((r) => (release = r));
    const { queue: q } = queue(async (prompt) => {
      started.push(prompt);
      await ended;
      return [];
    });
    const count = (prompt: string) => started.filter((p) => p === prompt).length;
    await q.submit({ prompt: 'film', kind: 'video', count: 4 });
    await q.submit({ prompt: 'picture', count: 4 });
    await q.submit({ prompt: 'elsewhere', provider: 'gemini' });
    await until(() => started.length === 8);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([count('film'), count('picture'), count('elsewhere')], [4, 4, 0]);
    release();
    await until(() => q.active === 0);
    assert.equal(count('elsewhere'), 1);
    process.env.WIB_SERIAL = '1';
    const { queue: one } = queue(async (prompt) => {
      assert.equal(running(one), 1);
      return [prompt];
    });
    await one.submit({ prompt: 'film', kind: 'video', count: 2 });
    await one.submit({ prompt: 'picture' });
    await until(() => one.active === 0);
    assert.ok(one.list().every((j) => j.status === 'done'));
  });

  test('a video does not hold up pictures, and one video waits for another', async () => {
    const running: string[] = [];
    const release = new Map<string, () => void>();
    const kinds: unknown[] = [];
    const { queue: q, file } = queue(async (prompt, hooks, route) => {
      running.push(prompt);
      kinds.push(route.kind);
      hooks.onProgress?.('Got 1 video(s), downloading');
      await new Promise<void>((r) => release.set(prompt, r));
      return [prompt + '.mp4'];
    });
    await q.submit({ prompt: 'film', kind: 'video' });
    await q.submit({ prompt: 'film 2', kind: 'video' });
    await q.submit({ prompt: 'picture' });
    await until(() => running.length === 2);
    assert.deepEqual(running, ['film', 'picture']);
    assert.deepEqual(kinds, ['video', undefined]);
    assert.equal(q.list().find((j) => j.request.prompt === 'film')!.stage, 'saving');
    release.get('film')!();
    await until(() => running.includes('film 2'));
    // The service ends in the middle of the second one.
    const next = queue(async () => [], file).queue.list().find((j) => j.request.prompt === 'film 2')!;
    assert.equal(next.error?.code, 'INTERRUPTED');
    assert.match(next.error!.recovery.join(), /视频可能已经在网页里生成/);
    release.get('film 2')!();
    release.get('picture')!();
    await until(() => q.active === 0);
  });

  test('a batch runs together up to four pages; each running or waiting job can be canceled', async () => {
    const seen: AbortSignal[] = [];
    const { queue: q, ended } = queue(async (_, hooks) => {
      seen.push(hooks.signal!);
      return new Promise<string[]>(() => undefined);
    });
    const jobs = await q.submit({ prompt: 'a', count: 4 });
    assert.equal(jobs.length, 4);
    assert.equal('count' in jobs[0].request, false);
    assert.ok(jobs[0].batchId);
    assert.ok(jobs.every((j) => j.status === 'running' && j.batchId === jobs[0].batchId));
    assert.equal(seen.length, 4);
    const [other] = await q.submit({ prompt: 'b', provider: 'gemini' });
    assert.equal(other.status, 'queued', 'never exceed four pages even on another platform');
    const [later, waiting] = await q.submit({ prompt: 'c', count: 2 });
    assert.notEqual(later.batchId, jobs[0].batchId);
    await q.cancel(waiting.id);
    assert.equal(waiting.status, 'canceled');
    await q.cancel(jobs[1].id);
    await q.cancel(jobs[0].id);
    await until(() => running(q) === 3 && other.status === 'running');
    for (const { reason } of seen.slice(0, 2)) assert.ok(reason instanceof CancelledError && !(reason instanceof ProcessEnds));
    assert.deepEqual(jobs.map((j) => j.status), ['canceled', 'canceled', 'running', 'running']);
    assert.equal(later.status, 'queued', 'another batch on the same platform still waits');
    await q.remove(q.list().map((j) => j.id));
    assert.deepEqual(q.list().map((j) => j.id), [later.id, other.id, jobs[3].id, jobs[2].id], 'only finished jobs can be removed');
    await q.cancel(later.id);
    q.abortAll();
    await until(() => running(q) === 0);
    assert.equal(q.active, 0);
    assert.deepEqual(ended, []);
  });

  test('pictures and videos have a history each: many of one kind do not push out the other', async () => {
    const file = path.join(newDir(), 'jobs.json');
    const old = (n: number, kind?: 'video'): Job => ({ id: `${kind ?? 'image'}${n}`, createdAt: n + 1, finishedAt: n + 1, status: 'done', request: { prompt: 'a', kind }, images: [] });
    fs.writeFileSync(file, JSON.stringify([...Array.from({ length: 3 }, (_, n) => old(n, 'video')), ...Array.from({ length: 250 }, (_, n) => old(n))]), 'utf-8');
    const { queue: q } = queue(async () => [], file);
    const listed = (kind: string) => q.list().filter((j) => (j.request.kind ?? 'image') === kind).map((j) => j.id);
    assert.deepEqual(listed('video'), ['video2', 'video1', 'video0']);
    assert.equal(listed('image').length, 60);
    assert.equal(listed('image')[0], 'image249');
    // A change is saved with the newest 200 of each.
    await q.remove(['image249']);
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8')) as Job[];
    assert.deepEqual([saved.length, saved[0].id, saved[3].id, saved.at(-1)!.id], [203, 'video0', 'image49', 'image248']);
  });

  test('the history limit never hides active work or cuts a batch in half', async () => {
    const { queue: q } = queue(async () => [], undefined, () => true);
    const active = await q.submit({ prompt: 'old' });
    const batch = await q.submit({ prompt: 'batch', count: 3 });
    for (const job of batch) await q.cancel(job.id);
    assert.deepEqual(q.list(1).map((job) => job.id), [...active, ...batch].reverse().map((job) => job.id));
    await q.cancel(active[0].id);
    assert.deepEqual(q.list(1).map((job) => job.id), [...batch].reverse().map((job) => job.id));
  });

  test('WIB_SERIAL=1 also limits a multi-image studio submission to one page', async (t) => {
    const env = process.env;
    t.after(() => { process.env = env; });
    process.env = { ...env, WIB_SERIAL: '1' };
    const { queue: q } = queue(() => new Promise(() => undefined));
    const jobs = await q.submit({ prompt: 'a', count: 3 });
    assert.deepEqual(jobs.map((j) => j.status), ['running', 'queued', 'queued']);
    await q.cancel(jobs[0].id);
    await until(() => jobs[1].status === 'running');
    q.abortAll();
    await until(() => running(q) === 0);
    assert.deepEqual(jobs.map((j) => j.status), ['canceled', 'canceled', 'queued'], 'shutdown must not launch more jobs');
  });

  test('jobs wait while the sign-in window of their channel is open, those of other channels do not', async () => {
    const started: string[] = [];
    let open = true;
    const { queue: q } = queue(async (prompt) => {
      started.push(prompt);
      return [];
    }, undefined, (channel) => open && channel === 'chatgpt');
    await q.submit({ prompt: 'a' });
    await q.submit({ prompt: 'g', provider: 'gemini' });
    await until(() => q.active === 1);
    assert.deepEqual([started, states(q)], [['g'], { a: 'queued', g: 'done' }]);
    open = false;
    q.start();
    await until(() => q.active === 0);
    assert.deepEqual(started, ['g', 'a']);
  });

  test('a channel is in use by the job that works there, also when it began with another one', async () => {
    let move!: () => void;
    const moved = new Promise<void>((r) => (move = r));
    const { queue: q } = queue(async (_, hooks) => {
      await moved;
      hooks.onProvider?.('gemini'); // The first one ran out of quota.
      return new Promise<string[]>(() => undefined);
    });
    const used = () => (['chatgpt', 'gemini', 'muse'] as const).filter((c) => q.uses(c));
    const [job] = await q.submit({ prompt: 'a' });
    await q.submit({ prompt: 'waits' });
    assert.deepEqual(used(), ['chatgpt']);
    move();
    await until(() => job.provider === 'gemini');
    assert.deepEqual(used(), ['gemini']);
    q.abortAll();
    await until(() => !used().length);
  });

  /** The channel makes videos that take credits. Everything that is asked of it is written down. */
  function paid(file?: string) {
    const asked: string[] = [];
    const answer = new Map<string, (files: string[] | Error) => void>();
    const work = (id: string, hooks: RunHooks): Promise<string[]> => new Promise((resolve, reject) => {
      hooks.onProvider?.('flow');
      hooks.onJob?.(id);
      hooks.onProgress?.('Prompt submitted, waiting for the video...');
      answer.set(id, (files) => (files instanceof Error ? reject(files) : resolve(files)));
    });
    const made = queue((prompt, hooks) => {
      asked.push('made ' + prompt);
      return work('job-' + prompt, hooks);
    }, file);
    Object.assign(made.deps, {
      firstChannel: () => 'flow',
      fetch: async (id, hooks) => {
        asked.push('fetched ' + id);
        return { savedFiles: await cancellable(() => work(id, hooks), hooks.signal), actualProvider: 'flow' } as RoutedResult;
      },
      cancelVideo: async (id) => {
        asked.push('left ' + id);
        return 'no refund';
      },
    } satisfies Partial<JobDeps>);
    return { ...made, asked, answer };
  }
  const film = { kind: 'video', prompt: 'film', provider: 'flow' } as const;

  test('a video that is paid for goes on when the service ends: the next one fetches it, and sends nothing', async () => {
    const first = paid();
    await first.queue.submit(film);
    await first.queue.submit({ ...film, prompt: 'waits' });
    await until(() => first.answer.size === 1);
    first.queue.abortAll();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(first.asked, ['made film'], 'nobody has cancelled it');

    const next = paid(first.file);
    const [waits, job] = next.queue.list();
    assert.deepEqual([job.status, job.videoJob, waits.status, waits.error?.code], ['queued', 'job-film', 'failed', 'INTERRUPTED']);
    next.queue.start();
    assert.deepEqual([job.status, job.stage], ['running', 'drawing']);
    await until(() => next.answer.size === 1);
    next.answer.get('job-film')!(['film.mp4']);
    await until(() => !next.queue.active);
    assert.deepEqual([job.status, job.provider, job.images, next.asked], ['done', 'flow', ['id-film.mp4'], ['fetched job-film']]);
  });

  test('a video that is paid for and was not received is fetched again as the same job', async () => {
    const { queue: q, answer, asked } = paid();
    const [job] = await q.submit(film);
    await until(() => answer.size === 1);
    answer.get('job-film')!(Object.assign(new ProviderError('TIMEOUT', 'flow: no video 900 s after it was sent'), { kind: 'video', charged: 'maybe', jobId: 'job-film' }));
    await until(() => !q.active);
    assert.deepEqual([job.status, job.open, job.error?.code], ['failed', true, 'TIMEOUT']);
    assert.match(job.error!.credits!, /可能已经扣除，不要重新提交/);
    answer.clear();
    await q.resume(job.id);
    await until(() => answer.size === 1);
    assert.deepEqual([job.status, job.open, job.error], ['running', undefined, undefined]);
    // The site says that there will be none: nothing is left to fetch.
    answer.get('job-film')!(Object.assign(new ProviderError('REFUSED', 'flow: refused'), { kind: 'video', charged: 'yes' }));
    await until(() => !q.active);
    assert.deepEqual([job.status, job.open, q.list().length], ['failed', undefined, 1]);
    assert.match(job.error!.credits!, /1 小时内自动退回/);
    await q.resume(job.id);
    assert.equal(job.status, 'failed');
    assert.deepEqual(asked, ['made film', 'fetched job-film']);
  });

  test('cancelling a video that is paid for tells what becomes of the credits, also before it is fetched', async () => {
    const first = paid();
    const [job] = await first.queue.submit(film);
    await until(() => first.answer.size === 1);
    await first.queue.cancel(job.id);
    await until(() => job.status === 'canceled');
    assert.deepEqual([job.note, first.asked], ['no refund', ['made film', 'left job-film']]);

    const second = paid();
    await second.queue.submit(film);
    await until(() => second.answer.size === 1);
    second.queue.abortAll();
    const next = paid(second.file);
    const [waiting] = next.queue.list();
    await next.queue.cancel(waiting.id);
    assert.deepEqual([waiting.status, waiting.note, next.asked], ['canceled', 'no refund', ['left job-film']]);
  });

  test('a video that goes on to a channel without credits is not one that is paid for any more', async () => {
    const { queue: q, deps } = paid();
    let move!: () => void;
    const moved = new Promise<void>((r) => (move = r));
    deps.generate = async (_, __, hooks) => {
      hooks.onProvider?.('flow');
      hooks.onJob?.('job-film');
      await moved; // Nobody is signed in there.
      hooks.onProvider?.('gemini');
      return cancellable(() => new Promise<RoutedResult>(() => undefined), hooks.signal);
    };
    const [job] = await q.submit(film);
    await until(() => job.videoJob === 'job-film');
    move();
    await until(() => job.provider === 'gemini');
    assert.equal(job.videoJob, undefined);
    q.abortAll();
    await until(() => job.status === 'canceled');
    assert.equal(job.note, undefined);
  });

  test('jobs of a service that ended are reported, not repeated', async () => {
    const first = queue(() => new Promise(() => undefined));
    await first.queue.submit({ prompt: 'a' });
    await until(() => (JSON.parse(fs.readFileSync(first.file, 'utf-8')) as Job[])[0].status === 'running');
    let started = 0;
    const second = queue(async () => {
      started++;
      return [];
    }, first.file);
    const [job] = second.queue.list();
    assert.deepEqual([job.status, job.error?.code, started], ['failed', 'INTERRUPTED', 0]);
  });
});

test('updates: the setup script reports, the studio shows it', async () => {
  const dir = newDir();
  const file = path.join(dir, 'update.json');
  const script = path.join(dir, 'setup.mjs');
  // Finds 0.10.0, and "installs" it when it is told to go on.
  fs.writeFileSync(script, `
    import fs from 'node:fs';
    const [command, ...rest] = process.argv.slice(2);
    const write = (v) => fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(v), 'utf-8');
    if (command === 'check-update') write({ latest: '0.10.0', checkedAt: Date.now() });
    else {
      const run = { pid: process.pid, status: 'running', at: Date.now(), step: rest.join() };
      write({ latest: '0.10.0', run });
      while (!fs.existsSync(${JSON.stringify(path.join(dir, 'go'))})) await new Promise((r) => setTimeout(r, 20));
      write({ latest: '0.10.0', run: { ...run, status: 'done', at: Date.now(), version: '0.10.0' } });
    }
  `, 'utf-8');
  let changes = 0;
  const updates = new Updates(file, '0.9.0', () => changes++, script);
  assert.deepEqual(JSON.parse(JSON.stringify(updates.view())), { checking: false });
  process.env.WIB_UPDATE_CHECK = '0';
  updates.checkIfDue();
  assert.equal(updates.view().checking, false);
  delete process.env.WIB_UPDATE_CHECK;
  updates.checkIfDue();
  assert.equal(updates.view().checking, true);
  await updates.look();
  assert.equal(updates.view().latest, '0.10.0');
  assert.equal(new Updates(file, '0.10.0', () => undefined).view().latest, undefined);
  updates.checkIfDue();
  assert.equal(updates.view().checking, false, 'not again so soon');

  const starting = updates.start(true);
  assert.equal(updates.running, true, 'busy even before the child publishes its PID');
  assert.equal(updates.start(false), starting, 'two clicks share one update');
  await starting;
  assert.equal(updates.running, true);
  assert.equal(updates.view().step, '--reopen');
  const seen = changes;
  fs.writeFileSync(path.join(dir, 'go'), '');
  await until(() => changes > seen);
  assert.equal(updates.running, false);
  assert.equal(updates.view().done, '0.10.0');
  assert.equal(updates.view().step, undefined);

  // The computer was switched off in the middle of it.
  fs.writeFileSync(file, JSON.stringify({ run: { pid: 2 ** 22 + 1, status: 'running', at: Date.now(), step: 'x' } }), 'utf-8');
  assert.match(updates.view().failed!, /中途停止/);
});

test('picture models are independent defaults, including auto routing and fallback', async () => {
  const studio = new Studio(() => '', newDir());
  try {
    await Promise.all([
      studio.call('save_settings', { imageModels: { chatgpt: ' Model C ' } }),
      studio.call('save_settings', { imageModels: { gemini: 'Model G' } }),
    ]);
    const saved = readSettings();
    assert.deepEqual(saved.imageModels, { chatgpt: 'Model C', gemini: 'Model G' });
    assert.deepEqual(((await studio.call('state')) as StudioState).settings.imageModels, saved.imageModels);
    const base = { prompt: 'fixture' };
    const custom = { ...base, mode: 'One shot', reasoning: 'high' };
    assert.equal(modelForAttempt('chatgpt', 'chatgpt', base, saved).mode, 'Model C');
    assert.equal(modelForAttempt('chatgpt', 'chatgpt', custom, saved).mode, 'One shot');
    assert.equal(modelForAttempt('gemini', 'gemini', { ...base, mode: '' }, saved).mode, undefined);
    assert.deepEqual(modelForAttempt('gemini', 'chatgpt', custom, saved), { mode: 'Model G', reasoning: undefined });
    assert.equal(modelForAttempt('muse', 'chatgpt', custom, saved).mode, undefined);
    assert.equal(modelForAttempt('gemini', 'gemini', { ...base, kind: 'video' }, saved).mode, undefined);
    await studio.call('save_settings', { imageModels: { chatgpt: null } });
    await studio.call('save_settings', { imageModels: { flow: 'nano-banana-2.1' } });
    const flowDefaults = readSettings();
    assert.equal(modelForAttempt('flow', 'gemini', custom, flowDefaults).model, 'nano-banana-2.1');
    assert.equal(modelForAttempt('flow', 'flow', { ...base, model: 'nano-banana-2-lite' }, flowDefaults).model, 'nano-banana-2-lite');
    assert.equal(modelForAttempt('flow', 'flow', { ...base, kind: 'video' }, flowDefaults).model, undefined);
    await studio.call('save_settings', { imageModels: { flow: null } });
    for (const imageModels of [{ muse: 'No' }, { flow: 'veo-3.1-lite' }, { unknown: 'No' }, { gemini: ' ' }, { gemini: 'a'.repeat(41) }]) {
      await assert.rejects(studio.call('save_settings', { imageModels }));
    }
    assert.deepEqual(readSettings().imageModels, { gemini: 'Model G' });
    await studio.call('save_settings', { imageModels: { gemini: null } });
    assert.equal(readSettings().imageModels, undefined);
  } finally {
    studio.stop();
    await saveSettings({ imageModels: undefined });
  }
});

test('simultaneous studio changes merge switches against the latest settings', async () => {
  const studio = new Studio(() => '', newDir());
  await saveSettings({ preferredProvider: 'chatgpt' });
  try {
    await Promise.all([
      studio.call('save_settings', { enabled: { chatgpt: false } }),
      studio.call('save_settings', { enabled: { gemini: false } }),
    ]);
    assert.deepEqual(new Set(readSettings().disabledProviders), new Set(['chatgpt', 'gemini']));
    assert.equal(readSettings().preferredProvider, undefined);
    await studio.call('save_settings', { preferredProvider: 'gemini' });
    assert.equal(readSettings().preferredProvider, undefined, 'a stale form cannot prefer an off channel');
    // The same for videos. The switches for pictures have no say in it.
    await studio.call('save_settings', { preferredVideoProvider: 'gemini' });
    assert.equal(readSettings().preferredVideoProvider, 'gemini');
    await studio.call('save_settings', { enabledForVideo: { gemini: false } });
    assert.equal(readSettings().preferredVideoProvider, undefined);
    await studio.call('save_settings', { preferredVideoProvider: 'gemini' });
    assert.equal(readSettings().preferredVideoProvider, undefined);
    await studio.call('save_settings', { preferredVideoProvider: 'gemini', enabledForVideo: { gemini: true } });
    assert.equal(readSettings().preferredVideoProvider, 'gemini', 'switched on and chosen at once');
  } finally {
    studio.stop();
    await saveSettings({ disabledProviders: undefined, preferredProvider: undefined, preferredVideoProvider: undefined });
  }
});

test('what keeps the sidebar from the studio is in the log, once, however often its page asks', async (t) => {
  const lines: string[] = [];
  t.mock.method(process.stderr, 'write', (line: string) => lines.push(line) > 0);
  for (let i = 0; i < 2; i++) {
    const reply = await sidebarCall('studio_read', 'images', { ids: [] });
    assert.equal(reply.content[0].text, '工作室请求失败，请重新打开侧栏。');
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\S+ \[ERROR\] \[sidebar\] images failed Error: 图片参数无效/);
});

test('idle state polls release their listeners without waiting for another change', async () => {
  const studio = new Studio(() => '', newDir());
  const { rev } = await studio.call('state') as StudioState;
  const result = await studio.call('state', { since: rev, waitMs: 15 }) as StudioState;
  assert.equal(result.rev, rev);
  assert.equal([...studio['waiting']].length, 0);
  studio.stop();
});

test('a page that waits for news hears when the pause of Flow ends, although nothing is written', { timeout: 20_000 }, async () => {
  const studio = new Studio(() => '', newDir());
  const state = async (params = {}) => await studio.call('state', { muse: true, flow: true, ...params }) as StudioState;
  const flow = ({ channels }: StudioState) => channels.find((c) => c.id === 'flow')!;
  const [pausedAt, resumesAt] = [Date.now() - 58_500, Date.now() + 1500].map((t) => new Date(t).toISOString());
  try {
    fs.writeFileSync(flowPause.file, JSON.stringify({ pausedAt }), 'utf-8');
    const before = await state();
    assert.equal(flow(before).pausedAt, pausedAt);
    assert.ok(Math.abs(Date.parse(flow(before).resumesAt!) - Date.parse(resumesAt)) < 50);
    const after = await state({ since: before.rev, waitMs: 10_000 });
    assert.ok(Date.now() < Date.parse(resumesAt) + 5000, 'not only when the waiting is over');
    assert.notEqual(after.rev, before.rev);
    assert.deepEqual([flow(after).pausedAt, flow(after).resumesAt], [undefined, undefined]);
  } finally {
    studio.stop();
    fs.rmSync(flowPause.file, { force: true });
  }
});

test('service: access, uploads, images, parameters, long polling', async () => {
  const out = newDir();
  process.env.WEB_IMAGE_OUTPUT_DIR = out;
  let shutdown = 0;
  const dir = newDir();
  const service = await startService({ dir, onShutdown: () => shutdown++ });
  after(() => service.close());
  const base = `http://127.0.0.1:${service.port}`;
  const auth = { authorization: `Bearer ${service.token}` };
  const api = async <T>(op: string, params: unknown = {}, headers: Record<string, string> = auth) => {
    const res = await fetch(`${base}/api/${op}`, { method: 'POST', headers, body: JSON.stringify(params) });
    return { status: res.status, body: (await res.json()) as T & { error?: { code: string; reason: string } } };
  };

  // Access
  assert.equal((await api('state', {}, {})).status, 401);
  assert.equal((await api('state', {}, { authorization: 'Bearer ' + 'x'.repeat(service.token.length) })).status, 401);
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/session`, { method: 'POST', body: 'guess' })).status, 401);
  const foreignHost = await new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: service.port, path: '/health', headers: { ...auth, host: 'evil.example:' + service.port } }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    }).once('error', reject);
  });
  assert.equal(foreignHost, 403);

  // Parameters
  const bad = await api('generate', { prompt: '  ', count: 9 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error!.reason, /提示词不能为空/);
  assert.equal((await api('constructor')).status, 400);
  assert.equal((await fetch(`${base}/api/state`, { method: 'POST', headers: auth, body: '{' })).status, 400);
  assert.match((await api('generate', { prompt: 'a', references: ['missing000'] })).body.error!.reason, /参考图/);
  assert.match((await api('save_settings', { outputDir: 'relative' })).body.error!.reason, /完整路径/);

  // Muse, Flow and videos. A page from before them (the copy in Claude's sidebar) is not shown what it cannot handle.
  const now = { muse: true, flow: true };
  const ids = async (params: object) => (await api<StudioState>('state', params)).body.channels.map((c) => c.id);
  assert.deepEqual(await ids({}), ['chatgpt', 'gemini']);
  assert.deepEqual(await ids({ muse: true }), ['chatgpt', 'gemini', 'muse']);
  assert.deepEqual(await ids(now), ['chatgpt', 'gemini', 'flow', 'muse']);
  const preferred = async (page: object) => (await api<StudioState>('state', page)).body.settings.preferredProvider;
  assert.equal((await api('save_settings', { preferredProvider: 'muse' })).status, 200);
  assert.deepEqual([await preferred({}), await preferred({ muse: true })], ['auto', 'muse']);
  await api('save_settings', { preferredProvider: 'flow' });
  assert.deepEqual([await preferred({ muse: true }), await preferred(now)], ['auto', 'flow']);
  // A chat model that asks like an old page learns that this is not everything.
  const note = async (page: object) => (await api<StudioState>('state', page)).body.note;
  assert.match((await note({}))!, /没有列出 Flow 和 Muse.*\{"muse": true, "flow": true\}/);
  assert.match((await note({ muse: true }))!, /没有列出 Flow/);
  assert.equal(await note(now), undefined);
  await api('save_settings', { preferredProvider: 'auto' });
  // All may be off, for pictures too. The default channel goes with its switch.
  await api('save_settings', { preferredProvider: 'gemini' });
  assert.equal((await api<StudioSettings>('save_settings', { enabled: { chatgpt: false, gemini: false, flow: false, muse: false } })).body.preferredProvider, 'auto');
  assert.deepEqual((await api<StudioState>('state', now)).body.channels.map((c) => c.on.image), [false, false, false, false]);
  for (const [provider, reason] of [[undefined, /生图渠道都已停用/], ['auto', /生图渠道都已停用/], ['chatgpt', /ChatGPT 已在生图渠道里停用/]] as const) {
    assert.match((await api('generate', { prompt: 'a', provider })).body.error!.reason, reason);
  }
  await api('save_settings', { enabled: { chatgpt: true, gemini: true, flow: true, muse: true } });
  assert.deepEqual((await api('list_models', { provider: 'muse' })).body, []);
  assert.deepEqual((await api('list_models', { provider: 'flow' })).body, ['nano-banana-3', 'nano-banana-2.1', 'nano-banana-2-lite']);
  // Muse makes both, and is switched on or off for each. Pages up to 0.7.0 only know `enabled`.
  const muse = async () => {
    const { on, enabled } = (await api<StudioState>('state', { muse: true })).body.channels.find((c) => c.id === 'muse')!;
    return [on.image, on.video, enabled];
  };
  assert.deepEqual((await api<StudioState>('state')).body.channels.map((c) => c.on), [{ image: true }, { image: true, video: true }]);
  assert.deepEqual(await muse(), [true, true, true]);
  // Who has not signed in to Flow or Muse gets the videos from Gemini. The page hears which one it is.
  const videoChannel = async (page: object = now) => (await api<StudioState>('state', page)).body.videoChannel;
  assert.equal(await videoChannel(), 'gemini');
  await api('save_settings', { enabledForVideo: { gemini: false } });
  assert.equal(await videoChannel(), 'muse');
  await api('save_settings', { enabledForVideo: { muse: false } });
  // Only Flow is left, whose videos take credits. A page that cannot say so does not get one by accident.
  assert.deepEqual([await videoChannel(), await videoChannel({ muse: true })], ['flow', undefined]);
  assert.match((await api('generate', { prompt: 'a', kind: 'video' })).body.error!.reason, /只有 Flow，它的视频要用积分/);
  await api('save_settings', { enabledForVideo: { flow: false } });
  assert.equal(await videoChannel(), undefined);
  assert.deepEqual(await muse(), [true, false, true]);
  assert.match((await api('generate', { prompt: 'a', kind: 'video' })).body.error!.reason, /视频渠道都已停用/);
  assert.match((await api('generate', { prompt: 'a', kind: 'video', provider: 'gemini' })).body.error!.reason, /Gemini 已在视频渠道里停用/);
  assert.match((await api('generate', { prompt: 'a', kind: 'video', provider: 'muse' })).body.error!.reason, /Muse 已在视频渠道里停用/);
  await api('save_settings', { enabled: { muse: false }, enabledForVideo: { muse: true, gemini: true, flow: true } });
  assert.deepEqual(await muse(), [false, true, false]);
  assert.match((await api('generate', { prompt: 'a', provider: 'muse' })).body.error!.reason, /Muse 已在生图渠道里停用/);
  await api('save_settings', { enabled: { muse: true } });
  assert.deepEqual(await muse(), [true, true, true]);
  assert.equal((await api('save_settings', { enabledForVideo: { chatgpt: true } })).status, 400, 'makes no videos');
  // Muse makes the videos once it is signed in to, unless the user has chosen another channel for them.
  const signedIn = (yes: boolean, channel: ProviderName = 'muse') => {
    const profile = profileDirFor(browserIdFor(resolveBrowser().id, channel));
    fs.mkdirSync(profile, { recursive: true });
    setConnection(channel, profile, selectorsFor(channel).url, yes);
  };
  signedIn(true);
  assert.equal(await videoChannel(), 'muse');
  const byDefault = async (preferredVideoProvider: string) => {
    const saved = await api<StudioSettings>('save_settings', { preferredVideoProvider });
    return [saved.status, saved.body.preferredVideoProvider, saved.body.preferredProvider, await videoChannel()];
  };
  assert.deepEqual(await byDefault('gemini'), [200, 'gemini', 'auto', 'gemini']);
  assert.match((await api('generate', { prompt: 'a', kind: 'video', aspectRatio: '21:9' })).body.error!.reason, /Gemini 只能生成/, 'what is asked for has to suit it');
  assert.deepEqual(await byDefault('chatgpt'), [400, undefined, undefined, 'gemini']);
  assert.deepEqual(await byDefault('auto'), [200, 'auto', 'auto', 'muse']);
  assert.deepEqual(await byDefault('muse'), [200, 'muse', 'auto', 'muse']);
  signedIn(false);
  assert.equal(await videoChannel(), 'gemini', 'chosen, but signed out: as if nothing was chosen');
  await byDefault('auto');
  process.env.DEFAULT_VIDEO_PROVIDER_ORDER = 'gemini';
  signedIn(true);
  assert.deepEqual([(await api<StudioState>('state')).body.settings.fixedBy.preferredVideoProvider, await videoChannel()], ['DEFAULT_VIDEO_PROVIDER_ORDER', 'gemini']);
  delete process.env.DEFAULT_VIDEO_PROVIDER_ORDER;
  signedIn(false);
  // Flow goes first once it is signed in to, as long as it may spend something. It takes no clips.
  signedIn(true, 'flow');
  const view = async (page: object = now) => {
    const { videoChannel, clipChannel, flow } = (await api<StudioState>('state', page)).body;
    return [videoChannel, clipChannel, flow?.most];
  };
  assert.deepEqual([await view(), await view({ muse: true })], [['flow', 'gemini', 30], ['gemini', undefined, undefined]]);
  const accepted = async (request: object) => {
    const { body: [job] } = await api<Job[]>('generate', { prompt: 'a', kind: 'video', ...request });
    await api('cancel_job', { id: job.id });
    return [job.request.provider, 'paid' in job.request];
  };
  assert.deepEqual(await accepted({}), ['gemini', false], 'nobody there knows that it could take credits');
  for (const [name, value] of [['FLOW_ALLOW_VIDEO_SPEND', 'false'], ['FLOW_MAX_CREDITS_PER_CALL', '0'], ['FLOW_MAX_CREDITS_PER_CALL', 'much']]) {
    process.env[name] = value;
    assert.deepEqual(await view(), ['gemini', 'gemini', 0], value);
    delete process.env[name];
  }
  signedIn(false, 'flow');
  assert.deepEqual(await accepted({ provider: 'auto', paid: true }), ['auto', false]);
  await until(() => !service.studio.busy);
  // A cooldown of its own for videos, and one button for both.
  const cooldowns = async () => {
    const { cooldown, videoCooldown } = (await api<StudioState>('state', now)).body.channels.find((c) => c.id === 'flow')!;
    return [!!cooldown, !!videoCooldown];
  };
  await new FileQuotaStore().mark('flow-video', { exceededAt: new Date().toISOString() });
  assert.deepEqual(await cooldowns(), [false, true]);
  await new FileQuotaStore().mark('flow', { exceededAt: new Date().toISOString() });
  assert.deepEqual(await cooldowns(), [true, true]);
  await api('clear_cooldown', { provider: 'flow' });
  assert.deepEqual(await cooldowns(), [false, false]);
  for (const [request, reason] of [
    [{ prompt: 'a', kind: 'video', durationSec: 2 }, /durationSec/],
    [{ prompt: 'a', kind: 'video', provider: 'muse', durationSec: 3 }, /Muse 的视频时长应为 4 到 30 秒/],
    [{ prompt: 'a', kind: 'video', provider: 'flow', durationSec: 20 }, /Flow 的视频时长应为 3 到 15 秒/],
    [{ prompt: 'a', kind: 'video', provider: 'flow', aspectRatio: '1:1' }, /Flow 只能生成 16:9 或 9:16 的视频/],
    [{ prompt: 'a', provider: 'flow', aspectRatio: '21:10' }, /图片比例/],
    [{ prompt: 'a', provider: 'flow', mode: 'thinking' }, /Flow 请用 model/],
    [{ prompt: 'a', provider: 'flow', model: 'veo-3.1-lite' }, /任务类型/],
    [{ prompt: 'a', provider: 'gemini', model: 'nano-banana-3' }, /任务类型/],
    [{ prompt: 'a', provider: 'flow', kind: 'video', model: 'veo-3.1-lite', durationSec: 11 }, /视频时长/],
    [{ prompt: 'a', durationSec: 5 }, /只有视频/],
    [{ prompt: 'a', provider: 'muse', mode: 'thinking' }, /Muse 会自己选用模型/],
    [{ prompt: 'a', kind: 'video', mode: 'thinking' }, /由渠道自己选用模型/],
    [{ prompt: 'a', kind: 'video', provider: 'chatgpt' }, /ChatGPT 不能生成视频/],
    [{ prompt: 'a', kind: 'video', provider: 'gemini', aspectRatio: '1:1' }, /Gemini 只能生成 16:9 或 9:16 的视频/],
    [{ prompt: 'a', kind: 'video', aspectRatio: '21:9' }, /Gemini 只能生成/],
  ] as const) assert.match((await api('generate', request)).body.error!.reason, reason);

  // Upload, image access by key, state changes
  const before = (await api<StudioState>('state')).body;
  assert.equal(before.imageCount, 0);
  assert.equal(before.settings.fixedBy.outputDir, 'WEB_IMAGE_OUTPUT_DIR');
  const waiting = api<StudioState>('state', { since: before.rev, waitMs: 10_000 });
  const uploaded = await fetch(`${base}/upload?name=${encodeURIComponent('猫.png')}`, { method: 'POST', headers: auth, body: png(7) });
  const [image] = (await uploaded.json()) as ImageView[];
  assert.equal(image.name, '猫');
  const next = (await waiting).body;
  assert.equal(next.imageCount, 1);
  assert.notEqual(next.libraryRev, before.libraryRev);
  const full = await fetch(`${base}/image/${image.id}/full?key=${image.key}&download`);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), png(7));
  assert.equal(full.headers.get('content-type'), 'image/png');
  assert.match(full.headers.get('content-disposition')!, /^attachment/);
  assert.equal((await fetch(`${base}/image/${image.id}/full?key=wrong`)).status, 401);
  assert.equal((await fetch(`${base}/image/${image.id}/full`)).status, 401);
  assert.equal((await fetch(`${base}/upload?name=a.png`, { method: 'POST', headers: auth, body: 'text' })).status, 400);

  // A clip: played in parts, never the reference of a picture
  const film = mp4();
  const [clip] = (await (await fetch(`${base}/upload?name=boat.mp4`, { method: 'POST', headers: auth, body: film })).json()) as ImageView[];
  assert.deepEqual([clip.kind, clip.durationSec, clip.width], ['video', 4, 1280]);
  const play = (range?: string) => fetch(`${base}/image/${clip.id}/full?key=${clip.key}`, { headers: range ? { range } : {} });
  const whole = await play();
  assert.deepEqual([whole.status, whole.headers.get('content-type'), whole.headers.get('accept-ranges')], [200, 'video/mp4', 'bytes']);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), film);
  for (const [range, from, to] of [['bytes=0-', 0, film.length], ['bytes=100-299', 100, 300], ['bytes=20000-9999999', 20_000, film.length], ['bytes=-50', film.length - 50, film.length]] as const) {
    const part = await play(range);
    assert.equal(part.status, 206, range);
    assert.equal(part.headers.get('content-range'), `bytes ${from}-${to - 1}/${film.length}`);
    assert.equal(part.headers.get('content-length'), String(to - from));
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), film.subarray(from, to));
  }
  assert.equal((await play(`bytes=${film.length}-`)).status, 416);
  assert.equal((await play('lines=1-2')).status, 200, 'an unknown unit is ignored');
  assert.match((await api('generate', { prompt: 'a', references: [clip.id] })).body.error!.reason, /图片不能用视频作参考/);
  assert.equal((await api<{ total: number }>('list_images', { filter: 'video' })).body.total, 1);
  const [second] = (await (await fetch(`${base}/upload?name=second.mp4`, { method: 'POST', headers: auth, body: mp4({ fill: 9 }) })).json()) as ImageView[];
  assert.match((await api('generate', { kind: 'video', provider: 'gemini', prompt: 'a', references: [clip.id, second.id] })).body.error!.reason, /最多用 5 张参考图和 1 段参考视频/);
  assert.match((await api('generate', { kind: 'video', provider: 'flow', prompt: 'a', references: [clip.id] })).body.error!.reason, /Flow 生成视频时只能用图片当参考/);
  signedIn(true, 'flow');
  assert.deepEqual(await accepted({ paid: true, references: [clip.id] }), ['gemini', false], 'one that takes clips');
  signedIn(false, 'flow');
  await until(() => !service.studio.busy);
  await api('delete_images', { ids: [clip.id, second.id], keepFiles: true });
  const bytes = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('....webm....')]);
  const [webm] = (await (await fetch(`${base}/upload?name=boat.webm`, { method: 'POST', headers: auth, body: bytes })).json()) as ImageView[];
  assert.match((await api('generate', { kind: 'video', prompt: 'a', references: [webm.id] })).body.error!.reason, /WebM/);
  await api('delete_images', { ids: [webm.id], keepFiles: true });

  // Library and prompts
  const { body: changed } = await api<ImageView[]>('update_images', { ids: [image.id], favorite: true, addTags: ['动物', '动物'], name: '小猫' });
  assert.deepEqual([changed[0].favorite, changed[0].tags, changed[0].name], [true, ['动物'], '小猫']);
  const { body: page } = await api<{ total: number }>('list_images', { query: '动物', filter: 'favorite' });
  assert.equal(page.total, 1);
  const { body: saved } = await api<{ id: string }>('save_prompt', { text: '夕阳' });
  assert.equal((await api<{ id: string }>('save_prompt', { text: '夕阳', title: '黄昏' })).body.id, saved.id);
  assert.deepEqual((await api<StudioState>('state')).body.prompts.map((p) => p.title), ['黄昏']);
  // The same words can be kept for pictures and for videos. Editing does not move them.
  const { body: moving } = await api<SavedPrompt>('save_prompt', { text: '夕阳', kind: 'video', aspectRatio: '21:9' });
  assert.notEqual(moving.id, saved.id);
  await api('save_prompt', { id: moving.id, text: '夕阳落下' });
  assert.deepEqual((await api<StudioState>('state')).body.prompts.map((p) => [p.kind, p.text]), [['video', '夕阳落下'], [undefined, '夕阳']]);
  await api('delete_prompts', { ids: [saved.id, moving.id] });
  assert.deepEqual((await api('delete_images', { ids: [image.id], keepFiles: true })).body, { deleted: 1 });
  assert.ok(fs.existsSync(image.path));

  // While an update runs nothing new starts, and this service stays until the update has ended.
  const updating = path.join(dir, 'update.json');
  fs.writeFileSync(updating, JSON.stringify({ run: { pid: process.pid, status: 'running', at: Date.now(), step: '正在编译' } }), 'utf-8');
  assert.equal((await api<StudioState>('state')).body.update!.step, '正在编译');
  assert.match((await api('generate', { prompt: 'a' })).body.error!.reason, /正在更新/);
  for (const op of ['check_login', 'list_models', 'login', 'logout']) {
    assert.match((await api(op, { provider: 'muse' })).body.error!.reason, /正在更新/);
  }
  assert.equal((await api('update')).status, 200, 'a second click changes nothing');
  assert.equal((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth })).status, 409);
  fs.rmSync(updating);

  await api('state');
  assert.equal((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth })).status, 200);
  await until(() => shutdown === 1);
  delete process.env.WEB_IMAGE_OUTPUT_DIR;
});
