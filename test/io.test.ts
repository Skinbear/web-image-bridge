import './setup.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { describeError } from '../src/errors.js';
import { selectorGroups, selectorsFor } from '../src/providers/config.js';
import { displayEndpoint } from '../src/browser/session.js';
import { neverSignedIn } from '../src/browser/profiles.js';
import { normalizeOptions } from '../src/runner.js';
import { detectImageExt, imageMarkdown, ImageSaver, imageSize, sanitizeBaseName } from '../src/utils/image.js';
import { InvalidInputError } from '../src/utils/input.js';
import { readJson, writeJsonAtomic } from '../src/utils/json.js';
import { readSettings, saveSettings } from '../src/utils/settings.js';
import { replacedBy, VERSION } from '../src/utils/version.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-io-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function png(byte = 0) {
  const bytes = Buffer.alloc(4096, byte);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes);
  bytes.writeUInt32BE(1024, 16);
  bytes.writeUInt32BE(768, 20);
  return bytes;
}

test('a running process notices that an update has replaced it, and nothing else', (t) => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(replacedBy(), undefined);
  let onDisk = '{"version": "99.0.0"}';
  const read = t.mock.method(fs, 'readFileSync', () => onDisk);
  assert.equal(replacedBy(), '99.0.0');
  onDisk = ''; // in the middle of the update
  assert.equal(replacedBy(), undefined);
  read.mock.restore();
});

test('saving never replaces another task’s image and metadata follows successful, distinct writes', () => {
  const a = new ImageSaver(dir, 'chatgpt', 'test', 'name.jpg');
  const b = new ImageSaver(dir, 'gemini', 'test', 'name.png');
  const saved = a.save(png())!;
  assert.equal(saved, path.join(dir, 'name.png'));
  assert.equal(b.save(png(1)), path.join(dir, 'name-1.png'));
  assert.equal(a.save(png()), null);
  assert.deepEqual(a.saved, [{ path: saved, width: 1024, height: 768, bytes: 4096 }]);
  assert.equal(a.save(png(2)), path.join(dir, 'name_2.png'));
  assert.deepEqual(fs.readFileSync(saved), png());
});

test('a failed write can be retried without marking the bytes as saved', () => {
  const folder = path.join(dir, 'retry');
  const saver = new ImageSaver(folder, 'gemini', 'test', 'ok');
  fs.rmdirSync(folder);
  assert.throws(() => saver.save(png()), /ENOENT/);
  fs.mkdirSync(folder);
  assert.equal(saver.save(png()), path.join(folder, 'ok.png'));
  assert.equal(saver.saved.length, 1);
});

test('reserved names, invalid signatures and incomplete headers', () => {
  assert.equal(sanitizeBaseName('CON.txt.png'), '_CON.txt');
  assert.equal(sanitizeBaseName('..LPT1.jpg'), '_LPT1');
  assert.equal(sanitizeBaseName('test...'), 'test');
  assert.equal(sanitizeBaseName('a'.repeat(79) + '🌷'), 'a'.repeat(79));
  assert.equal(detectImageExt(Buffer.from('GIF is merely text')), null);
  assert.equal(detectImageExt(Buffer.from('0000ftypheic')), 'heic');
  assert.equal(detectImageExt(Buffer.from('0000ftypavif')), 'avif');
  assert.equal(imageSize(png().subarray(0, 18)), null);
});

test('Markdown for a saved image points at the file, whatever is in its name', () => {
  for (const name of ['a.png', '_my cat (2).png', '100%25 #1.png', '橘猫 & co.png']) {
    const file = path.join(dir, name);
    const address = /^!\[一只 猫\]\(<([^<>\n]+)>\)$/.exec(imageMarkdown(file, ' 一只\n[猫] '))?.[1];
    assert.ok(address && !address.includes('#'), name);
    // DeepSeek Harness cuts at "#" and then decodes. "/D:/…" would be a different, missing file.
    assert.equal(path.normalize(decodeURIComponent(address)), file);
    if (path.sep === '\\') assert.match(address, /^[A-Za-z]:\/[^\\]+$/);
  }
  assert.match(imageMarkdown(path.join(dir, 'cover.png'), '**'), /^!\[cover\]/);
  assert.equal(imageMarkdown(path.join(dir, 'a.png'), '😀'.repeat(60)).split(']')[0], '![' + '😀'.repeat(40));
});

test('CLI and MCP share input checks before launching the browser', () => {
  const base = { prompt: ' a cat ', outputDir: dir };
  const note = path.join(dir, 'text.png');
  const ref = path.join(dir, 'small.png');
  fs.writeFileSync(note, 'not an image', 'utf-8');
  fs.writeFileSync(ref, png().subarray(0, 512));
  for (const invalid of [
    { prompt: '  ' }, { aspectRatio: '0:3' }, { aspectRatio: '1:0' }, { aspectRatio: '16/9' },
    { timeoutMs: Infinity }, { timeoutMs: NaN }, { timeoutMs: 0 }, { timeoutMs: 1.5 },
    { referenceImages: [ref, note] }, { referenceImages: [dir] }, { referenceImages: [path.join(dir, 'missing')] },
    { outputDir: note }, { outputDir: path.join(note, 'nested') },
  ]) {
    assert.throws(() => normalizeOptions({ ...base, ...invalid }), (e) =>
      e instanceof InvalidInputError && describeError(e).code === 'INVALID_INPUT');
  }
  const opts = normalizeOptions({ ...base, aspectRatio: '16:9', referenceImages: [ref] });
  assert.equal(opts.timeoutMs, undefined, 'provider generateMs controls the default');
  assert.equal(opts.prompt, 'a cat');
  assert.deepEqual(opts.referenceImages, [ref]);
  assert.equal(normalizeOptions({ ...base, timeoutMs: 123456 }).timeoutMs, 123456);
});

test('concurrent config changes preserve unrelated keys and refuse to overwrite damaged settings', async () => {
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, '\uFEFF{"unknown":42}', 'utf-8');
  await Promise.all([saveSettings({ promptPolish: true }, file), saveSettings({ preferredProvider: 'gemini' }, file)]);
  assert.deepEqual(readJson(file), { unknown: 42, promptPolish: true, preferredProvider: 'gemini' });
  for (const text of ['{', '[]', 'null']) {
    fs.writeFileSync(file, text, 'utf-8');
    assert.deepEqual(readSettings(file), {});
    await assert.rejects(saveSettings({ promptPolish: false }, file), InvalidInputError);
    assert.equal(fs.readFileSync(file, 'utf-8'), text);
  }
});

test('a file can be replaced while other processes read it, and they never see half of it', { timeout: 60_000 }, async () => {
  const file = path.join(dir, 'shared.json');
  writeJsonAtomic(file, { n: 0 });
  // Its timer ends in step with those of all other processes, so without a pause of its own the writer meets it every time.
  const script = "const fs = require('fs'); console.log('go'); setInterval(() => JSON.parse(fs.readFileSync(process.argv[1], 'utf-8')), 5);";
  const readers = [1, 2].map(() => spawn(process.execPath, ['-e', script, file], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }));
  await Promise.all(readers.map((r) => once(r.stdout, 'data')));
  try {
    for (let n = 1; n <= 40; n++) {
      writeJsonAtomic(file, { n, text: 'x'.repeat(2000) }, undefined, n % 2 === 0);
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(readers.map((r) => r.exitCode), [null, null], 'both could read it all the time');
  } finally {
    for (const reader of readers) reader.kill();
  }
  assert.equal((readJson(file) as { n: number }).n, 40);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('shared.json')), ['shared.json']);
});

test('an asynchronous log-file open error never crashes a task or writes to stdout', () => {
  const script = [
    "import os from 'node:os'; import fs from 'node:fs'; import path from 'node:path';",
    'os.homedir = () => process.argv[1];',
    "const { APP_HOME, createLogger } = await import('./src/utils/logger.ts');",
    "fs.mkdirSync(path.join(APP_HOME, 'logs', new Date().toISOString().slice(0, 10) + '.log'), { recursive: true });",
    "createLogger('test').error('still works');",
  ].join('\n');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir], { encoding: 'utf-8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /still works/);
});

test('reports hide proxy credentials, endpoint paths and debugger tokens', () => {
  assert.equal(displayEndpoint('wss://user:secret@localhost:9000/private?token=123'), 'wss://localhost:9000');
  assert.equal(displayEndpoint('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(displayEndpoint('secret'), '(configured)');
});

/** `codes`: how the window of each platform ends, in the order in which they open. */
function mockLogin(home: string, provider: string, ...codes: number[]) {
  const script = [
    "import os from 'node:os'; import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module'; import { EventEmitter } from 'node:events';",
    'const home = process.argv[1]; os.homedir = () => home;',
    "const [provider, codes] = process.argv.slice(2); const ends = codes.split(',').map(Number);",
    "process.argv = [process.execPath, 'cli', 'login', ...(provider === 'flow' ? [provider] : ['-P', provider])];",
    'const spawn = cp.spawn;',
    'cp.spawn = (cmd, args, options) => {',
    '  if (cmd !== process.env.BROWSER_PATH) return spawn(cmd, args, options);',
    '  const child = new EventEmitter();',
    "  const now = Date.now; Date.now = () => now() + 5000;",
    "  setImmediate(() => child.emit('exit', ends.shift()));",
    '  return child;',
    '};',
    'syncBuiltinESMExports();',
    "await import('./src/cli.ts');",
  ].join('\n');
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, home, provider, codes.join()], {
    encoding: 'utf-8', timeout: 10_000, windowsHide: true,
    env: { ...process.env, BROWSER_CDP_URL: '', BROWSER_PATH: path.resolve('package.json') },
  });
}

test('each platform is signed in to in a browser of its own, one window after the other', () => {
  const profiles = (home: string) => fs.readdirSync(path.join(home, '.web-image-bridge', 'profiles')).sort();
  const muse = (home: string) => !neverSignedIn('muse', path.join(home, '.web-image-bridge', 'profiles', 'custom-muse'), selectorsFor('muse').url);
  const failed = path.join(dir, 'failed');
  const child = mockLogin(failed, 'muse', 1);
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /browser exited early/);
  assert.doesNotMatch(child.stdout, /Session saved/);
  assert.equal(muse(failed), false);
  // Nobody else's profile is touched. ChatGPT has the one that all shared up to 0.9.
  for (const [provider, profile] of [['chatgpt', 'custom'], ['gemini', 'custom-gemini'], ['muse', 'custom-muse']]) {
    const home = path.join(dir, provider);
    const result = mockLogin(home, provider, 0);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Session saved.*-P /);
    assert.deepEqual(profiles(home), [profile]);
    assert.equal(muse(home), provider === 'muse');
  }
  // Flow: what to look after in its window, and how to see that it works.
  const flow = mockLogin(path.join(dir, 'flow'), 'flow', 0);
  assert.equal(flow.status, 0, flow.stderr);
  assert.match(flow.stdout, /Google 账号[\s\S]*剩余积分[\s\S]*web-image-bridge[\s\S]*关掉 Agent[\s\S]*Session saved[\s\S]*status --check -P flow/);
  assert.deepEqual(profiles(path.join(dir, 'flow')), ['custom-flow']);
  const home = path.join(dir, 'muse');
  const all = mockLogin(home, 'all', 0, 1, 0, 0);
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual([...all.stdout.matchAll(/^Profile: .*[\\/](.+)$/gm)].map((m) => m[1]), ['custom', 'custom-gemini', 'custom-flow', 'custom-muse']);
  assert.match(all.stdout, /Flow and Muse are optional.*take credits[\s\S]*Skipped Gemini[\s\S]*Session saved/);
  assert.equal(mockLogin(home, 'all', 1, 1, 1, 1).status, 1, 'nothing was signed in to');
  assert.equal(muse(home), true, 'and nothing is forgotten either');
  assert.equal(describeError(new Error('Timed out waiting for lock: browser-custom-gemini.launch.lock')).code, 'BROWSER_BUSY');
});

test('inspect covers nested controls and excludes regexes and strategy names', () => {
  const groups = new Map(selectorGroups(selectorsFor('gemini')));
  for (const name of ['downloadSteps[0]', 'downloadSteps[1]', 'uploadSteps[0]', 'aspectRatioControl.openButton', 'modeSwitch.openButton']) {
    assert.ok(groups.has(name), name);
  }
  for (const name of ['captchaTitlePatterns', 'quotaExceededTexts', 'uploadStrategy', 'fullSizeUrlRewrite']) assert.ok(!groups.has(name));
});

test('custom selectors support a single provider and report invalid fields by path', () => {
  const defaults = selectorsFor('chatgpt');
  const gemini = selectorsFor('gemini');
  try {
    const file = path.join(dir, 'custom.json');
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ chatgpt: { ...defaults, timeouts: { ...defaults.timeouts, generateMs: 32100 } } }), 'utf-8');
    process.env.WIB_SELECTORS = file;
    assert.equal(selectorsFor('chatgpt').timeouts.generateMs, 32100);
    assert.throws(() => selectorsFor('gemini'), /gemini/);
    assert.equal(selectorsFor('muse').url, 'https://muse.ai/thread/new', 'a file from before Muse');
    process.env.WIB_SELECTORS = path.join(dir, 'before-videos.json');
    const { video, ...pictures } = gemini;
    fs.writeFileSync(process.env.WIB_SELECTORS, JSON.stringify({ gemini: { ...pictures, url: 'https://own.example/' } }), 'utf-8');
    assert.equal(selectorsFor('gemini').url, 'https://own.example/');
    assert.deepEqual(selectorsFor('gemini').video, video, 'a file from before the videos of Gemini');
    process.env.WIB_SELECTORS = path.join(dir, 'own-videos.json');
    fs.writeFileSync(process.env.WIB_SELECTORS, JSON.stringify({ gemini: { ...gemini, video: { ...video, generatedVideo: ['video.own'] } } }), 'utf-8');
    assert.deepEqual(selectorsFor('gemini').video?.generatedVideo, ['video.own']);
    for (const [key, patch, error] of [
      ['regex', { quotaExceededTexts: ['['] }, /chatgpt\.quotaExceededTexts\.0/],
      ['timing', { timeouts: { ...defaults.timeouts, pollMs: 0 } }, /chatgpt\.timeouts\.pollMs/],
      ['prompt', { promptInput: [] }, /chatgpt\.promptInput/],
    ] as const) {
      process.env.WIB_SELECTORS = path.join(dir, key + '.json');
      fs.writeFileSync(process.env.WIB_SELECTORS, JSON.stringify({ chatgpt: { ...defaults, ...patch } }), 'utf-8');
      assert.throws(() => selectorsFor('chatgpt'), error);
    }
  } finally {
    delete process.env.WIB_SELECTORS;
  }
});
