import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import * as c from '../scripts/lib/clients.mjs';
import { chatgptSidebarSupported, desktopSidebar } from '../scripts/lib/sidebars.mjs';
import { polishSetting, promptRule, readSettings, routeEnv, saveSettings } from '../src/utils/settings.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-clients-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const file = (name, text) => {
  const f = path.join(dir, name);
  if (text !== undefined) fs.writeFileSync(f, text, 'utf-8');
  return f;
};
const read = (f) => fs.readFileSync(f, 'utf-8');

test('JSON client: other servers and settings survive connect + disconnect', () => {
  const before = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'x' } } }, null, 2) + '\n';
  const f = file('claude.json', '\uFEFF' + before);
  c.jsonConnect(f, 'node', 'server.js');
  assert.deepEqual(JSON.parse(read(f)).mcpServers['web-image-bridge'], { command: 'node', args: ['server.js'] });
  assert.ok(c.jsonConnected(f));
  assert.ok(c.jsonDisconnect(f));
  assert.equal(read(f), before);
  assert.equal(fs.existsSync(f + '.wib-backup'), false);
  assert.equal(c.jsonDisconnect(f), false);
});

test('JSON client: env added by the user is kept on reconnect; a missing file is created', () => {
  const f = file('new.json');
  c.jsonConnect(f, 'node', 'a.js');
  const cfg = JSON.parse(read(f));
  cfg.mcpServers['web-image-bridge'].env = { PROXY_SERVER: 'p' };
  file('new.json', JSON.stringify(cfg));
  c.jsonConnect(f, 'node', 'b.js');
  assert.deepEqual(JSON.parse(read(f)).mcpServers['web-image-bridge'], { command: 'node', args: ['b.js'], env: { PROXY_SERVER: 'p' } });
});

test('JSON reconnect is a no-op for a matching entry and keeps the previous backup', () => {
  const original = '\uFEFF{"theme":"dark"}';
  const f = file('reconnect.json', original);
  assert.equal(c.jsonConnect(f, 'node', 'a.js', { existingOnly: true }), false);
  assert.equal(read(f), original);
  c.jsonConnect(f, 'node', 'a.js');
  const customFormat = JSON.stringify(JSON.parse(read(f)));
  fs.writeFileSync(f, customFormat, 'utf-8');
  assert.equal(c.jsonConnect(f, 'node', 'a.js', { existingOnly: true }), true);
  assert.equal(read(f), customFormat);
  assert.equal(read(`${f}.wib-backup`), original);
});

test('backup failure leaves the config intact and no temporary files behind', () => {
  const f = file('blocked.json', '{}');
  fs.mkdirSync(`${f}.wib-backup`);
  assert.throws(() => c.jsonConnect(f, 'node', 'a.js'));
  assert.equal(read(f), '{}');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('ChatGPT: managed TOML, paths with spaces, a moved installation and damaged markers', () => {
  const f = file('config.toml');
  c.codexConnect(f, process.execPath, 'old.js');
  assert.ok(c.codexConnected(f));
  // Through 0.12.1 the marker was a separate line, where Codex inserts new plugin tables.
  fs.writeFileSync(f, read(f).replace('600 # <<<', '600\n# <<<'), 'utf-8');
  assert.ok(c.codexConnected(f));
  const initial = read(f);
  const moved = path.join(dir, 'test folder', 'server.js');
  c.codexConnect(f, process.execPath, moved);
  assert.equal(read(f + '.wib-backup'), initial);
  assert.ok(read(f).includes(JSON.stringify(moved)));
  assert.match(read(f), /600 # <<</);
  for (const bad of [initial.replace('600', '601'), initial.replace('# <<<', '# lost'), initial + initial]) {
    fs.writeFileSync(f, bad, 'utf-8');
    assert.throws(() => c.codexConnect(f, 'node', 's'), /没有改动/);
    assert.throws(() => c.codexDisconnect(f), /没有改动/);
    assert.equal(read(f), bad);
  }
  const rewritten = initial.replace(/^#.*\n/gm, '').replace('mcp_servers.web-image-bridge', 'mcp_servers."web-image-bridge"');
  fs.writeFileSync(f, rewritten, 'utf-8');
  assert.throws(() => c.codexDisconnect(f), /没有安装标记/);
  assert.equal(read(f), rewritten);
  assert.equal(read(f + '.wib-backup'), initial);
});

/** A Codex command that behaves as the text of its script says, and is the only program on the PATH. */
function fakeCodex(t, script) {
  const bin = fs.mkdtempSync(path.join(dir, 'fake codex '));
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = process.platform === 'win32' ? bin + path.delimiter + path.join(process.env.SystemRoot, 'System32') : bin + path.delimiter + '/usr/bin' + path.delimiter + '/bin';
  if (script === undefined) return;
  fs.writeFileSync(path.join(bin, 'codex.mjs'), `
    import fs from 'node:fs'; import path from 'node:path';
    const args = process.argv.slice(2).join(' ');
    const home = process.env.CODEX_HOME;
    if (args === '--version') { console.log('codex-cli 1.0.0'); process.exit(0); }
    const text = fs.readFileSync(path.join(home, 'config.toml'), 'utf-8');
    const fail = (why) => { console.error('Error: failed to load configuration\\n\\nCaused by:\\n    ' + why); process.exit(1); };
    ${script}
    if (args.startsWith('mcp list')) console.log('[]');
    else {
      const [, command, server] = /\\[mcp_servers\\.web-image-bridge\\]\\r?\\ncommand = (.*?)\\r?\\nargs = \\[(.*?)\\]/.exec(text);
      console.log(JSON.stringify({ transport: { type: 'stdio', command: JSON.parse(command), args: [JSON.parse(server)] } }));
    }
  `, 'utf-8');
  const windows = process.platform === 'win32';
  fs.writeFileSync(path.join(bin, windows ? 'codex.cmd' : 'codex'), windows
    ? `@"${process.execPath}" "%~dp0codex.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/codex.mjs" "$@"\n`, { encoding: 'utf-8', mode: 0o700 });
}
const codexHomeWith = (text) => {
  const f = path.join(fs.mkdtempSync(path.join(dir, 'codex home ')), 'config.toml');
  fs.writeFileSync(f, text, 'utf-8');
  return f;
};

test('ChatGPT: connect and disconnect next to other settings without any Codex command', (t) => {
  fakeCodex(t);
  const original = [
    '# a comment with [mcp_servers.web-image-bridge] in it', 'model = "m" # "', "path = 'C:\\\\'", 'text = """', '[mcp_servers.web-image-bridge]', 'say \\""" twice"""',
    "raw = '''", "it's # [x", "'''", 'list = [ "a]", # ]', '  [1, 2],', ']', '[mcp_servers.other]', 'command = "web-image-bridge"', 'env = { A = "}" }', '',
  ].join('\r\n');
  const f = codexHomeWith(original);
  for (const server of ['old.js', path.join(dir, 'moved', 'server.js')]) {
    c.codexConnect(f, process.execPath, server);
    assert.ok(read(f).startsWith(original));
    assert.ok(read(f).includes(JSON.stringify(server)));
    assert.equal(read(f).split('tool_timeout_sec').length, 2);
  }
  assert.ok(c.codexDisconnect(f));
  assert.equal(read(f), original);
});

test('ChatGPT: without a Codex command, a file that our table cannot be added to stays as it is, and the reason is said', (t) => {
  fakeCodex(t);
  for (const [text, reason] of [
    ['[mcp_servers.web-image-bridge]\ncommand = "node"\n', /手动添加/],
    ['[ mcp_servers . "web-image-bridge" ] # mine\ncommand = "node"\n', /手动添加/],
    ['[mcp_servers]\nweb-image-bridge = { command = "node" }\n', /手动添加/],
    ['[mcp_servers]\n"web-image-bridge".command = "node"\n', /手动添加/],
    ['mcp_servers.web-image-bridge.command = "node"\n', /手动添加/],
    ['mcp_servers = { other = { command = "x" } }\n', /写在一行/],
    ['text = """\nnever closed\n', /不完整/],
    ['list = [ 1,\n', /不完整/],
    ['name = "never closed\nnext = 1\n', /不完整/],
  ]) {
    const f = codexHomeWith(text);
    assert.throws(() => c.codexConnect(f, process.execPath, 'server.js'), (e) => reason.test(e.message) && /没有改动/.test(e.message), text);
    assert.equal(read(f), text);
  }
});

test('ChatGPT: what Codex keeps below our entry stays on repair and goes with it, or Codex would not start any more', (t) => {
  fakeCodex(t);
  const [first, last] = ['model = "m"\n', '# about the features\n[features]\nplugins = true\n'];
  const allowed = '\n[mcp_servers.web-image-bridge.tools.generate_web_image]\napproval_mode = "approve"\n\n[mcp_servers."web-image-bridge".env]\nA = """\n[x]\n"""\n\n';
  const f = codexHomeWith(first);
  c.codexConnect(f, process.execPath, 'old.js');
  fs.appendFileSync(f, allowed + last, 'utf-8');
  c.codexConnect(f, process.execPath, 'new.js');
  assert.ok(read(f).includes('"new.js"') && read(f).endsWith(allowed + last));
  assert.ok(c.codexDisconnect(f));
  assert.equal(read(f), first + '\n' + last);
  // Left behind by an older version: a new entry makes it whole again.
  fs.writeFileSync(f, first + allowed, 'utf-8');
  c.codexConnect(f, process.execPath, 'new.js');
  assert.ok(c.codexDisconnect(f));
  assert.equal(read(f).trim(), first.trim());
});

test('ChatGPT: a file next to the settings is not in the private copy, and the settings are fine all the same', (t) => {
  fakeCodex(t, "if (text.includes('./my.md') && !fs.existsSync(path.join(home, 'my.md'))) fail('failed to read model instructions file');");
  const original = 'model_instructions_file = "./my.md"\n';
  const f = codexHomeWith(original);
  fs.writeFileSync(path.join(path.dirname(f), 'my.md'), 'Be brief.', 'utf-8');
  const home = process.env.CODEX_HOME;
  c.codexConnect(f, process.execPath, 'server.js');
  assert.ok(c.codexConnected(f));
  assert.ok(c.codexDisconnect(f));
  assert.equal(read(f), original);
  assert.equal(process.env.CODEX_HOME, home);
  assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), ['config.toml', 'my.md']);
});

test('ChatGPT: settings that Codex itself refuses stay as they are, and the user hears why', (t) => {
  fakeCodex(t, "if (text.includes('chat')) fail('`wire_api = \\\\\"chat\\\\\"` is no longer supported.');");
  const original = '[model_providers.x]\nwire_api = "chat"\n';
  const f = codexHomeWith(original);
  assert.throws(() => c.codexConnect(f, process.execPath, 'server.js'), /Codex 不接受[\s\S]*no longer supported[\s\S]*没有改动/);
  assert.equal(read(f), original);
});

test('ChatGPT: skip CLI-only and older desktop versions without sidebar entrypoints', () => {
  const desktop = (v) => path.join(dir, 'OpenAI.Codex_' + v + '.0_x64', 'app', 'resources', 'codex.exe');
  assert.equal(chatgptSidebarSupported(null), false);
  assert.equal(chatgptSidebarSupported(desktop('26.928.20709')), false);
  assert.equal(chatgptSidebarSupported(desktop('26.928.20710')), true);
  assert.equal(chatgptSidebarSupported(desktop('26.1218.6710')), true);
});

test('ChatGPT: real desktop plugin CLI installs and uninstalls alongside MCP in a disposable home', (t) => {
  const home = fs.mkdtempSync(path.join(dir, 'desktop plugin '));
  const codexHome = path.join(home, '.codex');
  const codexFile = path.join(codexHome, 'config.toml');
  const isolated = { CODEX_HOME: codexHome, AGENTS_HOME: path.join(home, '.agents'),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, WIB_DESKTOP: home };
  const opts = { env: { ...process.env, ...isolated }, cwd: home, encoding: 'utf-8', windowsHide: true, timeout: 15000 };
  const result = process.platform === 'win32' ? spawnSync('where.exe', ['codex.exe'], opts) : spawnSync('which', ['codex'], opts);
  const program = result.stdout?.trim().split(/\r?\n/)[0];
  if (!program || spawnSync(program, ['plugin', 'add', '--help'], opts).status !== 0) return t.skip('no desktop plugin CLI');
  const original = '# unchanged\r\n[features]\r\nplugins = true\r\n';
  fs.mkdirSync(codexHome);
  fs.writeFileSync(codexFile, original, 'utf-8');
  const root = path.join(home, 'app folder');
  fs.mkdirSync(path.join(root, 'dsh-plugin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dsh-plugin', 'icon.png'), 'icon', 'utf-8');
  const plugin = desktopSidebar('chatgpt', { program, root, codexFile, version: '1.0.0' });
  // A child launched without an explicit env can inherit the native environment even after
  // replacing process.env with a plain object. Update the actual keys so it only sees the disposable home.
  const previous = Object.entries(isolated).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, isolated);
  try {
    for (let i = 0; i < 2; i++) {
      c.codexConnect(codexFile, process.execPath, path.join(root, 'dist', 'mcp-server.js'), program);
      plugin.install();
      assert.ok(c.codexConnected(codexFile));
      assert.ok(read(codexFile).startsWith(original));
      assert.equal(read(codexFile + '.wib-backup'), original);
      const pkg = path.join(plugin.dir, 'plugins', 'web-image-bridge-studio');
      const entry = JSON.parse(read(path.join(pkg, 'mcp.json'))).mcpServers['web-image-bridge-studio'];
      assert.equal(entry.command, 'node');
      assert.deepEqual(entry.args, [path.join(root, 'dist', 'sidebar-server.js'), '--chatgpt']);
    }
    assert.equal(plugin.remove(), true);
    assert.equal(plugin.remove(), false);
    assert.equal(fs.existsSync(plugin.dir), false);
    assert.ok(c.codexDisconnect(codexFile, program));
    assert.equal(read(codexFile), original);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('ChatGPT: real Codex reads the isolated registration, preserves other settings and refuses collisions', (t) => {
  const home = fs.mkdtempSync(path.join(dir, 'local codex '));
  const f = path.join(home, 'config.toml');
  const env = { ...process.env, CODEX_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, WIB_DESKTOP: home };
  const cli = (command) => spawnSync(command, { cwd: home, env, shell: true, windowsHide: true, encoding: 'utf-8', timeout: 15000 });
  if (cli('codex --version').status !== 0) return t.skip('no Codex CLI');
  const original = '# keep\r\n[mcp_servers.other]\r\ncommand = "node"\r\n';
  const server = path.join(home, 'test app', 'mcp-server.js');
  fs.writeFileSync(f, original, 'utf-8');
  c.codexConnect(f, process.execPath, server);
  c.codexConnect(f, process.execPath, server);
  assert.equal(read(f + '.wib-backup'), original);
  const result = cli('codex mcp get web-image-bridge --json');
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
  assert.deepEqual(config.transport.args, [server]);
  assert.equal(config.tool_timeout_sec, 600);
  assert.ok(c.codexDisconnect(f));
  assert.equal(read(f), original);
  for (const text of ['bad = [', '[mcp_servers.web-image-bridge]\nurl = "https://example.invalid"\n']) {
    fs.writeFileSync(f, text, 'utf-8');
    assert.throws(() => c.codexConnect(f, process.execPath, server), /没有改动/);
    assert.equal(read(f), text);
  }
});

test('a config we cannot understand is never changed', () => {
  const badEntries = [null, 0, 'manual', [], {}, { command: 'x', args: 1 }, { command: 'x', type: 'http' }, { command: 'x', url: 'manual' },
    { command: 'x', serverUrl: 'manual' }, { command: 'x', transport: 'sse' }]
    .map((v) => JSON.stringify({ mcpServers: { [c.SERVER_NAME]: v } }));
  for (const text of ['{ broken', '[]', '{"mcpServers": []}', ...badEntries]) {
    const f = file('bad.json', text);
    assert.throws(() => c.jsonConnect(f, 'node', 's'), /没有改动/);
    assert.throws(() => c.jsonDisconnect(f), /没有改动/);
    assert.equal(read(f), text);
    assert.equal(fs.existsSync(`${f}.wib-backup`), false);
  }
  for (const text of ['key: value\n', '---\nkey: value\n', '- insert: []\nkey: value\n']) {
    const y = file('bad.yml', text);
    assert.throws(() => c.dshConnect(y, 'node', 's'), /没有改动/);
    assert.equal(read(y), text);
  }
});

test('dsh: block is appended once and removed exactly; manual entries are left alone', () => {
  const before = "- insert:\n    - id: other\n      name: 'x'\n";
  const f = file('dsh.yml', before);
  c.dshConnect(f, "C:\\it's\\node.exe", 'D:\\a b\\server.js');
  c.dshConnect(f, "C:\\it's\\node.exe", 'D:\\a b\\server.js');
  assert.equal(read(f).match(/id: mcp-web-image-bridge/g).length, 1);
  assert.match(read(f), /command: 'C:\\it''s\\node\.exe'/);
  assert.ok(c.dshDisconnect(f));
  assert.equal(read(f), before);
  assert.equal(fs.existsSync(f + '.wib-backup'), false);
  const manual = '- insert:\n    - id: mcp-web-image-bridge\n';
  file('dsh.yml', manual);
  assert.throws(() => c.dshConnect(f, 'n', 's'), /手动/);
  assert.throws(() => c.dshDisconnect(f), /手动/);
  assert.equal(read(f), manual);
});

test('dsh: edits in place, preserves original backup and ignores similarly named plugins', () => {
  const before = '- insert:\r\n    - id: mcp-web-image-bridge-other\r\n';
  const f = file('reconnect.yml', before);
  assert.equal(c.dshConnected(f), false);
  c.dshConnect(f, 'node', 'a.js');
  c.dshConnect(f, 'node', 'a.js');
  assert.equal(read(`${f}.wib-backup`), before);
  const after = '- insert: []\r\n';
  fs.appendFileSync(f, after, 'utf-8');
  c.dshConnect(f, 'node', 'b.js');
  assert.equal(read(f), before + c.dshBlock('node', 'b.js').replaceAll('\n', '\r\n') + after);
  assert.ok(c.dshDisconnect(f));
  assert.equal(read(f), before + after);
});

test('dsh: never replace or remove broken, duplicate, inline or modified blocks', () => {
  const block = c.dshBlock('node', 's');
  const begin = '# >>> web-image-bridge >>>';
  const end = '# <<< web-image-bridge <<<';
  for (const text of [
    begin, end, end + '\n' + begin, 'prefix ' + block, block + block,
    block.replace(end, '- insert: []\n' + end), block.replace('600000', '900000'),
    '- insert: [{id: "mcp-web-image-bridge"}]\n',
    '- insert:\n    - id: custom\n      config: { serverName: web-image-bridge }\n',
  ]) {
    const f = file('broken.yml', text);
    assert.throws(() => c.dshConnect(f, 'node', 's'), /没有改动/);
    assert.throws(() => c.dshDisconnect(f), /手动/);
    assert.equal(read(f), text);
    assert.equal(fs.existsSync(`${f}.wib-backup`), false);
  }
});

test('dsh: disconnecting the last item restores an empty YAML array', () => {
  for (const before of ['[]\r\n', '# retain user comments\n[]\n']) {
    const f = file('empty.yml', before);
    c.dshConnect(f, 'node', 'a.js');
    assert.ok(c.dshDisconnect(f));
    assert.equal(read(f), before);
  }
});

test('skill: ownership requires matching frontmatter, updates are backed up and removal is scoped', () => {
  const skills = path.join(dir, 'skills');
  const target = path.join(skills, c.SERVER_NAME, 'SKILL.md');
  const template = file('template.md', '---\nname: web-image-bridge\n---\n');
  c.installSkill(skills, template);
  assert.equal(read(target), read(template));
  const custom = '---\nname: other\n---\nname: web-image-bridge\n';
  fs.writeFileSync(target, custom, 'utf-8');
  assert.throws(() => c.installSkill(skills, template), /没有改动/);
  assert.equal(c.removeSkill(skills), false);
  assert.equal(read(target), custom);
  const old = read(template) + 'old content';
  fs.writeFileSync(target, old, 'utf-8');
  c.installSkill(skills, template);
  assert.equal(read(`${target}.wib-backup`), old);
  assert.ok(c.removeSkill(skills));
  assert.equal(fs.existsSync(path.dirname(target)), false);
  assert.equal(c.removeSkill(skills), false);
});

test('a failed disconnect keeps the backup and never treats a directory as a backup file', () => {
  for (const [name, invalid, disconnect] of [
    ['invalid.json', '{ broken', c.jsonDisconnect],
    ['invalid.yml', '# >>> web-image-bridge >>>', c.dshDisconnect],
  ]) {
    const f = file(name, invalid);
    const backup = file(name + '.wib-backup', 'previous');
    assert.throws(() => disconnect(f), /没有改动/);
    assert.equal(read(backup), 'previous');
    assert.equal(read(f), invalid);
  }
  const f = file('folder.json', '{}');
  fs.mkdirSync(f + '.wib-backup');
  assert.throws(() => c.jsonDisconnect(f), /不是普通文件/);
  assert.equal(fs.statSync(f + '.wib-backup').isDirectory(), true);
});

test('uninstall skips another Skill and refuses a linked Skill directory', () => {
  const skills = path.join(dir, 'mixed-skills');
  const folder = path.join(skills, c.SERVER_NAME);
  fs.mkdirSync(folder, { recursive: true });
  const other = '---\nname: other\n---\n';
  const backup = path.join(folder, 'SKILL.md.wib-backup');
  fs.writeFileSync(backup, other, 'utf-8');
  assert.equal(c.removeSkill(skills), false);
  assert.equal(read(backup), other);
  const linked = path.join(dir, 'linked-skills');
  fs.mkdirSync(linked);
  fs.symlinkSync(folder, path.join(linked, c.SERVER_NAME), process.platform === 'win32' ? 'junction' : 'dir');
  const text = '---\nname: web-image-bridge\n---\n';
  fs.writeFileSync(backup, text, 'utf-8');
  assert.throws(() => c.removeSkill(linked), /不是普通目录/);
  assert.equal(read(backup), text);
  assert.ok(c.removeSkill(skills));
  assert.equal(fs.existsSync(folder), false);
  fs.mkdirSync(folder);
  assert.ok(c.removeSkill(skills), 'a previous uninstall left only an empty directory');
  assert.equal(fs.existsSync(folder), false);
});

test('settings: saved values, removal, environment precedence', async () => {
  const f = file('settings.json');
  assert.deepEqual(readSettings(f), {});
  await saveSettings({ preferredProvider: 'gemini', promptPolish: true }, f);
  assert.deepEqual(await saveSettings({ preferredProvider: undefined }, f), { promptPolish: true });
  assert.equal(polishSetting({}, { promptPolish: true }), true);
  assert.equal(polishSetting({ PROMPT_POLISH: '0' }, { promptPolish: true }), false);
  assert.equal(polishSetting({}, {}), undefined);
  assert.equal(routeEnv({}, { preferredProvider: 'gemini' }).DEFAULT_PROVIDER_ORDER, 'gemini');
  assert.equal(routeEnv({ DEFAULT_PROVIDER_ORDER: 'chatgpt' }, { preferredProvider: 'gemini' }).DEFAULT_PROVIDER_ORDER, 'chatgpt');
  // Videos have a choice of their own.
  await saveSettings({ preferredVideoProvider: 'gemini' }, f);
  assert.deepEqual(readSettings(f), { promptPolish: true, preferredVideoProvider: 'gemini' });
  assert.deepEqual(await saveSettings({ preferredProvider: 'chatgpt', preferredVideoProvider: undefined }, f), { promptPolish: true, preferredProvider: 'chatgpt' });
  fs.writeFileSync(f, '{"preferredVideoProvider":"nope"}', 'utf-8');
  assert.deepEqual(readSettings(f), {});
  const both = routeEnv({}, { preferredProvider: 'chatgpt', preferredVideoProvider: 'gemini' });
  assert.deepEqual([both.DEFAULT_PROVIDER_ORDER, both.DEFAULT_VIDEO_PROVIDER_ORDER], ['chatgpt', 'gemini']);
  assert.equal(routeEnv({ DEFAULT_VIDEO_PROVIDER_ORDER: 'muse' }, { preferredVideoProvider: 'gemini' }).DEFAULT_VIDEO_PROVIDER_ORDER, 'muse');
});

test('the rule for chat models: never chosen counts as off, like the switch on the settings page', () => {
  assert.match(promptRule(false), /已关闭.*原话一字不改.*不要扩写/);
  assert.match(promptRule(true), /已开启.*由你.*扩写.*原样发给网页/);
  assert.equal(promptRule(polishSetting({}, {}) ?? false), promptRule(false));
});
