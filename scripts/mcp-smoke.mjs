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

const env = { ...process.env };
if (!withAuth) {
  // Even a validation regression must not submit a prompt from a protocol test.
  delete env.BROWSER_CDP_URL;
  env.BROWSER_PATH = path.join(root, 'test', 'no-browser-for-mcp-smoke');
  env.LOG_LEVEL = 'error';
}
const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'pipe'], env });
let checked = [];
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
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      messages.push({ invalid: line });
      continue;
    }
    messages.push(msg);
    if (msg?.id !== undefined && waiters.has(msg.id)) {
      waiters.get(msg.id)(msg);
      waiters.delete(msg.id);
    }
  }
});
child.stderr.setEncoding('utf-8');
child.stderr.on('data', (c) => (stderrRaw += c));
const exited = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));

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
  check('exactly the expected tools', JSON.stringify(names) === JSON.stringify([
    'cancel_media_task', 'check_media_auth', 'check_web_image_auth', 'generate_web_image', 'generate_web_video', 'get_media_task', 'query_web_image_studio', 'update_web_image_studio',
  ]), names.join(', '));

  const gen = tools.find((t) => t.name === 'generate_web_image');
  const gp = gen?.inputSchema?.properties ?? {};
  const expected = [
    'provider', 'allow_fallback', 'prompt', 'output_dir', 'filename', 'reference_images', 'aspect_ratio', 'mode', 'model', 'resolution', 'count', 'timeout_ms', 'return_preview',
  ];
  check('generate_web_image has exactly the expected parameters', Object.keys(gp).length === expected.length && expected.every((k) => k in gp), Object.keys(gp).join(', '));
  check('generate_web_image requires only prompt', JSON.stringify(gen?.inputSchema?.required ?? []) === JSON.stringify(['prompt']), JSON.stringify(gen?.inputSchema?.required));
  check('provider enum = auto | chatgpt | gemini | flow | muse, default auto', JSON.stringify(gp.provider?.enum) === JSON.stringify(['auto', 'chatgpt', 'gemini', 'flow', 'muse']) && gp.provider?.default === 'auto');
  check('nothing chooses a model or more than one picture by itself', ['model', 'resolution', 'count'].every((k) => gp[k]?.default === undefined) && gp.count?.maximum === 4);
  check('allow_fallback is an optional boolean: the saved setting applies when it is left out', gp.allow_fallback?.type === 'boolean' && gp.allow_fallback?.default === undefined);
  check('aspect_ratio has a W:H pattern', typeof gp.aspect_ratio?.pattern === 'string');
  check('timeout_ms bounded 30000..900000', gp.timeout_ms?.minimum === 30000 && gp.timeout_ms?.maximum === 900000);
  check('reference_images is a string array of up to 14', gp.reference_images?.type === 'array' && gp.reference_images?.items?.type === 'string' && gp.reference_images?.maxItems === 14);
  const op = gen?.outputSchema?.properties ?? {};
  check('generate_web_image declares outputSchema with routing fields', ['savedFiles', 'actualProvider', 'attemptedProviders', 'fallbackReason'].every((k) => k in op));
  check('generate_web_image returns ready-made markdown', 'markdown' in op && /markdown[^。]*原样粘贴/.test(gen?.description ?? ''));
  check('generate_web_image states how to write the prompt', /提示词润色：已(开启|关闭)。/.test(gen?.description ?? ''));
  check('generate_web_image names the channel of the user, and leaves it to them', /默认生图渠道|生图渠道都已/.test(gen?.description ?? '') && /用户自己明确要求.*"flow"/.test(gen?.description ?? '') && /超时.*先问用户/.test(gen?.description ?? ''));
  check('descriptions are bilingual', /[\u4e00-\u9fff]/.test(gen?.description ?? '') && /[A-Za-z]{4,}/.test(gen?.description ?? ''));

  const video = tools.find((t) => t.name === 'generate_web_video');
  const vp = video?.inputSchema?.properties ?? {};
  const wanted = [
    'provider', 'prompt', 'reference_files', 'first_frame', 'last_frame', 'aspect_ratio', 'duration_seconds', 'resolution', 'model', 'mode', 'count', 'dry_run', 'max_credits',
    'idempotency_key', 'project_url', 'wait_seconds', 'output_dir', 'filename', 'timeout_ms', 'return_preview',
  ];
  check('generate_web_video has exactly the expected parameters', Object.keys(vp).length === wanted.length && wanted.every((k) => k in vp), Object.keys(vp).join(', '));
  check('generate_web_video requires only prompt', JSON.stringify(video?.inputSchema?.required ?? []) === JSON.stringify(['prompt']));
  check('generate_web_video provider enum = auto | flow | muse | gemini, default auto', JSON.stringify(vp.provider?.enum) === JSON.stringify(['auto', 'flow', 'muse', 'gemini']) && vp.provider?.default === 'auto');
  check('generate_web_video says who made it', 'provider' in (video?.outputSchema?.properties ?? {}));
  check('duration_seconds bounded 3..30', vp.duration_seconds?.minimum === 3 && vp.duration_seconds?.maximum === 30);
  const vo = video?.outputSchema?.properties ?? {};
  check('generate_web_video can answer "running" and says how to go on', JSON.stringify(vo.status?.enum) === JSON.stringify(['done', 'running', 'dry_run', 'canceled']) && /get_media_task（job_id 原样填）继续等/.test(video?.description ?? ''));
  check('generate_web_video tells what it has cost', ['job_id', 'charged', 'estimatedCredits', 'project_url'].every((k) => k in vo) && /绝对不要再提交一次/.test(video?.description ?? ''));
  const task = tools.find((t) => t.name === 'get_media_task');
  const cancel = tools.find((t) => t.name === 'cancel_media_task');
  const waits = (tool) => {
    const { default: usual, minimum, maximum } = tool?.inputSchema?.properties?.wait_seconds ?? {};
    return usual === 35 && minimum === 1 && maximum === 45;
  };
  check('a call for a video waits 35 s, 45 s at the most', waits(video) && waits(task));
  check('get_media_task takes job_id or project_url, and never submits', ['job_id', 'project_url'].every((k) => k in (task?.inputSchema?.properties ?? {})) && !(task?.inputSchema?.required ?? []).length && /绝不会重新提交/.test(task?.description ?? ''));
  check('cancel_media_task says that credits are not refunded', JSON.stringify(cancel?.inputSchema?.required) === '["job_id"]' && /不会因为取消而退回/.test(cancel?.description ?? '') && cancel?.annotations?.destructiveHint === true);
  check('generate_web_video names the channel of the user', /默认视频渠道|视频渠道都已/.test(video?.description ?? ''));
  check('generate_web_video states how to write the prompt', /提示词润色：已(开启|关闭)。/.test(video?.description ?? ''));

  const auth = tools.find((t) => t.name === 'check_web_image_auth');
  const alias = tools.find((t) => t.name === 'check_media_auth');
  check('check_web_image_auth provider enum = gemini | chatgpt | muse | flow | all', JSON.stringify(auth?.inputSchema?.properties?.provider?.enum) === JSON.stringify(['gemini', 'chatgpt', 'muse', 'flow', 'all']));
  check('check_media_auth is the same tool', JSON.stringify(alias?.inputSchema) === JSON.stringify(auth?.inputSchema) && alias?.annotations?.readOnlyHint === true);
  check('check_web_image_auth has no required params', !(auth?.inputSchema?.required ?? []).length);

  // The page in Claude names these tools; it may only look without asking the user when a tool is marked read-only.
  const query = tools.find((t) => t.name === 'query_web_image_studio');
  const update = tools.find((t) => t.name === 'update_web_image_studio');
  const ops = (tool) => tool?.inputSchema?.properties?.op?.enum ?? [];
  check('query_web_image_studio only reads', query?.annotations?.readOnlyHint === true && JSON.stringify(ops(query)) === JSON.stringify(['state', 'list_images', 'check_login', 'list_models', 'check_update', 'images']), ops(query).join(', '));
  check('update_web_image_studio is marked as changing things', update?.annotations?.readOnlyHint === false && ['generate', 'delete_images', 'save_settings', 'resume_flow', 'login', 'logout', 'update'].every((op) => ops(update).includes(op)), ops(update).join(', '));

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

  // Check individual arguments with browser startup disabled.
  if (!withAuth) {
    const notMedia = path.join(root, 'package.json');
    for (const [id, field, args, name = 'generate_web_image'] of [
      [5, 'prompt', { prompt: '   ' }],
      [6, 'aspect_ratio', { prompt: 'x', aspect_ratio: '0:3' }],
      [7, 'reference_images', { prompt: 'x', reference_images: [notMedia] }],
      [8, 'output_dir', { prompt: 'x', output_dir: notMedia }],
      [9, 'aspect_ratio', { prompt: 'x', aspect_ratio: '3:2' }, 'generate_web_video'],
      [10, 'duration_seconds', { prompt: 'x', duration_seconds: 31 }, 'generate_web_video'],
      [11, 'reference_files', { prompt: 'x', reference_files: [notMedia] }, 'generate_web_video'],
      [12, 'provider', { prompt: 'x', provider: 'chatgpt' }, 'generate_web_video'],
      [13, 'wait_seconds', { prompt: 'x', wait_seconds: 60 }, 'generate_web_video'],
      [14, 'count', { prompt: 'x', count: 5 }],
      [15, 'mode', { prompt: 'x', provider: 'flow', mode: 'frames' }, 'generate_web_video'],
      [16, 'model', { prompt: 'x', provider: 'muse', model: 'veo-3.1-lite' }, 'generate_web_video'],
      [17, 'project_url', { project_url: 'https://flow.google.com.evil.example/project/a' }, 'get_media_task'],
      [18, 'job_id', { job_id: '../../settings' }, 'get_media_task'],
      [19, 'job_id', { job_id: 'zzzzzzzzzzzz' }, 'cancel_media_task'],
    ]) {
      const reply = await request(id, 'tools/call', { name, arguments: args });
      const message = reply.error?.message ?? reply.result?.content?.[0]?.text ?? '';
      const schemaError = (reply.error?.code === -32602 || message.startsWith('MCP error -32602')) && message.includes(field);
      const ok = schemaError || (reply.result?.isError && message.startsWith('[INVALID_INPUT]'));
      check(`${name} rejects invalid ${field} before starting a browser`, !!ok, ok ? '' : JSON.stringify(reply).slice(0, 450));
    }
  }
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
    if (report) {
      checked = Object.values(report.profiles ?? {}).map((profile) => path.basename(profile));
      process.stdout.write(`      status: ${JSON.stringify(report.status)}  browser: ${report.browser?.name}  profiles: ${JSON.stringify(report.profiles)}\n`);
    }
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
const invalid = messages.filter((m) => m?.jsonrpc !== '2.0');
check('stdout carries only JSON-RPC 2.0 lines', invalid.length === 0 && buf === '', invalid.length ? `noise: ${JSON.stringify(invalid[0]).slice(0, 120)}` : `${messages.length} messages, ${Buffer.byteLength(stdoutRaw)} bytes`);

if (checked.length) {
  await new Promise((r) => setTimeout(r, 1500));
  const left = checked.filter((id) => fs.existsSync(path.join(os.homedir(), '.web-image-bridge', 'run', `browser-${id}.json`)));
  process.stdout.write(`      shared browsers after shutdown: ${left.length ? left.join(', ') + ' still running (another task holds a lock, or its keeper will close it when idle)' : 'closed'}\n`);
}
process.stdout.write(`      (server stderr: ${stderrRaw.split('\n').filter(Boolean).length} log lines — never on stdout)\n`);

const bad = results.filter((r) => !r.ok);
process.stdout.write(`\n${bad.length || failed ? `FAILED: ${bad.length} check(s)` : `ALL ${results.length} CHECKS PASSED`}\n`);
process.exit(bad.length || failed ? 1 : 0);
