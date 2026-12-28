#!/usr/bin/env node
/** Stdio for the desktop plugin only. Chat tools stay on the regular web-image-bridge server. */
import { createLogger, guardStdout } from './utils/logger.js';
const rpcOut = guardStdout();

import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { PROJECT_ROOT } from './providers/config.js';
import { VERSION } from './utils/version.js';
import { READ_OPS, WRITE_OPS } from './studio/types.js';
import { sidebarCall } from './studio/sidebar.js';

const log = createLogger('sidebar');
const title = '生图工作室';
const mimeType = 'text/html;profile=mcp-app';
const resourceUri = `ui://web-image-bridge/studio-${VERSION}.html`;
const visual = fs.readFileSync(path.join(PROJECT_ROOT, 'dsh-plugin', 'icon.png')).toString('base64');
const server = new McpServer({
  name: 'web-image-bridge-studio', title, version: VERSION,
  icons: [{ src: 'data:image/png;base64,' + visual, mimeType: 'image/png', sizes: ['192x192'] }],
}, { capabilities: { resources: {}, tools: {} } });

server.server.oninitialized = () => {
  // Desktop plugins are also discovered by the CLI. Never offer a dead launcher or
  // duplicate the studio's read/write tools there, even on hosts ignoring visibility.
  const caps = server.server.getClientCapabilities();
  const ext = { ...caps?.experimental, ...caps?.extensions };
  const ui = ext['io.modelcontextprotocol/ui'] as { mimeTypes?: unknown };
  const google = ext['com.google.antigravity/ui'] as { entrypoints?: unknown };
  // Desktop discovers local plugins through codex-mcp-client before opening a UI.
  // That probe currently advertises elicitation only. Limit the exception to our desktop plugin.
  const desktop = ext['openai/ui'] || (process.argv.includes('--chatgpt') &&
    (ui || server.server.getClientVersion()?.name === 'codex-mcp-client'));
  if (!desktop && !(ui && google)) return;
  if (Array.isArray(ui?.mimeTypes) && !ui.mimeTypes.includes(mimeType)) return;
  const surfaces = [
    { type: 'global', title }, { type: 'aux_pane', title },
  ].filter(({ type }) => !Array.isArray(google?.entrypoints) || google.entrypoints.includes(type));
  if (!desktop && !surfaces.length) return;

  const _meta = { ui: { csp: { connectDomains: [], resourceDomains: [] } } };
  server.registerResource('studio', resourceUri, { title, mimeType, _meta }, () => ({
    contents: [{ uri: resourceUri, mimeType, _meta, text: fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'ui', 'sidebar.html'), 'utf-8') }],
  }));
  server.registerTool('open_studio', {
    title, description: '打开本机生图工作室，查看素材库、生成图片和视频或管理渠道。',
    inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri, visibility: ['app'] },
      ...(desktop
        ? { 'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] } }
        : { 'com.google.antigravity/ui': { entrypoints: surfaces } }),
    },
  }, () => ({ content: [{ type: 'text', text: title }] }));

  const params = z.record(z.string(), z.unknown()).optional();
  const appOnly = { ui: { visibility: ['app'] } };
  server.registerTool('studio_read', {
    title: '查看生图工作室', inputSchema: { op: z.enum([...READ_OPS, 'images']), params },
    annotations: { readOnlyHint: true }, _meta: appOnly,
  }, ({ op, params }) => sidebarCall('studio_read', op, params));
  server.registerTool('studio_write', {
    title: '操作生图工作室', inputSchema: { op: z.enum(WRITE_OPS), params },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }, _meta: appOnly,
  }, ({ op, params }) => sidebarCall('studio_write', op, params));
};

// Closing a view may leave a long poll in flight. Its service belongs to all clients.
const close = () => { void server.close().finally(() => process.exit(0)); };
process.stdin.once('end', close);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, close);
server.connect(new StdioServerTransport(process.stdin, rpcOut)).catch((e) => {
  log.error('Sidebar server failed', e);
  process.exitCode = 1;
});
