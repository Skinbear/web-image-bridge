/**
 * Optional integration test against loopback fixtures, using the locally installed Chromium.
 * No account, provider requests or generated content. The keeper inherits the temporary home.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dropLoads } from './dropped.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = (name) => path.join(root, 'dist', name + '.js');
const oldId = '11111111-1111-1111-1111-111111111111';
const newId = '22222222-2222-2222-2222-222222222222';
/** Two tasks never take the same conversation. */
const laterId = '42222222-2222-2222-2222-222222222222';

// Exercise the real bundled selectors against both types of model pickers.
function picker(chatgpt) {
  return chatgpt ? `
    <button aria-label="选择 ChatGPT 模型" onclick="menu.hidden=false;models.hidden=true">Picker</button>
    <div role="menu" id="menu" hidden>
      <button data-model-picker-view-toggle="true" onclick="models.hidden=false">选择模型</button>
      <div id="models" hidden>
        <button role="menuitemradio" aria-disabled="true">Locked</button>
        <button role="menuitemradio" onclick="model='wrong'">Test Plus</button>
        <button role="menuitemradio" onclick="model='Test'">Test</button>
      </div>
      <button data-reasoning-slider="true" onkeydown="adjust(event)">
        <span role="slider" id="value" aria-valuemin="0" aria-valuemax="4" aria-valuenow="0">强度</span>
      </button>
    </div>` : `
    <button data-test-id="bard-mode-menu-button" onclick="menu.hidden=false;levels.hidden=true">Picker</button>
    <div role="menu" id="menu" hidden>
      <button role="menuitemradio" data-mode-id="auto">自动</button>
      <button role="menuitemradio" data-mode-id="neon" onclick="model='Neon'">
        <gem-menu-item-content><div></div><div>更深入的分析<div>Neon</div></div></gem-menu-item-content>
      </button>
      <button role="menuitemradio" data-mode-id="upsell_ultra">Locked</button>
      <button role="menuitem" value="thinking_level" onclick="levels.hidden=false">思考等级</button>
      <div id="levels" hidden>
        <button role="menuitemradio" onclick="strength=1">低<div>高效</div></button>
        <button role="menuitemradio" onclick="strength=3">高<div>超级详尽</div></button>
      </div>
    </div>`;
}

/** A page that is still loading: no picker at all, one that ignores the first click, or a composer that is drawn again and loses its file. */
function fixture(chatgpt, loading) {
  // The old gallery image and small preview must never win over the actual download.
  return `<!DOCTYPE html><meta charset="utf-8">
    <textarea hidden></textarea><textarea id="prompt"></textarea>
    ${loading === 'no picker' ? '' : picker(chatgpt)}
    <form><input type="file"></form>
    <button id="send" onclick="submitPrompt()">Send</button>
    <a href="/c/${oldId}">History</a><div id="results"></div>
    <script>
      let model, strength = 0, ignore = ${loading === 'first click lost'};
      const form = document.querySelector('form');
      const attach = () => form.firstChild.addEventListener('change', e => {
        const img = new Image();
        img.src = URL.createObjectURL(e.target.files[0]);
        form.append(img);
      });
      if (${loading === 'file lost'}) setTimeout(() => { form.innerHTML = '<input type="file">'; attach(); }, 3000);
      else attach();
      document.addEventListener('click', e => {
        if (ignore && e.target.dataset.testId) { ignore = false; e.stopPropagation(); }
      }, true);
      function adjust(e) {
        if(e.key === 'ArrowRight') strength++;
        if(e.key === 'ArrowLeft') strength--;
        document.querySelector('#value').setAttribute('aria-valuenow', strength);
      }
      document.addEventListener('keydown', e => { if(e.key === 'Escape') menu.hidden = true; });
      function png(size) {
        const c = document.createElement('canvas');
        c.width = c.height = size;
        const ctx = c.getContext('2d');
        for(let i = 0; i < size; i++){
          ctx.fillStyle = 'rgb(' + i % 256 + ',20,180)';
          ctx.fillRect(i,0,1,size);
        }
        return c.toDataURL();
      }
      function show(size, full, original = true) {
        const img = new Image();
        img.src = png(size);
        const a = document.createElement('a');
        a.href = png(full); a.textContent = 'Download'; a.download = 'test.png';
        results.append(img, ...(original ? [a] : []));
      }
      async function submitPrompt(){
        const prompt = document.querySelector('#prompt').value;
        const batch = prompt === 'parallel fixture';
        const files = form.querySelectorAll('img').length;
        if (files !== (prompt === 'reference fixture' ? 1 : 0)) { fetch('/bad-files', {method: 'POST'}); return; }
        if ((batch || prompt === 'slow fixture') && (!menu.hidden || model !== (location.pathname === '/images' ? 'Test' : 'Neon') || strength !== 3)) {
          fetch('/bad-picker', {method: 'POST'});
          return;
        }
        document.querySelector('#prompt').value = '';
        fetch('/sent' + location.pathname, {method: 'POST'});
        if(location.pathname === '/images') {
          if(prompt === 'quota fixture') { fetch('/quota', {method: 'POST'}); return; }
          show(640, 640);
          const a = document.createElement('a');
          const id = batch ? await (await fetch('/claim')).text() : '${loading === 'file lost' ? laterId : newId}';
          a.href = '/c/' + id; a.textContent = 'New'; document.body.append(a);
        } else if(batch) {
          const size = Number(await (await fetch('/draw/gemini', {method: 'POST'})).text());
          show(512, size);
        } else show(512, 1024, prompt !== 'no download');
      }
      if(['/c/${newId}', '/c/${laterId}'].includes(location.pathname)) show(768, 768);
      if(location.pathname.startsWith('/c/3333333')) {
        fetch('/draw/chatgpt', {method: 'POST'}).then(r => r.text()).then(size => show(Number(size), Number(size)));
      }
    </script>`;
}

test('isolated CLI, MCP and studio share a headless browser for each platform, follow new conversations and download originals', { timeout: 240_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-browser-'));
  const prelude = path.join(home, 'home.cjs');
  const file = path.join(home, 'selectors.json');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  const env = {
    ...process.env, NODE_OPTIONS: '--require ' + JSON.stringify(prelude),
    WIB_SELECTORS: file, WIB_UPDATE_CHECK: '0', BROWSER_IDLE_MS: '30000', WEB_IMAGE_OUTPUT_DIR: home, LOG_LEVEL: 'warn',
    QUOTA_COOLDOWN_MINUTES: '20',
    PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_VISIBILITY: 'headless', SHOW_BROWSER: '0',
  };
  for (const k of ['BROWSER_CDP_URL', 'GEMINI_VISIBILITY', 'CHATGPT_VISIBILITY', 'MUSE_VISIBILITY', 'WIB_DEBUG', 'WIB_SERIAL', 'PROMPT_POLISH']) delete env[k];
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [dist('cli'), ...args], {
    env, encoding: 'utf-8', windowsHide: true, timeout: 100_000,
  })).stdout;
  const drawing = { '/draw/gemini': [], '/draw/chatgpt': [] };
  let claims = 0;
  let pickerFailures = 0;
  let fileFailures = 0;
  const guestPages = [];
  /** What the next pages lack, one entry per page. */
  const loading = [];
  /** What the browsers have sent to the two sites. Both are on one host: in one profile, each would get both cookies. */
  const cookies = { '/images': new Set(), '/image': new Set() };
  /** The connection drops twice for each page, also for the chat of ChatGPT, which is opened after sending. */
  const { left, drop } = dropLoads({ '/images': 2, '/image': 2, ['/c/' + newId]: 2 });
  /** The pages that have sent a prompt. */
  const prompts = [];
  const server = http.createServer((req, res) => {
    if (drop(req)) return;
    if (req.url.startsWith('/sent/')) {
      prompts.push(req.url.slice('/sent'.length));
      res.end();
      return;
    }
    if (req.url.startsWith('/guest/')) {
      guestPages.push(req.url);
      const signIn = req.url.endsWith('gemini') ? '<a href="https://accounts.google.com/v3/signin">Sign in</a>' : '<header><button>登录</button></header>';
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<textarea></textarea><script>setTimeout(() => document.body.insertAdjacentHTML('beforeend', '${signIn}'), 250)</script>`);
      return;
    }
    if (req.url === '/bad-picker') pickerFailures++;
    if (req.url === '/bad-files') fileFailures++;
    if (req.url === '/claim') {
      res.end('3333333' + ++claims + '-3333-3333-3333-333333333333');
      return;
    }
    // No page sees a result until every sibling has submitted its own request.
    // Give each result a different width so cross-page downloads are detectable.
    if (req.method === 'POST' && Object.hasOwn(drawing, req.url)) {
      const group = drawing[req.url];
      group.push(res);
      if (group.length === (req.url === '/draw/gemini' ? 4 : 2)) {
        group.forEach((response, i) => response.end(String(900 + i)));
      }
      return;
    }
    if (req.url === '/quota' && req.method === 'POST') {
      res.writeHead(429, { 'Retry-After': '60' });
      res.end();
      return;
    }
    if (cookies[req.url]) {
      cookies[req.url].add(req.headers.cookie);
      res.setHeader('Set-Cookie', `account=${req.url.slice(1)}; Max-Age=3600`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(fixture(req.url === '/images', /^\/images?$/.test(req.url) ? loading.shift() : undefined));
  });
  const client = new Client({ name: 'wib-local-test', version: '1' });
  let isolated = false;
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const common = {
      promptInput: ['textarea'], sendButton: ['#send'], loggedOutIndicators: [], busyIndicators: [],
      responseContainer: ['#results'], generatedImage: ['#results img'], conversationLinks: ['a[href]'],
      fileInput: ['form input'], uploadStrategy: ['input'], uploadPreview: ["form img[src^='blob:']"],
      downloadContainer: [], downloadButton: ['#results a'], errorTexts: [], fullSizeUrlRewrite: [],
      timeouts: { navigationMs: 10000, promptReadyMs: 3000, controlsMs: 1500, submitMs: 3000, generateMs: 12000, stableMs: 100, pollMs: 60, pauseMs: 50 },
    };
    const bundled = JSON.parse(fs.readFileSync(path.join(root, 'config', 'selectors.json'), 'utf-8').replace(/^\uFEFF/, ''));
    const menus = (p) => Object.fromEntries(Object.entries(bundled[p]).filter(([k]) => /^(mode|reasoning)/.test(k)));
    fs.writeFileSync(file, JSON.stringify({
      gemini: { ...common, ...menus('gemini'), url: origin + '/image', nativeDownload: true },
      chatgpt: { ...common, ...menus('chatgpt'), url: origin + '/images', quotaHttpPatterns: ['/quota$'] },
    }), 'utf-8');
    const status = async () => JSON.parse(await cli('status', '--json'));
    const info = await status();
    assert.match(JSON.parse(await cli('config', '--json')).promptRule, /已关闭.*原话一字不改/);
    // Videos have a default platform of their own.
    assert.match(await cli('config', '--video-provider', 'Gemini'), /^provider +auto [^]*^videos +gemini \(switched on: gemini, flow, muse\)$/m);
    await assert.rejects(cli('config', '--video-provider', 'chatgpt'), /expected auto\|flow\|muse\|gemini/);
    assert.equal(JSON.parse(await cli('config', '--json')).preferredVideoProvider, 'gemini');
    assert.match(await cli('config', '--video-provider', 'auto'), /^videos +auto \(switched on: flow, muse, gemini\)$/m);
    assert.equal(info.appHome, path.join(home, '.web-image-bridge'));
    assert.deepEqual(info.sharedBrowser, { chatgpt: 'never used', gemini: 'never used', flow: 'never used', muse: 'never used' });
    isolated = true;
    // What the browser would do with a file that nobody takes. Never the real folder of whoever runs this test.
    const stray = path.join(home, 'stray');
    fs.mkdirSync(stray);
    for (const profile of [info.profiles.chatgpt, info.profiles.gemini]) {
      const preferences = path.join(profile, 'Default', 'Preferences');
      fs.mkdirSync(path.dirname(preferences), { recursive: true });
      fs.writeFileSync(preferences, JSON.stringify({ download: { default_directory: stray }, savefile: { default_directory: stray } }), 'utf-8');
    }
    // Both guest pages show the composer before the sign-in link. Use the real
    // bundled login selectors, with all requests confined to loopback.
    const normalConfig = fs.readFileSync(file, 'utf-8');
    const guests = Object.fromEntries(['gemini', 'chatgpt'].map((p) => [p, {
      ...common, url: origin + '/guest/' + p, loggedOutStrongIndicators: bundled[p].loggedOutStrongIndicators,
      timeouts: { ...common.timeouts, promptReadyMs: 7000 },
    }]));
    fs.writeFileSync(file, JSON.stringify(guests), 'utf-8');
    for (const p of ['chatgpt', 'gemini']) {
      const guest = JSON.parse(await cli('status', '--check', '-P', p, '--json'));
      assert.deepEqual(guest.login, { [p]: 'logged_out' });
      assert.deepEqual(guestPages.splice(0), ['/guest/' + p]);
    }
    fs.writeFileSync(file, normalConfig, 'utf-8');
    const results = await Promise.all(['chatgpt', 'gemini'].map(async (p) => {
      const json = JSON.parse(await cli('gen', '-p', 'test', '-P', p, '--no-fallback', '-f', 'same', '--json'));
      assert.equal(json.actualProvider, p);
      assert.equal(json.images[0].width, p === 'gemini' ? 1024 : 768);
      assert.equal(fs.statSync(json.savedFiles[0]).size, json.images[0].bytes);
      const address = /^!\[test\]\(<(.+)>\)$/.exec(json.markdown)[1];
      assert.ok(!address.includes('\\') && fs.existsSync(decodeURIComponent(address)), json.markdown);
      return json.savedFiles[0];
    }));
    assert.notEqual(results[0], results[1]);
    assert.deepEqual([Object.values(left), prompts.sort()], [[0, 0, 0], ['/image', '/images']], 'pages are loaded again, prompts go out once');
    const running = await status();
    const { chatgpt, gemini, muse } = running.sharedBrowser;
    assert.deepEqual([chatgpt.visibility, gemini.visibility, muse], ['headless', 'headless', 'never used']);
    assert.equal(new Set([chatgpt.browserPid, gemini.browserPid, chatgpt.profileDir, gemini.profileDir]).size, 4, 'two browsers at the same time');
    assert.deepEqual(running.runningTasks, []);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [dist('mcp-server')], env }));
    const auth = await client.callTool({ name: 'check_web_image_auth', arguments: {} });
    assert.equal(JSON.parse(auth.content[0].text).allLoggedIn, true);
    assert.deepEqual((await status()).sharedBrowser, running.sharedBrowser, 'the same browsers');
    const image = await client.callTool({ name: 'generate_web_image', arguments: { provider: 'chatgpt', prompt: 'quota fixture', return_preview: true } });
    assert.deepEqual(image.structuredContent?.attemptedProviders, ['chatgpt', 'gemini'], image.content[0].text);
    assert.match(image.structuredContent.fallbackReason, /ChatGPT.*1 分钟/);
    assert.ok((await status()).quotaCooldown.chatgpt);
    assert.equal(image.structuredContent?.images[0].width, 1024, image.content[0].text);
    assert.equal(image.content[1]?.mimeType, 'image/jpeg');

    // A client that runs out of time asks again: it gets the picture that is being drawn. Only its own wait may differ.
    const sentSoFar = prompts.length;
    const clock = new AbortController();
    const wish = { provider: 'gemini', prompt: 'no download', filename: 'once' };
    const draw = (more, options) => client.callTool({ name: 'generate_web_image', arguments: { ...wish, ...more } }, undefined, options);
    await assert.rejects(draw({}, { signal: clock.signal, onprogress: () => clock.abort() }));
    const caughtUp = await draw({ timeout_ms: 300_000 });
    assert.match(caughtUp.structuredContent?.savedFiles[0] ?? '', /once\.png$/, caughtUp.content[0].text);
    assert.equal(prompts.length - sentSoFar, 1, 'one wish, one picture');
    // This page has no button for the original.
    assert.equal(caughtUp.structuredContent.images[0].width, 512);
    assert.match(caughtUp.structuredContent.warning ?? '', /^没能下载原图，.*Gemini/);
    // Two at once are two wishes.
    const pair = await Promise.all([0, 1].map(() => draw({ prompt: 'two at once' })));
    assert.ok(pair.every((made) => made.structuredContent.warning === undefined));
    assert.equal(new Set([caughtUp, ...pair].map((made) => made.structuredContent.savedFiles[0])).size, 3);
    assert.equal(prompts.length - sentSoFar, 3);
    // What fails when nobody waits any more is at least told in the log.
    const gone = new AbortController();
    await assert.rejects(draw({ provider: 'chatgpt', allow_fallback: false, prompt: 'quota fixture' }, { signal: gone.signal, onprogress: () => gone.abort() }));
    const logs = path.join(home, '.web-image-bridge', 'logs');
    const noted = () => fs.readdirSync(logs).some((name) => /generate_web_image failed after its client gave up ProviderError: chatgpt/.test(fs.readFileSync(path.join(logs, name), 'utf-8')));
    for (const end = Date.now() + 15_000; !noted() && Date.now() < end;) await new Promise((r) => setTimeout(r, 100));
    assert.ok(noted(), 'a failure that nobody was told of');

    // The studio service: Claude's page works through these two tools, and every earlier result is in the library.
    const studio = async (tool, op, params = {}) => {
      const reply = await client.callTool({ name: tool + '_web_image_studio', arguments: { op, params } });
      assert.ok(!reply.isError, reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    };
    assert.equal((await studio('query', 'list_images')).total, 6);
    const [{ id }] = await studio('update', 'generate', { prompt: 'studio fixture', provider: 'gemini' });
    let state;
    let job;
    do {
      state = await studio('query', 'state', { since: state?.rev, waitMs: 5000 });
      job = state.jobs.find((j) => j.id === id);
    } while (['queued', 'running'].includes(job.status));
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    assert.match(state.settings.promptRule, /已关闭.*原话一字不改/);
    assert.equal(state.images[job.images[0]].width, 1024);
    assert.equal(state.channels.find((c) => c.id === 'gemini').login, 'logged_in');
    const thumbs = await studio('query', 'images', { ids: [...job.images, 'missing000'], size: 'thumb', encoding: 'base64' });
    assert.equal(thumbs.missing000, null);
    assert.match(thumbs[job.images[0]], /^data:image\/jpeg;base64,/);
    await studio('update', 'delete_images', { ids: job.images, keepFiles: true });
    assert.equal((await studio('query', 'list_images', { query: 'studio' })).total, 0);
    assert.ok(fs.existsSync(state.images[job.images[0]].path));

    for (const [provider, count] of [['gemini', 4], ['chatgpt', 2]]) {
      const models = await studio('query', 'list_models', { provider });
      assert.deepEqual(models, provider === 'gemini' ? ['自动', 'Neon'] : ['Test Plus', 'Test']);
      const saved = await studio('update', 'save_settings', { imageModels: { [provider]: models[1] } });
      assert.equal(saved.imageModels[provider], models[1]);
      // The service should apply each saved model even if the client sends only a reasoning level.
      const jobs = await studio('update', 'generate', { prompt: 'parallel fixture', provider, count, allowFallback: false, reasoning: 'high' });
      const batchId = jobs[0].batchId;
      assert.ok(batchId);
      const refused = await client.callTool({ name: 'update_web_image_studio', arguments: { op: 'logout', params: { provider } } });
      assert.match(refused.content[0].text, /还有生成任务在运行/);
      let batch;
      do {
        state = await studio('query', 'state', { since: state.rev, waitMs: 5000 });
        batch = state.jobs.filter((j) => j.batchId === batchId);
      } while (batch.some((j) => ['queued', 'running'].includes(j.status)));
      assert.equal(batch.length, count);
      assert.equal(pickerFailures, 0, 'each submission used the correct model and reasoning control');
      for (const j of batch) {
        assert.equal(j.status, 'done', JSON.stringify(j.error));
        assert.equal(j.provider, provider);
        assert.equal(j.images.length, 1);
      }
      const images = batch.map((j) => state.images[j.images[0]]);
      assert.equal(new Set(images.map((i) => i.path)).size, count);
      assert.deepEqual(images.map((i) => i.width).sort(), Array.from({ length: count }, (_, i) => 900 + i));
      // The service makes thumbnails after publishing the results. Let its preview
      // lock drain before testing that MCP can shut down an idle browser.
      const previews = await studio('query', 'images', { ids: images.map((i) => i.id), size: 'thumb', encoding: 'base64' });
      for (const image of images) assert.match(previews[image.id], /^data:image\/jpeg;base64,/);
    }
    assert.equal(claims, 2);
    const finished = async (request) => {
      const [{ id }] = await studio('update', 'generate', { provider: 'gemini', ...request });
      do {
        state = await studio('query', 'state', { since: state.rev, waitMs: 5000 });
        job = state.jobs.find((j) => j.id === id);
      } while (['queued', 'running'].includes(job.status));
      return job;
    };
    const invalid = await finished({ mode: 'Locked', prompt: 'wrong model' });
    assert.equal(invalid.error?.code, 'INVALID_INPUT', 'an unavailable request must stop before submitting a prompt');
    assert.doesNotMatch(invalid.error.reason, /debug artifacts/);
    const reset = await studio('update', 'save_settings', { imageModels: { gemini: null, chatgpt: null } });
    assert.deepEqual(reset.imageModels, {});

    // A page that loads slowly is not a missing model: open it again, and say so when that does not help.
    loading.push('no picker', 'first click lost');
    const slow = await finished({ mode: 'Neon', reasoning: 'high', prompt: 'slow fixture' });
    assert.equal(slow.status, 'done', JSON.stringify(slow.error));
    assert.equal(pickerFailures, 0);
    loading.push('no picker', 'no picker');
    assert.equal((await finished({ mode: 'Neon', prompt: 'slow fixture' })).error?.code, 'PAGE_NOT_READY');
    loading.push('no picker');
    const unread = await client.callTool({ name: 'query_web_image_studio', arguments: { op: 'list_models', params: { provider: 'gemini' } } });
    assert.ok(unread.isError && unread.content[0].text.includes('没有加载完'), unread.content[0].text);
    // A reference that the page of ChatGPT has lost is added again, and only then the prompt goes out.
    const reference = state.images[slow.images[0]].path;
    for (const page of ['', 'file lost']) {
      loading.push(page);
      const drawn = await client.callTool({ name: 'generate_web_image', arguments: { provider: 'chatgpt', allow_fallback: false, prompt: 'reference fixture', reference_images: [reference] } });
      assert.ok(!drawn.isError, drawn.content[0].text);
    }
    assert.equal(fileFailures, 0, 'each prompt went out with exactly one file');
    assert.equal(loading.length, 0);

    assert.deepEqual(fs.readdirSync(stray), [], 'every download of the parallel pages was taken');

    // Each site knows its own login only, and signing out of one leaves the other signed in.
    const sent = () => Object.values(cookies).map((all) => [...all].splice(0));
    const visit = async () => {
      Object.values(cookies).forEach((all) => all.clear());
      await client.callTool({ name: 'check_web_image_auth', arguments: {} });
      return sent();
    };
    assert.deepEqual(sent(), [[undefined, 'account=images'], [undefined, 'account=image']]);
    await studio('update', 'logout', { provider: 'chatgpt' });
    do {
      state = await studio('query', 'state', { since: state.rev, waitMs: 5000 });
    } while (state.channels[0].busy);
    assert.deepEqual([state.channels[0].problem, ...state.channels.slice(0, 2).map((c) => c.login)], [undefined, 'logged_out', 'logged_in']);
    assert.deepEqual(await visit(), [[undefined], ['account=image']]);

    // A change in the studio reaches a chat model that is already connected.
    const rule = async () => (await client.listTools()).tools.find((t) => t.name === 'generate_web_image').description.match(/提示词润色：(已..)/)[1];
    assert.equal(await rule(), '已关闭');
    const told = new Promise((resolve, reject) => {
      client.setNotificationHandler(ToolListChangedNotificationSchema, resolve);
      setTimeout(reject, 10_000, new Error('no notice about the changed tool')).unref();
    });
    const channel = async () => (await client.listTools()).tools.find((t) => t.name === 'generate_web_image').description.match(/默认生图渠道[^。]*/)[0];
    assert.doesNotMatch(await channel(), /Gemini/);
    const saved = await studio('update', 'save_settings', { promptPolish: true, enabled: { chatgpt: false }, preferredProvider: 'gemini' });
    assert.match(saved.promptRule, /已开启.*扩写/);
    await told;
    assert.equal(await rule(), '已开启');
    assert.match(await channel(), /是 Gemini/);
    const off = await client.callTool({ name: 'check_web_image_auth', arguments: { provider: 'chatgpt' } });
    assert.match(JSON.parse(off.content[0].text).summary, /已登录.*已停用生图.*默认生图渠道是 Gemini/);

    await client.close();
    assert.deepEqual((await status()).sharedBrowser, { chatgpt: 'not running', gemini: 'not running', flow: 'never used', muse: 'never used' });
    const service = path.join(home, '.web-image-bridge', 'run', 'studio.json');
    assert.ok(fs.existsSync(service));
    await cli('stop');
    assert.ok(!fs.existsSync(service));
  } finally {
    await client.close().catch(() => {});
    if (isolated) await cli('stop').catch(() => {});
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
