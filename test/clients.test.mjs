import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import * as c from '../scripts/lib/clients.mjs';
import { polishPrompt } from '../src/providers/polish.ts';
import { polishSetting, readSettings, routeEnv, saveSettings } from '../src/utils/settings.ts';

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

test('a config we cannot understand is never changed', () => {
  for (const text of ['{ broken', '[]', '{"mcpServers": []}']) {
    const f = file('bad.json', text);
    assert.throws(() => c.jsonConnect(f, 'node', 's'), /没有改动/);
    assert.equal(read(f), text);
  }
  const y = file('bad.yml', 'key: value\n');
  assert.throws(() => c.dshConnect(y, 'node', 's'), /没有改动/);
  assert.equal(read(y), 'key: value\n');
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
  const manual = '- insert:\n    - id: mcp-web-image-bridge\n';
  file('dsh.yml', manual);
  assert.throws(() => c.dshConnect(f, 'n', 's'), /手动/);
  assert.throws(() => c.dshDisconnect(f), /手动/);
  assert.equal(read(f), manual);
});

test('settings: saved values, removal, environment precedence', () => {
  const f = file('settings.json');
  assert.deepEqual(readSettings(f), {});
  saveSettings({ preferredProvider: 'gemini', promptPolish: true }, f);
  assert.deepEqual(saveSettings({ preferredProvider: undefined }, f), { promptPolish: true });
  assert.equal(polishSetting({}, { promptPolish: true }), true);
  assert.equal(polishSetting({ PROMPT_POLISH: '0' }, { promptPolish: true }), false);
  assert.equal(polishSetting({}, {}), undefined);
  assert.equal(routeEnv({}, { preferredProvider: 'gemini' }).DEFAULT_PROVIDER_ORDER, 'gemini');
  assert.equal(routeEnv({ DEFAULT_PROVIDER_ORDER: 'chatgpt' }, { preferredProvider: 'gemini' }).DEFAULT_PROVIDER_ORDER, 'chatgpt');
});

test('polish keeps the idea verbatim and treats edits differently', () => {
  assert.ok(polishPrompt(' 一只猫 ', false).endsWith('创意：一只猫'));
  assert.match(polishPrompt('改成水彩', true), /保持不变[\s\S]*要求：改成水彩$/);
});
