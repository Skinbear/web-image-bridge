/** Discovery only. Never opens the studio, a browser or a user account. */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const file = fileURLToPath(new URL('../dist/sidebar-server.js', import.meta.url));
const mime = 'text/html;profile=mcp-app';
const ui = { 'io.modelcontextprotocol/ui': { mimeTypes: [mime] } };
for (const [name, extensions, expected] of [
  ['cli', {}, []],
  ['inline-only', ui, []],
  ['agy-cli', { 'com.google.antigravity/ui': {} }, []],
  ['plain', { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/plain'] } }, []],
  ['chatgpt', { ...ui, 'openai/ui': {} }, ['global', 'thread']],
  ['codex-mcp-client', {}, ['global', 'thread']],
  ['antigravity', { ...ui, 'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] } }, ['global', 'aux_pane']],
  ['antigravity', { ...ui, 'com.google.antigravity/ui': { entrypoints: ['global'] } }, ['global']],
  ['antigravity', { ...ui, 'com.google.antigravity/ui': { entrypoints: ['file'] } }, []],
]) {
  const client = new Client({ name, version: '1' }, { capabilities: { extensions } });
  const args = name === 'codex-mcp-client' ? [file, '--chatgpt'] : [file];
  const transport = new StdioClientTransport({ command: process.execPath, args });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const { resources } = await client.listResources();
    if (!expected.length) {
      assert.deepEqual(tools, []);
      assert.deepEqual(resources, []);
      continue;
    }
    assert.deepEqual(tools.map(t => t.name).sort(), ['open_studio', 'studio_read', 'studio_write']);
    for (const tool of tools) assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const entry = tools.find(t => t.name === 'open_studio');
    const key = name === 'antigravity' ? 'com.google.antigravity/ui' : 'openai/ui';
    assert.deepEqual(entry._meta[key].entrypoints.map(e => e.type), expected);
    assert.equal(entry.title, '生图工作室');
    assert.equal((await client.callTool({ name: entry.name, arguments: {} })).content[0].text, entry.title);
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, entry._meta.ui.resourceUri);
    const { contents: [page] } = await client.readResource({ uri: resources[0].uri });
    assert.equal(page.mimeType, mime);
    assert.match(page.text, /<title>生图工作室<\/title>/);
    assert.doesNotMatch(page.text, /<script[^>]+src=|web-image-studio:token/);
    assert.equal(tools.find(t => t.name === 'studio_read').annotations.readOnlyHint, true);
    assert.equal(tools.find(t => t.name === 'studio_write').annotations.readOnlyHint, false);
    for (const [name, op] of [['studio_read', 'logout'], ['studio_write', 'state']]) {
      assert.equal((await client.callTool({ name, arguments: { op } })).isError, true);
    }
  } finally {
    await client.close();
  }
}
