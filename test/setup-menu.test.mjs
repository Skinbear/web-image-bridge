import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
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
  for (const parts of [['scripts', 'setup.mjs'], ['scripts', 'lib', 'clients.mjs'], ['scripts', 'lib', 'source.mjs'], ['templates', 'SKILL.md']]) {
    fs.cpSync(path.join(project, ...parts), path.join(root, ...parts));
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
    else out({ login: { chatgpt: 'logged_in', gemini: '${loginOk ? 'logged_in' : 'logged_out'}' }, browser: { label: 'Test Browser' }, outputDir: 'Test Output' });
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
  for (const platform of ['chatgpt', 'gemini', 'all']) {
    const result = run('login', '--login', platform);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const last = fs.readFileSync(path.join(root, 'commands.log'), 'utf-8').trim().split('\n').at(-1);
    assert.deepEqual(JSON.parse(last), ['status', '--check', '--json', ...(platform === 'all' ? [] : ['-P', platform])]);
    assert.equal(result.stdout.match(/已登录/g)?.length, platform === 'all' ? 2 : 1);
  }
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

test('setup: DeepSeek Harness gets the sidebar plugin, and loses it again', (t) => {
  const { root, home, run, mockCommand } = fixture(t);
  // A fake dsh that keeps the profile's package.json like the real one, and a profile without a window.
  mockCommand('dsh', `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.appendFileSync('dsh.log', JSON.stringify(args) + '\\n', 'utf-8');
    if (fs.existsSync('dsh-fails')) { console.error('no space left'); process.exit(1); }
    const file = path.join(process.env.USERPROFILE, '.dsh', 'profiles', args[2], 'package.json');
    fs.writeFileSync(file, JSON.stringify({ dependencies: args[3] === 'add' ? { 'dsh-web-image-bridge': 'link:' + args[4] } : {} }), 'utf-8');
  `);
  const calls = () => fs.readFileSync(path.join(root, 'dsh.log'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  const dsh = path.join(home, '.dsh');
  for (const profile of ['desktop', 'acp']) {
    fs.mkdirSync(path.join(dsh, 'profiles', profile), { recursive: true });
    fs.writeFileSync(path.join(dsh, 'profiles', profile, 'package.json'), '{}', 'utf-8');
  }
  const plugin = path.join(root, 'dsh-plugin');
  const patch = () => fs.readFileSync(path.join(dsh, 'cordis.patch.yml'), 'utf-8');

  // Without the command (not every installation has it on PATH) the user gets the manual way.
  if (process.platform === 'win32') mockCommand('where', 'process.exitCode = 1;');
  else fs.renameSync(path.join(root, 'dsh'), path.join(root, 'dsh-hidden'));
  const byHand = run('connect', '--connect', 'dsh');
  assert.equal(byHand.status, 0, byHand.stdout + byHand.stderr);
  assert.ok(byHand.stdout.includes(plugin) && byHand.stdout.includes('添加插件'), byHand.stdout);
  if (process.platform === 'win32') mockCommand('where', 'process.exitCode = 0;');
  else fs.renameSync(path.join(root, 'dsh-hidden'), path.join(root, 'dsh'));

  // A plugin that cannot be installed is reported; the tools for the chat stay connected.
  fs.writeFileSync(path.join(root, 'dsh-fails'), '', 'utf-8');
  const failed = run('connect', '--connect', 'dsh');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /no space left[\s\S]*侧栏插件没有装上/);
  assert.match(patch(), /serverName: web-image-bridge/);
  fs.rmSync(path.join(root, 'dsh-fails'));

  const added = run('connect', '--connect', 'dsh');
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.match(added.stdout, /左侧栏会出现「生图工作室」/);
  assert.deepEqual(calls(), Array(2).fill(['plugin', '--profile', 'desktop', 'add', plugin]));

  const removed = run('uninstall', '--yes');
  assert.match(removed.stdout, /已从 DeepSeek Harness 移除/);
  assert.deepEqual(calls().slice(2), [['plugin', '--profile', 'desktop', 'remove', 'dsh-web-image-bridge']]);
  assert.doesNotMatch(patch(), /web-image-bridge/);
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

test('setup: uninstall protects custom image folders inside otherwise disposable directories', (t) => {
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
