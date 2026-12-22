import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { describeError } from '../src/errors.js';
import type { RoutedResult, RouteRequest } from '../src/providers/router.js';
import type { RunHooks } from '../src/providers/types.js';
import { JobQueue, type JobDeps } from '../src/studio/jobs.js';
import { Library, recordGenerated } from '../src/studio/library.js';
import { Previews } from '../src/studio/previews.js';
import { startService } from '../src/studio/service.js';
import { JsonStore } from '../src/studio/store.js';
import type { Channel, ImageView, Job, StudioState } from '../src/studio/types.js';
import { Updates } from '../src/studio/updates.js';
import { cancellable, CancelledError } from '../src/utils/cancel.js';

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
  const started = Date.now();
  assert.equal(await previews.get(item('p50'), 'thumb', 30), undefined);
  assert.ok(Date.now() - started < 1000);
  go();
  assert.ok(await previews.get(item('p59'), 'thumb'));
  assert.equal(calls[0].length, 24);
  assert.deepEqual(calls[1].slice(0, 2), ['p50', 'p59']);
  assert.equal(new Set(calls.flat()).size, 60);
  assert.equal(calls.flat().length, 60);
});

describe('jobs', () => {
  function queue(generate: (prompt: string, hooks: RunHooks, route: RouteRequest) => Promise<string[]>, file = path.join(newDir(), 'jobs.json'), onHold = () => false) {
    const ended: string[] = [];
    const deps: JobDeps = {
      file,
      generate: async (route, request, hooks) => {
        const savedFiles = await cancellable(() => generate(request.prompt, hooks, route), hooks.signal);
        return { savedFiles, actualProvider: route.provider === 'gemini' ? 'gemini' : 'chatgpt' } as RoutedResult;
      },
      idsOf: (files) => files.map((f) => 'id-' + f),
      describe: describeError,
      firstPlatform: (route) => (route.provider === 'gemini' ? 'gemini' : 'chatgpt'),
      onChange: () => undefined,
      onHold,
      onDone: (job) => ended.push(job.request.prompt),
    };
    return { queue: new JobQueue(deps), ended, file };
  }
  const states = (q: JobQueue) => Object.fromEntries(q.list().map((j) => [j.request.prompt, j.status]));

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
    await until(() => q.running === 3 && other.status === 'running');
    assert.ok(seen[0].reason instanceof CancelledError && seen[1].reason instanceof CancelledError);
    assert.deepEqual(jobs.map((j) => j.status), ['canceled', 'canceled', 'running', 'running']);
    assert.equal(later.status, 'queued', 'another batch on the same platform still waits');
    await q.remove(q.list().map((j) => j.id));
    assert.deepEqual(q.list().map((j) => j.id), [later.id, other.id, jobs[3].id, jobs[2].id], 'only finished jobs can be removed');
    await q.cancel(later.id);
    q.abortAll();
    await until(() => q.running === 0);
    assert.equal(q.active, 0);
    assert.deepEqual(ended, []);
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
    await until(() => q.running === 0);
    assert.deepEqual(jobs.map((j) => j.status), ['canceled', 'canceled', 'queued'], 'shutdown must not launch more jobs');
  });

  test('jobs wait while the sign-in window is open', async () => {
    let started = 0;
    let open = true;
    const { queue: q } = queue(async () => {
      started++;
      return [];
    }, undefined, () => open);
    await q.submit({ prompt: 'a' });
    assert.deepEqual([started, q.running, q.active], [0, 0, 1]);
    open = false;
    q.start();
    await until(() => q.active === 0);
    assert.equal(started, 1);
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

  await updates.start(true);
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
  assert.match((await api('save_settings', { enabled: { chatgpt: false, gemini: false } })).body.error!.reason, /至少要启用一个/);
  assert.match((await api('save_settings', { outputDir: 'relative' })).body.error!.reason, /完整路径/);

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

  // Library and prompts
  const { body: changed } = await api<ImageView[]>('update_images', { ids: [image.id], favorite: true, addTags: ['动物', '动物'], name: '小猫' });
  assert.deepEqual([changed[0].favorite, changed[0].tags, changed[0].name], [true, ['动物'], '小猫']);
  const { body: page } = await api<{ total: number }>('list_images', { query: '动物', filter: 'favorite' });
  assert.equal(page.total, 1);
  const { body: saved } = await api<{ id: string }>('save_prompt', { text: '夕阳' });
  assert.equal((await api<{ id: string }>('save_prompt', { text: '夕阳', title: '黄昏' })).body.id, saved.id);
  assert.deepEqual((await api<StudioState>('state')).body.prompts.map((p) => p.title), ['黄昏']);
  await api('delete_prompts', { ids: [saved.id] });
  assert.deepEqual((await api('delete_images', { ids: [image.id], keepFiles: true })).body, { deleted: 1 });
  assert.ok(fs.existsSync(image.path));

  // While an update runs nothing new starts, and this service stays until the update has ended.
  const updating = path.join(dir, 'update.json');
  fs.writeFileSync(updating, JSON.stringify({ run: { pid: process.pid, status: 'running', at: Date.now(), step: '正在编译' } }), 'utf-8');
  assert.equal((await api<StudioState>('state')).body.update!.step, '正在编译');
  assert.match((await api('generate', { prompt: 'a' })).body.error!.reason, /正在更新/);
  assert.equal((await api('update')).status, 200, 'a second click changes nothing');
  assert.equal((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth })).status, 409);
  fs.rmSync(updating);

  await api('state');
  assert.equal((await fetch(`${base}/shutdown`, { method: 'POST', headers: auth })).status, 200);
  await until(() => shutdown === 1);
  delete process.env.WEB_IMAGE_OUTPUT_DIR;
});
