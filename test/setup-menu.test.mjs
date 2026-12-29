import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceToRecycle, stampRelease } from '../scripts/lib/source.mjs';

// Run the real menu against a disposable installation, fake CLI and isolated client directories.
function fixture(t, loginOk = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wib menu-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const home = path.join(root, 'home');
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
    WIB_DESKTOP: path.join(home, 'Desktop'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    PATH: root, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    WIB_TEST_NODE: process.execPath,
  };
  for (const parts of [['scripts', 'setup.mjs'], ['scripts', 'lib'], ['templates', 'SKILL.md']]) {
    fs.cpSync(path.join(project, ...parts), path.join(root, ...parts), { recursive: true });
  }
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module","dependencies":{}}', 'utf-8');
  fs.writeFileSync(path.join(root, 'dist', 'mcp-server.js'), '', 'utf-8');
  fs.writeFileSync(path.join(root, 'dist', 'cli.js'), `
    import fs from 'node:fs';
    const out = (data) => process.stdout.write(JSON.stringify(data));
    const args = process.argv.slice(2);
    fs.appendFileSync('commands.log', JSON.stringify(args) + '\\n', 'utf-8');
    if (args[0] !== 'status') process.exitCode = args[0] === 'stop' || (${loginOk} && ['login', 'config'].includes(args[0])) ? 0 : 1;
    else out({ login: { chatgpt: 'logged_in', gemini: '${loginOk ? 'logged_in' : 'logged_out'}', flow: args.includes('flow') ? 'logged_in' : 'logged_out', muse: args.includes('muse') ? 'logged_in' : 'logged_out' }, browser: { label: 'Test Browser' }, outputDir: 'Test Output', videoProviders: ['flow', 'gemini'], flow: { maxCreditsPerCall: 30, credits: { amount: 1234 } } });
  `, 'utf-8');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'setup.mjs'), ...args], {
      cwd: root, env, encoding: 'utf-8', input: '', timeout: 30000, windowsHide: true,
    });
    assert.ifError(result.error);
    return result;
  };
  function mockCommand(name, code) {
    fs.writeFileSync(path.join(root, `${name}.mjs`), code, 'utf-8');
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(root, `${name}.cmd`), `@"%WIB_TEST_NODE%" ${name}.mjs %*\r\n`, 'utf-8');
    } else {
      fs.writeFileSync(path.join(root, name), `#!/bin/sh\nexec "$WIB_TEST_NODE" ${name}.mjs "$@"\n`, { encoding: 'utf-8', mode: 0o700 });
    }
  }
  /** Dependencies that count as installed, and an npm that "compiles" what build-mode says. */
  function mockBuild(mode) {
    const modules = path.join(root, 'node_modules');
    fs.mkdirSync(path.join(modules, 'typescript'), { recursive: true });
    fs.writeFileSync(path.join(modules, 'typescript', 'package.json'), '{}', 'utf-8');
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}', 'utf-8');
    fs.writeFileSync(path.join(modules, '.wib-lock-hash'), createHash('sha256').update('{}').digest('hex'), 'utf-8');
    fs.writeFileSync(path.join(root, 'build-mode'), mode, 'utf-8');
    mockCommand('npm', `
      import fs from 'node:fs';
      import path from 'node:path';
      const args = process.argv.slice(2);
      if (args.slice(0, -1).join(' ') !== 'run --silent build -- --outDir') throw new Error('unexpected npm command');
      const stage = args.at(-1);
      fs.copyFileSync(path.join('dist', 'cli.js'), path.join(stage, 'cli.js'));
      for (const item of ['sidebar-server.js', 'ui']) {
        const file = path.join('dist', item);
        if (fs.existsSync(file)) fs.cpSync(file, path.join(stage, item), { recursive: true });
      }
      const mode = fs.readFileSync('build-mode', 'utf-8');
      if (mode === 'fail') process.exitCode = 1;
      if (mode === 'ok') fs.writeFileSync(path.join(stage, 'mcp-server.js'), 'new', 'utf-8');
    `);
  }
  return { root, home, env, run, mockCommand, mockBuild };
}

test('setup: one CLI call supplies status, failed commands return nonzero', (t) => {
  const { root, run } = fixture(t);
  const status = run('status');
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /已登录[\s\S]*未登录[\s\S]*Test Browser[\s\S]*Test Output/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'commands.log'), 'utf-8')), ['status', '--check', '--json']);
  assert.equal(run('polish', '--polish', 'on').status, 1);
  assert.equal(run('studio').status, 1);
  assert.match(fs.readFileSync(path.join(root, 'commands.log'), 'utf-8'), /\["studio"\]\n$/);
  assert.equal(run('connect', '--connect', 'dsh').status, 1);
  assert.equal(run('connect', '--connect', 'none').status, 0);
});

test('setup: after a single-platform login only that platform is probed and displayed', (t) => {
  const { root, run } = fixture(t, true);
  const commands = () => fs.readFileSync(path.join(root, 'commands.log'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
  for (const platform of ['chatgpt', 'gemini', 'flow', 'muse', 'all']) {
    const result = run('login', '--login', platform);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(commands().at(-1), ['status', '--check', '--json', ...(platform === 'all' ? [] : ['-P', platform])]);
    assert.equal(result.stdout.match(/已登录/g)?.length, platform === 'all' ? 2 : 1);
    // Flow and Muse are extras: signed out, they are no failure.
    assert.equal(result.stdout.match(/(Flow|Muse) +未登录（可选/g)?.length, platform === 'all' ? 2 : undefined);
    assert.equal(/剩余 1234 积分/.test(result.stdout), platform === 'flow');
  }
});

test('setup: with all platforms, one that the user skips is no failure', (t) => {
  const { root, run } = fixture(t, true);
  const cli = path.join(root, 'dist', 'cli.js');
  fs.writeFileSync(cli, fs.readFileSync(cli, 'utf-8').replace("gemini: 'logged_in'", "gemini: 'logged_out'"), 'utf-8');
  const all = run('login', '--login', 'all');
  assert.equal(all.status, 0, all.stderr + all.stdout);
  assert.match(all.stdout, /依次打开[\s\S]*登录成功[\s\S]*Gemini 还没有登录，需要时/);
  const one = run('login', '--login', 'gemini');
  assert.equal(one.status, 1);
  assert.match(one.stdout + one.stderr, /Gemini 还没有登录成功/);
});

test('setup: a login to Flow or Muse becomes the first choice for pictures only when it is the first login of all', (t) => {
  const { root, home, run } = fixture(t, true);
  const saved = () => fs.readFileSync(path.join(root, 'commands.log'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line)).filter(([name]) => name === 'config').map((c) => c.at(-1));
  assert.equal(run('login', '--login', 'muse').status, 0);
  assert.deepEqual(saved(), ['muse']);
  fs.mkdirSync(path.join(home, '.web-image-bridge', 'profiles', 'edge'), { recursive: true });
  for (const extra of ['muse', 'flow']) assert.equal(run('login', '--login', extra).status, 0);
  assert.deepEqual(saved(), ['muse']);
  assert.equal(run('login', '--login', 'gemini').status, 0);
  assert.deepEqual(saved(), ['muse', 'gemini']);
});

test('setup: a video that takes credits is only made after a yes, one that takes none at once', (t) => {
  const { root, run } = fixture(t);
  const commands = () => fs.readFileSync(path.join(root, 'commands.log'), 'utf-8').trim().split('\n').map((line) => JSON.parse(line)[0]);
  // Nobody answers.
  assert.match(run('video').stdout, /会用掉账号里的积分（最多 30，上次查到还剩 1234）。继续吗？/);
  assert.deepEqual(commands(), ['status']);
  const cli = path.join(root, 'dist', 'cli.js');
  fs.writeFileSync(cli, fs.readFileSync(cli, 'utf-8').replace("['flow', 'gemini']", "['gemini']"), 'utf-8');
  const free = run('video').stdout;
  assert.doesNotMatch(free, /积分/);
  assert.match(free, /想看什么样的视频/);
});

test('setup: the menu shows the default channel for pictures and the one for videos', (t) => {
  const { home, run, mockBuild } = fixture(t);
  mockBuild('ok');
  const data = path.join(home, '.web-image-bridge');
  fs.mkdirSync(path.join(data, 'studio'), { recursive: true });
  // Checked a moment ago: the menu does not ask GitHub.
  fs.writeFileSync(path.join(data, 'studio', 'update.json'), JSON.stringify({ checkedAt: Date.now() }), 'utf-8');
  assert.match(run().stdout, /图片默认渠道 自动（ChatGPT 优先）\n +视频默认渠道 自动\n/);
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ preferredProvider: 'gemini', preferredVideoProvider: 'muse' }), 'utf-8');
  assert.match(run().stdout, /图片默认渠道 Gemini\n +视频默认渠道 Muse\n/);
});

test('setup: validate all selected clients before writing and connect each once', (t) => {
  const { home, run } = fixture(t);
  const dsh = path.join(home, '.dsh');
  fs.mkdirSync(dsh);
  assert.equal(run('connect', '--connect', 'dsh,constructor').status, 1);
  assert.deepEqual(fs.readdirSync(dsh), []);
  const result = run('connect', '--connect', 'dsh,dsh');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(/已接入 DeepSeek Harness/g)?.length, 1);
  assert.ok(fs.existsSync(path.join(dsh, 'skills', 'web-image-bridge', 'SKILL.md')));
});

/** DeepSeek Harness as its installer leaves it: with a profile, and without "dsh" on the PATH. Its command is a fake. */
function harness({ root, home, mockCommand }) {
  mockCommand('dsh', `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.appendFileSync('dsh.log', JSON.stringify(args) + '\\n', 'utf-8');
    if (fs.existsSync('dsh-fails')) { console.error('no space left'); process.exit(1); }
    const profile = path.join(process.env.USERPROFILE, '.dsh', 'profiles', args[2]);
    const file = path.join(profile, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const name = 'dsh-web-image-bridge';
    const known = manifest.dependencies?.[name];
    const bundles = manifest.dsh.profile.bundles;
    if (args[3] === 'add') {
      manifest.dependencies = { ...manifest.dependencies, [name]: 'link:' + args[4] };
      // Like the real one: a plugin that it knows already is not switched on again.
      if (!known) bundles.push(name);
      const link = path.join(profile, 'node_modules', name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.rmSync(link, { force: true });
      fs.symlinkSync(args[4], link, 'junction');
    } else {
      delete manifest.dependencies[name];
      manifest.dsh.profile.bundles = bundles.filter((b) => b !== name);
      // Like the real one: the link stays.
    }
    fs.writeFileSync(file, JSON.stringify(manifest), 'utf-8');
  `);
  if (process.platform === 'win32') {
    const bin = path.join(home, 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.renameSync(path.join(root, 'dsh.cmd'), path.join(bin, 'dsh.cmd'));
    mockCommand('where', 'process.exitCode = 1;');
  }
  const plugin = path.join(root, 'dsh-plugin');
  fs.mkdirSync(plugin);
  const dsh = path.join(home, '.dsh');
  const official = { name: 'profile', dependencies: { other: '1.0.0' }, dsh: { profile: { bundles: ['@deepseek-ai/official', 'other'] } } };
  const profile = (name) => path.join(dsh, 'profiles', name);
  // "acp" has no window: it must stay as it is.
  for (const name of ['desktop', 'acp']) {
    fs.mkdirSync(profile(name), { recursive: true });
    fs.writeFileSync(path.join(profile(name), 'package.json'), JSON.stringify(official), 'utf-8');
  }
  return {
    plugin, dsh, official,
    link: path.join(profile('desktop'), 'node_modules', 'dsh-web-image-bridge'),
    manifest: (name = 'desktop') => JSON.parse(fs.readFileSync(path.join(profile(name), 'package.json'), 'utf-8')),
    write: (value) => fs.writeFileSync(path.join(profile('desktop'), 'package.json'), JSON.stringify(value), 'utf-8'),
    patch: () => fs.readFileSync(path.join(dsh, 'cordis.patch.yml'), 'utf-8'),
    calls: () => (fs.existsSync(path.join(root, 'dsh.log')) ? fs.readFileSync(path.join(root, 'dsh.log'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l).slice(3)) : []),
  };
}
const active = (manifest) => manifest.dsh.profile.bundles.includes('dsh-web-image-bridge') && !!manifest.dependencies['dsh-web-image-bridge'];

test('setup: DeepSeek Harness gets the sidebar plugin without its command on the PATH, and loses it again', (t) => {
  const fx = fixture(t);
  const { plugin, official, link, manifest, patch, calls } = harness(fx);
  const added = fx.run('connect', '--connect', 'dsh');
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.match(added.stdout, /左侧栏会出现「生图工作室」/);
  assert.doesNotMatch(added.stdout, /添加插件/);
  assert.deepEqual(calls(), [['add', plugin]]);
  assert.ok(active(manifest()));
  assert.equal(fs.realpathSync(link), fs.realpathSync(plugin));

  // Once more: nothing to do.
  assert.equal(fx.run('connect', '--connect', 'dsh').status, 0);
  assert.equal(calls().length, 1);

  const removed = fx.run('uninstall', '--yes');
  assert.match(removed.stdout, /已从 DeepSeek Harness 移除/);
  assert.deepEqual(calls().slice(1), [['remove', 'dsh-web-image-bridge']]);
  assert.doesNotMatch(patch(), /web-image-bridge/);
  assert.deepEqual(manifest(), official);
  assert.deepEqual(manifest('acp'), official);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
});

test('setup: a sidebar plugin that is switched off, or points to a removed folder, is repaired', (t) => {
  const fx = fixture(t);
  const { plugin, official, link, manifest, write, calls } = harness(fx);
  write({ ...official, dependencies: { ...official.dependencies, 'dsh-web-image-bridge': 'link:' + plugin } });
  assert.equal(fx.run('connect', '--connect', 'dsh').status, 0);
  assert.deepEqual(calls(), [['remove', 'dsh-web-image-bridge'], ['add', plugin]]);
  assert.ok(active(manifest()));

  fs.unlinkSync(link);
  fs.symlinkSync(path.join(fx.root, 'nowhere'), link, 'junction');
  assert.equal(fx.run('connect', '--connect', 'dsh').status, 0);
  assert.equal(fs.realpathSync(link), fs.realpathSync(plugin));
});

test('setup: the sidebar plugin is installed even if the command of DeepSeek Harness fails', (t) => {
  const fx = fixture(t);
  const { plugin, official, link, manifest, write, patch } = harness(fx);
  fs.writeFileSync(path.join(fx.root, 'dsh-fails'), '', 'utf-8');
  const added = fx.run('connect', '--connect', 'dsh');
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.ok(active(manifest()));
  assert.equal(manifest().dependencies.other, '1.0.0');
  assert.equal(fs.realpathSync(link), fs.realpathSync(plugin));
  assert.equal(fx.run('uninstall', '--yes', '--keep-data').status, 0);
  assert.deepEqual(manifest(), official);

  // A file that is not understood stays as it is. The tools for the chat are connected all the same.
  fs.mkdirSync(path.join(fx.root, 'dist'), { recursive: true });
  for (const name of ['cli.js', 'mcp-server.js']) fs.writeFileSync(path.join(fx.root, 'dist', name), '', 'utf-8');
  write({ dsh: 'new layout' });
  const failed = fx.run('connect', '--connect', 'dsh');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /no space left[\s\S]*侧栏插件没有装上/);
  assert.ok(failed.stdout.includes(plugin));
  assert.deepEqual(manifest(), { dsh: 'new layout' });
  assert.match(patch(), /serverName: web-image-bridge/);
});

test('setup: install connects every client before the login, without a question, and can be repeated', (t) => {
  const fx = fixture(t);
  const { manifest } = harness(fx);
  fx.mockBuild('ok');
  const { claude } = clientPaths(fx.home);
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  // There is no answer to any question: the login is given up.
  for (let i = 0; i < 2; i++) {
    const result = fx.run('install', '--no-shortcut');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /已接入 Claude 桌面版[\s\S]*已接入 DeepSeek Harness[\s\S]*4\/4 登录账号[\s\S]*还没有登录/);
    assert.doesNotMatch(result.stdout, /\[Y\/n\]|\[y\/N\]/);
    assert.ok(JSON.parse(fs.readFileSync(claude, 'utf-8')).mcpServers['web-image-bridge']);
    assert.ok(active(manifest()));
  }
});

test('setup: uninstall removes the data, the logs of Claude and the copy that the old command made', { skip: process.platform !== 'win32' }, (t) => {
  const { root, home, run } = fixture(t);
  const data = path.join(home, '.web-image-bridge');
  const logs = path.join(home, 'Roaming', 'Claude', 'logs');
  const stray = path.join(home, '$HOME', 'web-image-bridge;');
  const fill = () => {
    seed(path.join(data, 'settings.json'), '{"promptPolish":true}');
    for (const name of ['mcp-server-web-image-bridge.log', 'mcp-server-other.log', 'main.log']) seed(path.join(logs, name), 'log');
    seed(path.join(stray, 'notes.txt'), 'mine');
  };
  fill();
  const kept = run('uninstall', '--yes', '--keep-data');
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.ok(fs.existsSync(path.join(data, 'settings.json')));
  assert.deepEqual(fs.readdirSync(logs).sort(), ['main.log', 'mcp-server-other.log']);
  // Not the program as it was published: the user is told, nothing is deleted.
  assert.ok(kept.stdout.includes(stray));
  assert.equal(fs.readFileSync(path.join(stray, 'notes.txt'), 'utf-8'), 'mine');
  fill();
  const removed = run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.equal(fs.existsSync(data), false);
  assert.ok(fs.existsSync(root));
});

test('setup: Claude Desktop is connected in every folder it may read', { skip: process.platform !== 'win32' }, (t) => {
  const { root, home, run } = fixture(t);
  const files = [['Local', 'Claude-Data', 'claude_abc'], ['Roaming', 'Claude'], ['Local', 'Packages', 'Claude_abc', 'LocalCache', 'Roaming', 'Claude']]
    .map((parts) => path.join(home, ...parts, 'claude_desktop_config.json'));
  for (const file of files) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(files[0], '{"preferences":{"theme":"dark"}}', 'utf-8');
  const connected = run('connect', '--connect', 'claude');
  assert.equal(connected.status, 0, connected.stdout + connected.stderr);
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf-8'));
  for (const file of files) assert.deepEqual(read(file).mcpServers['web-image-bridge'].args, [path.join(root, 'dist', 'mcp-server.js')]);
  assert.deepEqual(read(files[0]).preferences, { theme: 'dark' });
  assert.equal(fs.readFileSync(files[0] + '.wib-backup', 'utf-8'), '{"preferences":{"theme":"dark"}}');
});

test('setup: reconnecting Claude Code preserves env even if the external command would fail', (t) => {
  const { root, home, run, mockCommand } = fixture(t);
  mockCommand('claude', 'process.exitCode = 1;');
  if (process.platform === 'win32') mockCommand('where', 'process.exitCode = 0;');
  const file = path.join(home, '.claude.json');
  const entry = { type: 'stdio', command: 'node', args: ['old.js'], env: { ENABLED: '1' } };
  const original = JSON.stringify({ mcpServers: { 'web-image-bridge': entry }, theme: 'dark' });
  fs.writeFileSync(file, original, 'utf-8');
  const result = run('connect', '--connect', 'claude-code');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf-8'));
  assert.equal(cfg.theme, 'dark');
  assert.deepEqual(cfg.mcpServers['web-image-bridge'], { ...entry, command: process.execPath, args: [path.join(root, 'dist', 'mcp-server.js')] });
  assert.equal(fs.readFileSync(`${file}.wib-backup`, 'utf-8'), original);
});

test('setup: first Claude Code connection passes both paths intact to the native CLI', (t) => {
  const { root, run, mockCommand } = fixture(t);
  mockCommand('claude', "import fs from 'node:fs'; fs.writeFileSync('claude-args.json', JSON.stringify(process.argv.slice(2)), 'utf-8');");
  if (process.platform === 'win32') mockCommand('where', 'process.exitCode = 0;');
  const result = run('connect', '--connect', 'claude-code');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'claude-args.json'), 'utf-8')), [
    'mcp', 'add', '--scope', 'user', 'web-image-bridge', '--', process.execPath, path.join(root, 'dist', 'mcp-server.js'),
  ]);
});

function clientPaths(home) {
  const desktop = process.platform === 'win32' ? path.join(home, 'Roaming', 'Claude')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude') : path.join(home, '.config', 'Claude');
  return {
    claude: path.join(desktop, 'claude_desktop_config.json'),
    code: path.join(home, '.claude.json'),
    codeSkill: path.join(home, '.claude', 'skills', 'web-image-bridge', 'SKILL.md'),
    dsh: path.join(home, '.dsh', 'cordis.patch.yml'),
    dshSkill: path.join(home, '.dsh', 'skills', 'web-image-bridge', 'SKILL.md'),
  };
}

function seed(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf-8');
}

const oldSkill = '---\nname: web-image-bridge\n---\nprevious version\n';

test('setup: Windows launcher returns the right status even after its folder moves', { skip: process.platform !== 'win32' }, (t) => {
  const { root, env } = fixture(t);
  const copy = path.join(root, 'installation copy');
  seed(path.join(copy, 'scripts', 'setup.mjs'), `
    import fs from 'node:fs';
    import { fileURLToPath } from 'node:url';
    import path from 'node:path';
    const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    if (process.argv[2] === 'uninstall') fs.renameSync(dir, dir + '.moved');
    else if (process.argv[2] !== 'status') process.exitCode = 1;
  `);
  const bat = fileURLToPath(new URL('../install.bat', import.meta.url));
  fs.copyFileSync(bat, path.join(copy, 'install.bat'));
  env.PATH = [path.dirname(process.execPath), path.join(env.SystemRoot, 'System32')].join(path.delimiter);
  for (const [command, expected] of [['status', 0], ['bad-command', 1], ['uninstall', 0]]) {
    const result = spawnSync(env.ComSpec, ['/d', '/c', 'install.bat', command], {
      cwd: copy, env, encoding: 'utf-8', windowsHide: true, input: '', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, command + result.stdout + result.stderr);
    assert.equal(result.stderr, '');
  }
  assert.ok(fs.existsSync(copy + '.moved'));
});

const hasGit = () => spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

/** Stands in for the repository on GitHub. Its install.bat only says that it was started. */
function madeUpRepo(root) {
  const origin = path.join(root, 'origin');
  return {
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file:///${origin.replaceAll('\\', '/')}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/Skinbear/web-image-bridge.git' },
    release(version) {
      seed(path.join(origin, 'install.bat'), `@echo installer ${version} got %*\r\n`);
      for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['commit', '-qm', version]]) {
        const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: origin, encoding: 'utf-8', windowsHide: true });
        assert.equal(r.status, 0, r.stderr);
      }
    },
  };
}

/** Not spawnSync: a server in this process may have to answer, and several can run at once. */
function runPowerShell(script, cwd, env) {
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    const out = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf-8').on('data', (s) => { out[name] += s; });
    child.on('error', reject).on('close', (status) => resolve({ ...out, status }));
  });
}

test('setup: the commands in the README install and update, from cmd.exe and from PowerShell', { skip: process.platform !== 'win32' }, async (t) => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf-8');
  const line = /^cmd \/c .+$/m.exec(readme)[0].trim();
  // PowerShell would replace these before cmd.exe sees the line.
  assert.doesNotMatch(line, /[$`]/);
  if (!hasGit()) return t.skip('no git');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wib readme-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = madeUpRepo(root);
  const env = { ...process.env, ...repo.env };
  const script = path.join(root, 'run.ps1');
  seed(script, line);

  // The short command: irm saves install.ps1 to a file, never runs it from memory (Windows Defender).
  const irm = /^irm .+$/m.exec(readme)[0].trim();
  const address = 'https://raw.githubusercontent.com/Skinbear/web-image-bridge/main/install.ps1';
  assert.ok(irm.startsWith(`irm ${address} -OutFile `), irm);
  const installer = fs.readFileSync(new URL('../install.ps1', import.meta.url));
  assert.equal(installer.subarray(0, 3).toString('hex'), 'efbbbf', 'Windows PowerShell 5.1 needs the BOM');
  let online = true;
  const server = http.createServer((req, res) => {
    res.writeHead(online ? 200 : 404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(online ? installer : '404: Not Found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const irmScript = path.join(root, 'irm.ps1');
  seed(irmScript, irm.replace(address, `http://127.0.0.1:${server.address().port}/install.ps1`));
  const irmRun = (home) => {
    const temp = path.join(home, 'AppData', 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    return runPowerShell(irmScript, root, { ...env, USERPROFILE: home, TEMP: temp, TMP: temp });
  };
  const shells = {
    cmd: (home) => spawnSync('cmd.exe', ['/q', '/d'], { cwd: root, env: { ...env, USERPROFILE: home }, input: line + '\r\n', encoding: 'utf-8', windowsHide: true }),
    powershell: (home) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd: root, env: { ...env, USERPROFILE: home }, encoding: 'utf-8', windowsHide: true }),
    irm: irmRun,
  };
  for (const version of ['one', 'two']) {
    repo.release(version);
    for (const [name, run] of Object.entries(shells)) {
      const home = path.join(root, `${name} user`);
      fs.mkdirSync(home, { recursive: true });
      const r = await run(home);
      assert.match(r.stdout, new RegExp(`installer ${version} got install`), name + r.stdout + r.stderr);
      assert.deepEqual(fs.readdirSync(home).filter((name) => name !== 'AppData'), ['web-image-bridge']);
    }
  }

  online = false;
  const home = path.join(root, 'offline user');
  const r = await irmRun(home);
  assert.doesNotMatch(r.stdout, /installer/, 'an error page must not be run');
  assert.equal(fs.existsSync(path.join(home, 'web-image-bridge')), false);
});

test('setup: install.ps1 without Git, over a folder that is there already, and inside an installation', { skip: process.platform !== 'win32' }, async (t) => {
  if (!hasGit()) return t.skip('no git');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wib ps1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = madeUpRepo(root);
  // Always a copy: next to scripts/setup.mjs it starts the installer of that folder, here the real one.
  const alone = path.join(root, 'install.ps1');
  fs.copyFileSync(new URL('../install.ps1', import.meta.url), alone);
  const system = path.join(process.env.SystemRoot, 'System32');
  const target = (name) => path.join(root, name, 'web-image-bridge');
  const run = async (name, { PATH = process.env.PATH, script = alone } = {}) => {
    const home = path.join(root, name);
    const local = path.join(home, 'AppData', 'Local');
    const temp = path.join(local, 'Temp');
    fs.mkdirSync(temp, { recursive: true });
    // Nothing of the real user: neither folders nor other variables.
    const r = await runPowerShell(script, root, {
      SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, PATH,
      HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: local, TEMP: temp, TMP: temp, ...repo.env,
    });
    return { ...r, all: `${name}: ${r.status}\n${r.stdout}${r.stderr}` };
  };
  // The Chinese of the messages depends on the code page, so only their other parts are compared.
  const failed = (r) => {
    assert.equal(r.status, 1, r.all);
    assert.match(r.stdout, /github\.com\/Skinbear\/web-image-bridge#/, r.all);
    assert.doesNotMatch(r.stdout, /installer/, r.all);
  };

  repo.release('one');
  seed(path.join(target('taken'), 'notes.txt'), 'mine');
  seed(path.join(target('zip'), 'install.bat'), '@echo installer zip got %*\r\n@exit /b 7\r\n');
  const tools = path.join(root, 'tools');
  seed(path.join(tools, 'winget.cmd'), '@echo %*>"%~dp0winget.log"\r\n');
  const copy = path.join(root, 'inside', 'my copy');
  seed(path.join(copy, 'scripts', 'setup.mjs'), '');
  seed(path.join(copy, 'install.bat'), '@echo installer inside got %*\r\n');
  fs.copyFileSync(alone, path.join(copy, 'install.ps1'));
  const [bare, winget, taken, zip, inside, fresh] = await Promise.all([
    run('bare', { PATH: system }),
    run('winget', { PATH: [tools, system].join(path.delimiter) }),
    run('taken'),
    run('zip'),
    run('inside', { PATH: system, script: path.join(copy, 'install.ps1') }),
    run('changed'),
  ]);

  // Neither Git nor winget.
  failed(bare);
  assert.equal(fs.existsSync(target('bare')), false);

  // Git comes from winget and is found without a new window: PATH is read from the registry again.
  assert.equal(fs.readFileSync(path.join(tools, 'winget.log'), 'utf-8').trim(), 'install --id Git.Git --exact --source winget');
  assert.match(winget.stdout, /installer one got install/, winget.all);
  assert.equal(winget.status, 0, winget.all);

  // A folder of the user's with the same name stays as it is.
  failed(taken);
  assert.deepEqual(fs.readdirSync(target('taken')), ['notes.txt']);

  // Installed from the ZIP: repaired in place. The exit code of the installer arrives.
  assert.match(zip.stdout, /installer zip got install/, zip.all);
  assert.equal(zip.status, 7, zip.all);
  assert.deepEqual(fs.readdirSync(target('zip')), ['install.bat']);

  // Started from an installation: that one, no second copy, and no Git needed.
  assert.match(inside.stdout, /installer inside got install/, inside.all);
  assert.equal(inside.status, 0, inside.all);
  assert.equal(fs.existsSync(target('inside')), false);

  // Own changes stop the update, not the installation, and are kept.
  assert.match(fresh.stdout, /installer one got install/, fresh.all);
  repo.release('two');
  const edited = '@echo installer edited got %*\r\n';
  seed(path.join(target('changed'), 'install.bat'), edited);
  const changed = await run('changed');
  assert.match(changed.stdout, /\[!\][^]*installer edited got install/, changed.all);
  assert.equal(changed.status, 0, changed.all);
  assert.equal(fs.readFileSync(path.join(target('changed'), 'install.bat'), 'utf-8'), edited);
});

test('setup: connecting backs up client files, uninstall removes only the bridge and its backups', (t) => {
  const { root, home, run } = fixture(t);
  const { claude, code, codeSkill, dsh, dshSkill } = clientPaths(home);
  const original = { preferences: { theme: 'dark' }, mcpServers: { other: { command: 'other' } } };
  const patch = '- insert:\n    - id: another-plugin\n';
  const files = [[claude, JSON.stringify(original)], [dsh, patch], [dshSkill, oldSkill]];
  for (const [file, text] of files) seed(file, text);
  const connected = run('connect', '--connect', 'claude,dsh');
  assert.equal(connected.status, 0, connected.stdout + connected.stderr);
  for (const [file, text] of files) assert.equal(fs.readFileSync(file + '.wib-backup', 'utf-8'), text);

  // The user changed a setting after setup. Restoring the backup would lose their change.
  const current = JSON.parse(fs.readFileSync(claude, 'utf-8'));
  current.preferences.theme = 'light';
  seed(claude, JSON.stringify(current));
  // Claude Code left its files behind but is no longer on the fixture's PATH.
  const bridge = { command: process.execPath, args: [path.join(root, 'dist', 'mcp-server.js')] };
  seed(code, JSON.stringify({ ...original, mcpServers: { ...original.mcpServers, 'web-image-bridge': bridge } }));
  seed(codeSkill, oldSkill);
  const removed = run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, 'utf-8')), { ...original, preferences: { theme: 'light' } });
  assert.deepEqual(JSON.parse(fs.readFileSync(code, 'utf-8')), original);
  assert.equal(fs.readFileSync(dsh, 'utf-8'), patch);
  for (const file of [claude, code, dsh, dshSkill, codeSkill]) assert.equal(fs.existsSync(file + '.wib-backup'), false, file);
  for (const file of [dshSkill, codeSkill]) assert.equal(fs.existsSync(path.dirname(file)), false, file);
});

test('setup: repeat uninstall can remove orphaned backups without touching other files', (t) => {
  const { root, home, run } = fixture(t);
  const first = run('uninstall', '--yes');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(fs.existsSync(path.join(root, 'dist')), false);

  // Simulate leftovers of an older uninstall, with no live configuration or SKILL.md.
  const paths = clientPaths(home);
  for (const file of Object.values(paths)) {
    const old = file.endsWith('SKILL.md') ? oldSkill : file === paths.dsh ? '[]\n' : '{}';
    seed(file + '.wib-backup', old);
  }
  const personal = path.join(path.dirname(paths.codeSkill), 'notes.md');
  const unrelated = path.join(path.dirname(paths.dsh), 'other.yml.wib-backup');
  seed(personal, 'my notes');
  seed(unrelated, 'other backup');
  const removed = run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  for (const file of Object.values(paths)) {
    assert.equal(fs.existsSync(file + '.wib-backup'), false, file);
    assert.equal(fs.existsSync(file), false, file);
  }
  assert.equal(fs.existsSync(path.dirname(paths.dshSkill)), false);
  assert.equal(fs.readFileSync(personal, 'utf-8'), 'my notes');
  assert.equal(fs.readFileSync(unrelated, 'utf-8'), 'other backup');
});

test('setup: uninstall protects custom image and video folders inside otherwise disposable directories', (t) => {
  const { root, home, env, run } = fixture(t);
  const data = path.join(home, '.web-image-bridge');
  const outputDir = path.join(data, 'pictures');
  env.WEB_IMAGE_OUTPUT_DIR = path.join(root, 'dist', 'art');
  seed(path.join(data, 'settings.json'), JSON.stringify({ outputDir }));
  const images = [outputDir, env.WEB_IMAGE_OUTPUT_DIR].map((dir) => path.join(dir, 'saved.png'));
  for (const file of images) seed(file, 'keep');
  const result = run('uninstall', '--yes', '--remove-data');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /图片保存位置/);
  for (const file of images) assert.equal(fs.readFileSync(file, 'utf-8'), 'keep');
  // The same folder, now only for videos.
  env.WEB_VIDEO_OUTPUT_DIR = env.WEB_IMAGE_OUTPUT_DIR;
  delete env.WEB_IMAGE_OUTPUT_DIR;
  assert.equal(run('uninstall', '--yes', '--remove-data').status, 1);
  for (const file of images) assert.equal(fs.readFileSync(file, 'utf-8'), 'keep');
});

test('setup: a failed or incomplete build keeps dist, a successful build replaces it', (t) => {
  const { root, home, run, mockBuild } = fixture(t);
  fs.mkdirSync(path.join(home, '.web-image-bridge'));
  fs.writeFileSync(path.join(home, '.web-image-bridge', 'settings.json'), '{"promptPolish":false}', 'utf-8');
  mockBuild('ok');
  const server = path.join(root, 'dist', 'mcp-server.js');
  for (const mode of ['fail', 'incomplete', 'ok']) {
    fs.writeFileSync(path.join(root, 'build-mode'), mode, 'utf-8');
    const result = run('install', '--login', 'none', '--connect', 'none', '--no-shortcut');
    assert.equal(result.status, mode === 'ok' ? 0 : 1, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(server, 'utf-8'), mode === 'ok' ? 'new' : '');
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('.wib-build-')), false);
  }
});

test('setup: recycle only a pristine release, never a modified ZIP, worktree or Git work in progress', (t) => {
  const { root, home } = fixture(t);
  const source = path.join(root, 'install copy');
  const zip = path.join(root, 'unzipped');
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], {
      cwd: source, encoding: 'utf-8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) return t.skip('no git');
  seed(path.join(source, 'scripts', 'setup.mjs'), 'source');
  seed(path.join(source, 'package.json'), '{"name":"web-image-bridge"}');
  seed(path.join(source, 'install.bat'), 'installer');
  seed(path.join(source, '.gitignore'), '*.log\n');
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/Skinbear/web-image-bridge.git');
  git('add', '.');
  stampRelease(source);
  fs.cpSync(source, zip, { recursive: true, filter: (file) => path.basename(file) !== '.git' });
  assert.equal(sourceToRecycle(zip, home), true);
  assert.equal(sourceToRecycle(zip, zip), false);
  seed(path.join(zip, 'scripts', 'setup.mjs'), 'edited');
  assert.equal(sourceToRecycle(zip, home), false);
  seed(path.join(zip, 'scripts', 'setup.mjs'), 'source');
  seed(path.join(zip, '.git'), 'gitdir: elsewhere');
  assert.equal(sourceToRecycle(zip, home), false);
  fs.unlinkSync(path.join(zip, '.git'));
  seed(path.join(zip, 'output', 'custom.png'), 'user picture');
  assert.equal(sourceToRecycle(zip, home), false);
  git('add', '.');
  git('commit', '-qm', 'release');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.equal(sourceToRecycle(source, home), true);
  seed(path.join(source, 'notes.log'), 'ignored file');
  assert.equal(sourceToRecycle(source, home), false);
  fs.unlinkSync(path.join(source, 'notes.log'));
  git('branch', 'local-work');
  assert.equal(sourceToRecycle(source, home), false);
  git('branch', '-d', 'local-work');
  git('commit', '-q', '--allow-empty', '-m', 'unpublished');
  assert.equal(sourceToRecycle(source, home), false);
});

/** What the studio reads. */
const notes = (home) => JSON.parse(fs.readFileSync(path.join(home, '.web-image-bridge', 'studio', 'update.json'), 'utf-8'));

test('setup: a pending update check cannot recreate the data directory after uninstall', (t) => {
  const { root, home, env, run } = fixture(t);
  const data = path.join(home, '.web-image-bridge');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(data, 'studio'), { recursive: true });
  // Simulate uninstall while the detached check waits for a reply from git.
  const prelude = path.join(root, 'fetch.cjs');
  fs.writeFileSync(prelude, `
    const fs = require('node:fs');
    const data = require('node:path').join(__dirname, 'home', '.web-image-bridge');
    require('node:child_process').spawnSync = (command, args) => {
      if (command !== 'git') throw new Error('unexpected command');
      if (args[0] === 'fetch') fs.renameSync(data, data + '.removed');
      return { status: 0, stdout: '{"version":"0.9.9"}' };
    };
    require('node:module').syncBuiltinESMExports();
  `, 'utf-8');
  env.NODE_OPTIONS = '--require ' + JSON.stringify(prelude);
  const checked = run('check-update');
  assert.equal(checked.status, 0, checked.stderr);
  assert.ok(fs.existsSync(data + '.removed'));
  assert.equal(fs.existsSync(data), false);
});

test('setup: a new version is found in the ZIP and installed, a failed build can be repeated', { skip: process.platform !== 'win32' }, (t) => {
  const { root, home, env, run, mockBuild } = fixture(t);
  const program = (version, extra = {}) => JSON.stringify({ name: 'web-image-bridge', version, type: 'module', dependencies: {}, ...extra });
  fs.writeFileSync(path.join(root, 'package.json'), program('0.9.9'), 'utf-8');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'gone.ts'), '', 'utf-8');
  mockBuild('fail');
  // As GitHub packs it: everything in one folder.
  const files = path.join(root, 'zip', 'web-image-bridge-main');
  fs.cpSync(path.join(root, 'scripts'), path.join(files, 'scripts'), { recursive: true });
  fs.cpSync(path.join(root, 'templates'), path.join(files, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(files, 'src'));
  fs.writeFileSync(path.join(files, 'src', 'added.ts'), '', 'utf-8');
  fs.writeFileSync(path.join(files, 'package-lock.json'), '{}', 'utf-8');
  const zip = path.join(root, 'main.zip');
  function pack(version) {
    fs.writeFileSync(path.join(files, 'package.json'), program(version), 'utf-8');
    const tar = spawnSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', zip, '-C', path.dirname(files), path.basename(files)]);
    assert.equal(tar.status, 0, String(tar.stderr));
  }
  env.WIB_UPDATE_URL = pathToFileURL(zip).href;

  const offline = run('check-update');
  assert.equal(offline.status, 1);
  assert.match(notes(home).problem, /下载失败/);
  assert.equal(notes(home).latest, undefined);

  pack('0.9.9');
  assert.match(run('check-update').stdout, /已是最新版（0\.9\.9）/);
  pack('0.9.10');
  assert.match(run('check-update').stdout, /有新版本 0\.9\.10（现在是 0\.9\.9）/);
  assert.equal(notes(home).latest, '0.9.10');
  assert.equal(notes(home).problem, undefined);
  assert.ok(fs.existsSync(path.join(root, 'src', 'gone.ts')), 'looking changes nothing');

  const failed = run('update');
  assert.equal(failed.status, 1);
  assert.equal(notes(home).run.status, 'failed');
  assert.match(notes(home).run.problem, /编译失败/);
  assert.equal(fs.readFileSync(path.join(root, 'dist', 'mcp-server.js'), 'utf-8'), '');

  // The guide for the AI is renewed where it had been installed, and only there.
  const guide = path.join(home, '.dsh', 'skills', 'web-image-bridge', 'SKILL.md');
  fs.mkdirSync(path.dirname(guide), { recursive: true });
  fs.writeFileSync(guide, '---\nname: web-image-bridge\n---\nold', 'utf-8');
  fs.writeFileSync(path.join(root, 'build-mode'), 'ok', 'utf-8');
  const done = run('update', '--reopen');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(notes(home).run.status, 'done');
  assert.equal(notes(home).run.version, '0.9.10');
  assert.equal(fs.readFileSync(path.join(root, 'dist', 'mcp-server.js'), 'utf-8'), 'new');
  assert.deepEqual(fs.readdirSync(path.join(root, 'src')), ['added.ts']);
  assert.equal(fs.readFileSync(guide, 'utf-8'), fs.readFileSync(path.join(root, 'templates', 'SKILL.md'), 'utf-8'));
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills')), false);
  assert.match(fs.readFileSync(path.join(root, 'commands.log'), 'utf-8'), /\["studio"\]\n$/);

  // Only one at a time.
  fs.writeFileSync(path.join(home, '.web-image-bridge', 'studio', 'update.json'), JSON.stringify({ run: { pid: process.pid, status: 'running' } }), 'utf-8');
  assert.match(run('update').stdout, /已经有一个更新在进行中/);
  assert.equal(notes(home).run.status, 'running');
});

test('setup: a git installation looks at the branch that it follows', (t) => {
  const { root, home, env, run, mockBuild } = fixture(t);
  const where = spawnSync(process.platform === 'win32' ? 'where git' : 'command -v git', { shell: true, encoding: 'utf-8' });
  if (where.status !== 0) return t.skip('no git');
  env.PATH += path.delimiter + path.dirname(where.stdout.split(/\r?\n/)[0]);
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf-8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  };
  const program = (version) => `{"name":"web-image-bridge","version":"${version}","type":"module","dependencies":{}}`;
  mockBuild('ok');
  fs.writeFileSync(path.join(root, 'package.json'), program('0.5.0'), 'utf-8');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', 'package.json');
  git(root, 'commit', '-qm', 'one');
  assert.equal(run('check-update').status, 1);
  assert.ok(notes(home).problem);

  const other = path.join(root, 'other');
  git(root, 'clone', '-q', '--bare', root, 'remote.git');
  git(root, 'remote', 'add', 'origin', path.join(root, 'remote.git'));
  git(root, 'fetch', '-q');
  git(root, 'branch', '-q', '-u', 'origin/main');
  assert.match(run('check-update').stdout, /已是最新版/);
  git(root, 'clone', '-q', path.join(root, 'remote.git'), other);
  fs.writeFileSync(path.join(other, 'package.json'), program('0.6.0'), 'utf-8');
  git(other, 'commit', '-qam', 'two');
  git(other, 'push', '-q');
  assert.match(run('check-update').stdout, /有新版本 0\.6\.0（现在是 0\.5\.0）/);

  // Changes of the user's are never overwritten.
  fs.writeFileSync(path.join(root, 'package.json'), program('0.5.0') + '\n', 'utf-8');
  assert.equal(run('update').status, 1);
  assert.match(notes(home).run.problem, /改动过的文件/);
  fs.writeFileSync(path.join(root, 'package.json'), program('0.5.0'), 'utf-8');
  const done = run('update');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(notes(home).run.version, '0.6.0');
});

function sidebarBuild(root) {
  seed(path.join(root, 'dist', 'sidebar-server.js'), '// fixture');
  seed(path.join(root, 'dist', 'ui', 'sidebar.html'), 'fixture');
  seed(path.join(root, 'dsh-plugin', 'icon.png'), 'icon');
}

test('setup: one-click install detects ChatGPT, Antigravity and Kimi Code, then repairs and removes just our entries', (t) => {
  const { home, root, run, mockBuild } = fixture(t, true);
  mockBuild('ok');
  sidebarBuild(root);
  const toml = path.join(home, '.codex', 'config.toml');
  const agy = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const kimi = path.join(home, '.kimi-code', 'mcp.json');
  const server = path.join(root, 'dist', 'mcp-server.js');
  const skills = [toml, agy, kimi].map((f) => path.join(path.dirname(f), 'skills', 'web-image-bridge', 'SKILL.md'));
  const before = { mcpServers: { unrelated: { command: 'test' } }, theme: 'dark' };
  const read = (file) => fs.readFileSync(file, 'utf-8');
  seed(toml, '');
  seed(agy, JSON.stringify(before));
  seed(kimi, JSON.stringify(before));
  for (const result of [run('install', '--login', 'none', '--no-shortcut'), run('connect', '--connect', 'chatgpt,codex,antigravity,kimi-code,kimi')]) {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const name of ['ChatGPT', 'Antigravity', 'Kimi Code']) assert.equal(result.stdout.split('已接入 ' + name).length, 2);
  }
  for (const file of skills) assert.equal(read(file), read(path.join(root, 'templates', 'SKILL.md')));
  // Only command-line configs are present. No empty sidebar plugins or marketplace.
  for (const dir of [path.join(home, '.codex', 'web-image-bridge-local'), path.join(home, '.gemini', 'config', 'plugins'), path.join(home, '.kimi-code', 'plugins')]) {
    assert.equal(fs.existsSync(dir), false);
  }
  assert.equal(read(toml).split('[mcp_servers.web-image-bridge]').length, 2);
  assert.ok(read(toml).includes('args = [' + JSON.stringify(server) + ']'));
  assert.match(read(toml), /tool_timeout_sec = 600/);
  assert.equal(read(toml + '.wib-backup'), '');
  for (const [file, timeout] of [[agy, { timeoutSeconds: 600 }], [kimi, { toolTimeoutMs: 600000 }]]) {
    const entry = JSON.parse(read(file)).mcpServers['web-image-bridge'];
    assert.deepEqual(entry, { command: process.execPath, args: [server], ...timeout });
    assert.equal(read(file + '.wib-backup'), JSON.stringify(before));
  }
  const removed = run('uninstall', '--yes');
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.equal(read(toml), '');
  for (const f of [agy, kimi]) assert.deepEqual(JSON.parse(read(f)), before);
  for (const f of [toml, agy, kimi, ...skills]) assert.equal(fs.existsSync(f + '.wib-backup'), false);
  for (const f of skills) assert.equal(fs.existsSync(f), false);
});

test('setup: Antigravity App gets one sidebar on install and repair, CLI and IDE retain just chat', { skip: process.platform !== 'win32' }, (t) => {
  const { home, root, run, env, mockBuild } = fixture(t, true);
  mockBuild('ok');
  sidebarBuild(root);
  const app = path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity');
  const config = path.join(home, '.gemini', 'config');
  const chat = path.join(config, 'mcp_config.json');
  const plugins = path.join(config, 'plugins');
  const plugin = path.join(plugins, 'web-image-bridge-studio');
  const read = name => JSON.parse(fs.readFileSync(path.join(plugin, name), 'utf-8'));
  seed(path.join(app, 'Antigravity.exe'), 'fixture');
  seed(path.join(plugins, 'other', 'plugin.json'), '{}');
  for (const args of [['install', '--login', 'none', '--no-shortcut'], ['connect', '--connect', 'antigravity']]) {
    const added = run(...args);
    assert.equal(added.status, 0, added.stdout + added.stderr);
    assert.match(added.stdout, /会话侧栏的「\+」/);
    assert.equal(read('plugin.json').displayName, '生图工作室');
    assert.equal(fs.readFileSync(path.join(plugin, 'icon.png'), 'utf-8'), 'icon');
    assert.deepEqual(read('mcp_config.json').mcpServers.studio.args, [path.join(root, 'dist', 'sidebar-server.js')]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(chat, 'utf-8')).mcpServers), ['web-image-bridge']);
  }
  const removed = run('uninstall', '--yes', '--keep-data');
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.deepEqual(fs.readdirSync(plugins), ['other']);
  sidebarBuild(root);
  seed(path.join(root, 'dist', 'mcp-server.js'), 'fixture');
  seed(path.join(root, 'dist', 'cli.js'), 'fixture');
  seed(path.join(app, 'resources', 'app', 'product.json'), '{}');
  assert.equal(run('connect', '--connect', 'antigravity').status, 0);
  assert.deepEqual(fs.readdirSync(plugins), ['other']);
});

test('setup: a modified Antigravity plugin is preserved without blocking chat', { skip: process.platform !== 'win32' }, (t) => {
  const { home, root, env, run } = fixture(t);
  sidebarBuild(root);
  seed(path.join(env.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'), 'fixture');
  const config = path.join(home, '.gemini', 'config');
  const manifest = path.join(config, 'plugins', 'web-image-bridge-studio', 'plugin.json');
  const connect = () => run('connect', '--connect', 'antigravity');
  assert.equal(connect().status, 0);
  fs.writeFileSync(manifest, '{"name":"custom"}', 'utf-8');
  const repaired = connect();
  assert.equal(repaired.status, 0);
  assert.match(repaired.stdout + repaired.stderr, /侧栏已跳过/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf-8')).mcpServers['web-image-bridge']);
  run('uninstall', '--yes');
  assert.equal(fs.readFileSync(manifest, 'utf-8'), '{"name":"custom"}');
});

test('setup: custom homes, legacy Antigravity and invalid Kimi configs stay isolated', (t) => {
  const { home, env, run } = fixture(t);
  env.KIMI_CODE_HOME = path.join(home, 'personal kimi');
  env.CODEX_HOME = path.join(home, 'personal codex');
  const agy = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
  const kimi = path.join(env.KIMI_CODE_HOME, 'mcp.json');
  seed(agy, '{}');
  seed(kimi, '{invalid');
  fs.mkdirSync(env.CODEX_HOME);
  const result = run('connect', '--connect', 'kimi-code,chatgpt,antigravity');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Kimi Code 失败/);
  assert.match(result.stdout, /已接入 ChatGPT/);
  assert.match(result.stdout, /已接入 Antigravity/);
  assert.equal(fs.readFileSync(kimi, 'utf-8'), '{invalid');
  assert.equal(fs.existsSync(path.join(home, '.kimi-code')), false);
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'config.toml')), true);
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'config')), false);
  assert.ok(JSON.parse(fs.readFileSync(agy, 'utf-8')).mcpServers['web-image-bridge']);
});
