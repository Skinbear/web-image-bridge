#!/usr/bin/env node
/**
 * MCP stdio smoke test for dist/mcp-server.js.
 *
 *   node scripts/mcp-smoke.mjs          initialize + tools/list + an invalid call (no browser)
 *   node scripts/mcp-smoke.mjs --auth   also a real check_web_image_auth call (opens the shared browser)
 *
 * Fails when stdout carries anything but JSON-RPC 2.0 lines, when the tool schemas drift,
 * when invalid arguments are not rejected, or when the server does not exit after stdin closes.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = path.join(root, 'dist', 'mcp-server.js');
const withAuth = process.argv.includes('--auth');

const results = [];
const check = (name, ok, info = '') => {
  results.push({ name, ok, info });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  — ${info}` : ''}\n`);
};

const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } });
let stdoutRaw = '';
let stderrRaw = '';
const messages = [];
const waiters = new Map();
let buf = '';
child.stdout.setEncoding('utf-8');
child.stdout.on('data', (chunk) => {
  stdoutRaw += chunk;
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, '');
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      messages.push({ invalid: line });
      continue;
    }
    messages.push(msg);
    if (msg.id !== undefined && waiters.has(msg.id)) {
      waiters.get(msg.id)(msg);
      waiters.delete(msg.id);
    }
  }
});
child.stderr.setEncoding('utf-8');
child.stderr.on('data', (c) => (stderrRaw += c));
const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));

const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
const request = (id, method, params, timeoutMs = 15_000) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for response to ${method}`)), timeoutMs);
    waiters.set(id, (m) => {
      clearTimeout(t);
      resolve(m);
    });
    send({ jsonrpc: '2.0', id, method, params });
  });

let failed = false;
try {
  // 1. initialize
  const init = await request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'wib-smoke', version: '1.0.0' },
  });
  check('initialize returns serverInfo web-image-bridge', init.result?.serverInfo?.name === 'web-image-bridge', `version ${init.result?.serverInfo?.version}`);
  check('initialize advertises tools capability', !!init.result?.capabilities?.tools);
  check('server instructions present', typeof init.result?.instructions === 'string' && init.result.instructions.length > 20);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 2. tools/list
  const list = await request(2, 'tools/list', {});
  const tools = list.result?.tools ?? [];
  const names = tools.map((t) => t.name).sort();
  check('exactly two tools', JSON.stringify(names) === JSON.stringify(['check_web_image_auth', 'generate_web_image']), names.join(', '));

  const gen = tools.find((t) => t.name === 'generate_web_image');
  const gp = gen?.inputSchema?.properties ?? {};
  const expected = ['provider', 'allow_fallback', 'prompt', 'output_dir', 'filename', 'reference_images', 'aspect_ratio', 'mode', 'timeout_ms', 'polish_prompt', 'return_preview'];
  check('generate_web_image has all parameters', expected.every((k) => k in gp), Object.keys(gp).join(', '));
  check('generate_web_image requires only prompt', JSON.stringify(gen?.inputSchema?.required ?? []) === JSON.stringify(['prompt']), JSON.stringify(gen?.inputSchema?.required));
  check('provider enum = auto | chatgpt | gemini, default auto', JSON.stringify(gp.provider?.enum) === JSON.stringify(['auto', 'chatgpt', 'gemini']) && gp.provider?.default === 'auto');
  check('allow_fallback is a boolean, default true', gp.allow_fallback?.type === 'boolean' && gp.allow_fallback?.default === true);
  check('aspect_ratio has a W:H pattern', typeof gp.aspect_ratio?.pattern === 'string');
  check('timeout_ms bounded 30000..900000', gp.timeout_ms?.minimum === 30000 && gp.timeout_ms?.maximum === 900000);
  check('reference_images is a string array', gp.reference_images?.type === 'array' && gp.reference_images?.items?.type === 'string');
  const op = gen?.outputSchema?.properties ?? {};
  check('generate_web_image declares outputSchema with routing fields', ['savedFiles', 'actualProvider', 'attemptedProviders', 'fallbackReason'].every((k) => k in op));
  check('descriptions are bilingual', /[\u4e00-\u9fff]/.test(gen?.description ?? '') && /[A-Za-z]{4,}/.test(gen?.description ?? ''));

  const auth = tools.find((t) => t.name === 'check_web_image_auth');
  check('check_web_image_auth provider enum = gemini | chatgpt | all', JSON.stringify(auth?.inputSchema?.properties?.provider?.enum) === JSON.stringify(['gemini', 'chatgpt', 'all']));
  check('check_web_image_auth has no required params', !(auth?.inputSchema?.required ?? []).length);

  // 3. invalid arguments are rejected before any browser work
  const t0 = Date.now();
  const bad = await request(3, 'tools/call', {
    name: 'generate_web_image',
    arguments: { provider: 'gemini', prompt: 'x', output_dir: 'relative\\dir', aspect_ratio: 'wide' },
  });
  const badText = JSON.stringify(bad);
  check(
    'invalid arguments rejected quickly',
    (bad.error !== undefined || bad.result?.isError === true) && /output_dir|aspect_ratio/.test(badText) && Date.now() - t0 < 3000,
    (bad.error?.message ?? bad.result?.content?.[0]?.text ?? '').split('\n')[0].slice(0, 120),
  );

  // 4. optional real auth check
  if (withAuth) {
    const res = await request(4, 'tools/call', { name: 'check_web_image_auth', arguments: { provider: 'all' } }, 150_000);
    const text = res.result?.content?.[0]?.text ?? '';
    let report = null;
    try {
      report = JSON.parse(text);
    } catch {
      /* error text */
    }
    check('check_web_image_auth returns a report', !!report && !res.result?.isError, report ? report.summary : text.split('\n')[0]);
    if (report) process.stdout.write(`      status: ${JSON.stringify(report.status)}  browser: ${report.browser?.name}  profile: ${report.profileDir}\n`);
  }
} catch (e) {
  failed = true;
  check('protocol exchange', false, e.message);
}

// 5. graceful shutdown on stdin close
child.stdin.end();
const exit = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 15_000))]);
check('server exits by itself after stdin closes', exit !== null && exit.code === 0, exit ? `code ${exit.code}` : 'still running after 15 s');
if (exit === null) child.kill();

// 6. stdout hygiene
const invalid = messages.filter((m) => m.invalid !== undefined || m.jsonrpc !== '2.0');
check('stdout carries only JSON-RPC 2.0 lines', invalid.length === 0 && buf.trim() === '', invalid.length ? `noise: ${JSON.stringify(invalid[0]).slice(0, 120)}` : `${messages.length} messages, ${stdoutRaw.length} bytes`);

if (withAuth) {
  const runFile = path.join(os.homedir(), '.web-image-bridge', 'run', 'browser-msedge.json');
  await new Promise((r) => setTimeout(r, 1500));
  process.stdout.write(`      shared browser after shutdown: ${fs.existsSync(runFile) ? 'still running (another task holds a lock, or keeper will close it when idle)' : 'closed'}\n`);
}
process.stdout.write(`      (server stderr: ${stderrRaw.split('\n').filter(Boolean).length} log lines — never on stdout)\n`);

const bad = results.filter((r) => !r.ok);
process.stdout.write(`\n${bad.length || failed ? `FAILED: ${bad.length} check(s)` : `ALL ${results.length} CHECKS PASSED`}\n`);
process.exit(bad.length || failed ? 1 : 0);
