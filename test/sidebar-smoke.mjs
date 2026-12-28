/** A sandboxed MCP App talking to the built stdio plugin and a disposable studio. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../dist/sidebar-server.js', import.meta.url));
async function exercise(page, client, home, chatgpt) {
  const [entry] = (await client.listTools()).tools.filter(t => t.name === 'open_studio');
  const { contents: [resource] } = await client.readResource({ uri: entry._meta.ui.resourceUri });
  const errors = [], writes = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(22_000);
  await page.route(/^https?:/, route => route.abort());
  await page.route('https://studio.test/', route => route.fulfill({ contentType: 'text/html', body: resource.text }));
  await page.exposeFunction('forward', async (params) => {
    const op = params.arguments.op;
    assert.ok(['state', 'list_images', 'save_settings'].includes(op), op);
    if (params.name === 'studio_write') writes.push(op);
    return client.callTool(params);
  });
  await page.setContent('<iframe sandbox="allow-scripts" width="400" height="720"></iframe>');
  await page.evaluate((isChatGPT) => {
    const view = document.querySelector('iframe');
    window.addEventListener('message', async ({ source, data }) => {
      if (source !== view.contentWindow) return;
      const { method, id, params } = data;
      if (id === undefined) return;
      if (id === 'shutdown') { view.dataset.closed = 'yes'; return; }
      const result = method === 'ui/initialize' ? {
        protocolVersion: params.protocolVersion,
        hostInfo: isChatGPT ? { name: 'ChatGPT', version: '26.1218.1' } : { name: 'Antigravity', version: '2.43' },
        hostCapabilities: { serverTools: {}, serverResources: {} },
        hostContext: { theme: 'light', displayMode: 'fullscreen' },
      } : method === 'tools/call' ? await window.forward(params) : {};
      source.postMessage({ jsonrpc: '2.0', id, result }, '*');
    });
    view.src = 'https://studio.test/';
  }, chatgpt);
  const ui = page.frameLocator('iframe');
  const button = (name) => ui.getByRole('button', { name, exact: true });
  const input = ui.locator('#wib-time');
  await button('设置').click();
  const seconds = chatgpt ? 120 : 180;
  if (!chatgpt) assert.equal(await input.inputValue(), '120', 'both desktop views share a studio');
  await input.fill(String(seconds));
  await button('保存设置').click();
  for (const width of [400, 700]) {
    for (const theme of ['light', 'dark']) {
      await page.locator('iframe').evaluate((view, { width, theme }) => {
        view.width = String(width);
        view.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme } }, '*');
      }, { width, theme });
      await ui.locator('html[style*="' + theme + '"]').waitFor({ state: 'attached' });
      for (const name of ['图片工作台', '视频工作台', '设置']) {
        await button(name).click();
        await (name === '设置' ? input : ui.locator('#wib-provider')).waitFor();
        assert.ok(await ui.locator('.app').evaluate(el => el.scrollWidth <= el.clientWidth), name + ' ' + width);
      }
    }
  }
  assert.deepEqual(writes, ['save_settings']);
  const settings = path.join(home, '.web-image-bridge', 'settings.json');
  assert.equal(JSON.parse(fs.readFileSync(settings, 'utf-8')).timeoutMs, seconds * 1000);
  await page.locator('iframe').evaluate(view => view.contentWindow.postMessage({
    jsonrpc: '2.0', id: 'shutdown', method: 'ui/resource-teardown', params: {},
  }, '*'));
  await page.locator('iframe[data-closed="yes"]').waitFor();
  assert.deepEqual(errors, []);
}

test('ChatGPT and Antigravity MCP Apps load both workbenches and share settings over stdio', { timeout: 110_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-sidebar-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1',
    BROWSER_IDLE_MS: '15000', WIB_UPDATE_CHECK: '0', WEB_IMAGE_OUTPUT_DIR: path.join(home, 'pictures'),
  });
  try {
    const { APP_HOME } = await import('../dist/utils/logger.js');
    assert.equal(APP_HOME, path.join(home, '.web-image-bridge'));
    const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
    const { runExclusive } = await import('../dist/browser/queue.js');
    const { stopSharedBrowser } = await import('../dist/browser/broker.js');
    const { stopStudio } = await import('../dist/studio/client.js');
    const target = resolveBrowser();
    try {
      const key = 'chatgpt-sidebar';
      await runExclusive(key, async () => {
        const session = await openSession({ provider: 'chatgpt', visibility: 'headless', heldKeys: [key] });
        try {
          for (const chatgpt of [true, false]) {
            const client = chatgpt ? new Client({ name: 'codex-mcp-client', version: '1' })
              : new Client({ name: 'Antigravity', version: '2' }, { capabilities: { extensions: {
                'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
                'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
              } } });
            const args = chatgpt ? [server, '--chatgpt'] : [server];
            try {
              await client.connect(new StdioClientTransport({ command: process.execPath, args, env: { ...process.env } }));
              await exercise(await session.newPage(), client, home, chatgpt);
            } finally {
              await client.close();
            }
          }
        } finally {
          await session.close();
        }
      });
    } finally {
      await stopStudio(true);
      await stopSharedBrowser(target.id);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
