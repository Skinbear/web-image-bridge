/**
 * Optional integration test: pictures and videos of Gemini in a real browser, from several programs.
 * The page is a loopback one with the hooks of the real one, read with the bundled selectors. No account is used.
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
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dropLoads } from './dropped.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = (name) => path.join(root, 'dist', name + '.js');
const film = fs.readFileSync(path.join(root, 'test', 'clip.mp4'));
const picture = path.join(root, 'docs', 'images', 'library-light.webp');
const drawn = fs.readFileSync(path.join(root, 'docs', 'images', 'library-dark.webp'));

const RATIOS = { image: ['1:1', '16:9'], video: ['横向 (16:9)', '纵向 (9:16)'] };

/**
 * The composer with its menus, the list of the chats, and a chat that shows a picture or a player in the end. `introduction`
 * covers the page in the moment in which this menu is opened for the first time, and takes the menu with it when it is closed.
 * `opened` is the chat that the page shows from the start.
 *
 * As on the real page (2027-01-02), a file is shown, and a click on "send" carried out, in an idle moment, and a page that
 * moves has none. Here it takes all the time there is, whatever the screen and the computer are.
 */
const page = (kind, introduction, chats, opened) => `<!DOCTYPE html><html><meta charset="utf-8"><style>
    input-area-v2, input-companion-chip, model-response, uploader-file-preview { display: block }
    [role=menu], #introduction { position: fixed; background: white; padding: 20px }
    [role=menu] { bottom: 80px } #introduction { inset: 0; z-index: 9 }
  </style>
  <nav></nav>
  <div id="thread"></div>
  <input-area-v2>
    <div id="files"></div>
    <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" aria-label="为 Gemini 输入提示">\u200b</div></rich-textarea>
    <button data-menu="files" aria-label="上传和工具">+</button><span id="tool"></span>
    <button id="send" class="send-button" aria-label="发送" disabled>发送</button>
  </input-area-v2>
  <script>
    const $ = (s) => document.querySelector(s);
    const later = (ms) => new Promise((r) => setTimeout(r, ms));
    const idle = () => new Promise((r) => requestIdleCallback(r));
    const still = matchMedia('(prefers-reduced-motion: reduce)');
    (function move() {
      if (still.matches) return;
      for (const t = performance.now(); performance.now() - t < 20;);
      requestAnimationFrame(move);
    })();
    const video = ${kind === 'video'};
    let ratio = '${RATIOS[kind][0]}';
    let introduction = '${introduction}';
    const files = [];
    const close = () => document.querySelectorAll('[role=menu], #introduction').forEach((m) => m.remove());
    onkeydown = (e) => { if (e.key === 'Escape') close(); };
    const chip = () => { $('input-companion-chip').innerHTML = '<button data-menu="ratio" aria-label="宽高比' + (video ? '，' + ratio : '') + '"' + (files.some((f) => f.type.startsWith('video')) ? ' disabled' : '') + '>宽高比</button>'; };
    // The tool and the list come later than the prompt box, as on the real page.
    setTimeout(() => { $('nav').innerHTML = '${chats.map(({ id }) => `<div data-test-id="conversation"><a href="/app/${id}">chat</a></div>`).join('')}'; }, 600);
    setTimeout(() => { $('#tool').innerHTML = (video ? '<button data-test-id="deselect-drawer-item-gem-button">视频</button>' : '') + '<input-companion-chip></input-companion-chip>'; chip(); }, 700);
    const MENUS = {
      ratio: ${JSON.stringify(RATIOS[kind])}.map((r) => '<button role="menuitemradio" aria-label="' + r + '">' + r + '</button>').join(''),
      files: '<button role="menuitem" aria-label="上传文件. 文档、数据、代码文件">上传文件</button>',
      save: '<button role="menuitem" id="save">下载完整尺寸的图片</button>',
    };
    const input = Object.assign(document.createElement('input'), { type: 'file', multiple: true });
    input.onchange = async () => {
      await idle();
      for (const f of input.files) { files.push(f); $('#files').insertAdjacentHTML('beforeend', '<uploader-file-preview>' + f.name + '</uploader-file-preview>'); }
      chip();
    };
    onclick = async ({ target }) => {
      const { menu } = target.dataset;
      const role = target.getAttribute('role');
      if (menu) {
        close();
        document.body.insertAdjacentHTML('beforeend', '<div role="menu">' + MENUS[menu] + '</div>');
        if (introduction !== menu) return;
        introduction = '';
        document.body.insertAdjacentHTML('beforeend', '<div id="introduction"><button data-test-id="discovery-card-cta">开始使用</button></div>');
      } else if (role === 'menuitemradio') {
        ratio = target.getAttribute('aria-label');
        close();
        chip();
      } else if (role === 'menuitem') {
        close();
        if (target.id === 'save') Object.assign(document.createElement('a'), { href: $('single-image img').src, download: 'drawn.webp' }).click();
        else input.click();
      } else if (target.id === 'send') await send();
    };
    $('.ql-editor').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } };
    $('.ql-editor').oninput = (e) => { $('#send').disabled = !e.target.innerText.trim(); };
    const work = () => { $('#send').outerHTML = '<button id="stop" aria-label="停止回答">停止</button>'; };
    const opened = ${JSON.stringify(opened ?? null)};
    if (opened) { work(); show(opened.id, opened.text, 1500); }
    async function send() {
      const text = $('.ql-editor').innerText.trim();
      const body = JSON.stringify({ text, ratio: $('[data-menu=ratio]').disabled ? null : ratio, files: files.map((f) => f.type) });
      await idle();
      $('.ql-editor').innerText = $('#files').innerHTML = '';
      work();
      const { id } = await (await fetch('/asked', { method: 'POST', body })).json();
      await later(400);
      history.pushState(null, '', '/app/' + id);
      await show(id, text, 900);
    }
    async function show(id, text, ms) {
      $('#thread').innerHTML = '<user-query><h5>你说 ' + text + '</h5><p>' + text + '</p></user-query><model-response><message-content></message-content></model-response>';
      await later(ms);
      if (!video) {
        $('model-response').insertAdjacentHTML('beforeend', '<generated-image><single-image><img src="' + origin + '/drawn/' + id + '"><generated-image-overflow-menu><button data-menu="save" aria-label="更多选项">…</button></generated-image-overflow-menu></single-image></generated-image>');
        $('#stop').remove();
        return;
      }
      // The words of a refusal have been seen next to a finished video.
      $('message-content').textContent = text.startsWith('odd') ? '我是一个语言模型，在这方面帮不上忙。' : '你的视频已准备就绪！';
      $('model-response').insertAdjacentHTML('beforeend', '<generated-video><video-player><video src="/clip/' + id + '"></video></video-player></generated-video>');
      $('#stop').remove();
    }
  </script></html>`;

test('Gemini makes pictures, and videos: a late introduction, reference files, an answer that never comes, several at once, and only with the login', { timeout: 90_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-gemini-'));
  const prelude = path.join(home, 'home.cjs');
  const file = path.join(home, 'selectors.json');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  const env = {
    ...process.env, NODE_OPTIONS: '--require ' + JSON.stringify(prelude),
    WIB_SELECTORS: file, WIB_UPDATE_CHECK: '0', BROWSER_IDLE_MS: '30000', WEB_IMAGE_OUTPUT_DIR: home, LOG_LEVEL: 'warn',
    PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_VISIBILITY: 'headless', SHOW_BROWSER: '0', DISABLED_VIDEO_PROVIDERS: 'muse',
  };
  for (const k of ['BROWSER_CDP_URL', 'GEMINI_VISIBILITY', 'CHATGPT_VISIBILITY', 'MUSE_VISIBILITY', 'WIB_DEBUG', 'WIB_SERIAL']) delete env[k];
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [dist('cli'), ...args], {
    env, encoding: 'utf-8', windowsHide: true, timeout: 60_000,
  })).stdout;

  const asked = [];
  /** Where the introduction shows up on the next pages. */
  const introductions = ['ratio'];
  const clips = [];
  /** The list of the account, newest first. */
  const chats = [];
  /** The connection drops twice for the first page. */
  const { left, drop } = dropLoads({ '/videos': 2 });
  const server = http.createServer((req, res) => {
    if (drop(req)) return;
    if (req.url.startsWith('/clip/')) {
      const login = /login=1/.test(req.headers.cookie ?? '') && !req.url.endsWith('/other');
      clips.push([req.url.slice(6), login]);
      res.statusCode = login ? 200 : 403;
      res.setHeader('Content-Type', 'video/mp4');
      res.end(login ? film : 'sign in');
    } else if (req.url.startsWith('/drawn/')) {
      res.setHeader('Content-Type', 'image/webp');
      res.end(drawn);
    } else if (req.url === '/asked') {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        const { text } = asked[asked.push(JSON.parse(body)) - 1];
        const id = 'a' + asked.length;
        const lost = text.startsWith('lost');
        // Somebody else uses the same account.
        if (lost) chats.unshift({ id: 'other', text: 'other fixture' });
        chats.unshift({ id, text });
        if (!lost) res.end(JSON.stringify({ id }));
        // And again when the list and the chat are opened after sending.
        else left['/videos'] = left['/app/' + id] = 2;
      });
    } else {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Set-Cookie', 'login=1; HttpOnly; Path=/');
      const opened = chats.find(({ id }) => req.url === '/app/' + id);
      res.end(opened ? page('video', '', chats, opened)
        : req.url === '/videos' ? page('video', introductions.shift() ?? '', chats)
        : req.url === '/image' ? page('image', '', chats) : '');
    }
  });
  const client = new Client({ name: 'wib-local-test', version: '1' });
  let isolated = false;
  const stop = () => isolated && cli('stop').catch(() => {});
  t.after(async () => {
    await stop();
    await client.close().catch(() => {});
    await stop();
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));

  const { gemini } = JSON.parse(fs.readFileSync(path.join(root, 'config', 'selectors.json'), 'utf-8').replace(/^\uFEFF/, ''));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const timeouts = { ...gemini.timeouts, stableMs: 200, pollMs: 60, pauseMs: 50, chatAddressMs: 3000 };
  fs.writeFileSync(file, JSON.stringify({ gemini: { ...gemini, url: origin + '/image', timeouts, video: { ...gemini.video, url: origin + '/videos' } } }), 'utf-8');
  const info = JSON.parse(await cli('status', '--json'));
  assert.equal(info.appHome, path.join(home, '.web-image-bridge'));
  assert.deepEqual([info.videoProviders, info.sharedBrowser.gemini], [['gemini'], 'never used']);
  isolated = true;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [dist('mcp-server')], env }));
  const studio = async (tool, op, params = {}) => {
    const reply = await client.callTool({ name: tool + '_web_image_studio', arguments: { op, params } });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  const order = (words) => asked.find((a) => a.text.startsWith(words));

  const { images: [sketch] } = JSON.parse(await cli('gen', '-P', 'gemini', '--no-fallback', '-p', 'picture fixture', '-r', picture, '--ar', '16:9', '-f', 'sketch', '--json'));
  assert.deepEqual(fs.readFileSync(sketch.path), drawn, 'the original file');
  assert.deepEqual(asked, [{ text: 'picture fixture', ratio: '16:9', files: ['image/webp'] }], 'sent once, with the file once');

  // The first page is covered while the ratio is chosen.
  const { videos: [made], notes, actualProvider } = JSON.parse(await cli('video', '-p', 'film fixture', '-r', picture, '--ar', '9:16', '-d', '5', '-f', 'film', '--json'));
  assert.deepEqual(made, { path: path.join(home, 'film.mp4'), width: 320, height: 180, durationSec: 2, bytes: film.length });
  assert.deepEqual(fs.readFileSync(made.path), film);
  assert.equal(actualProvider, 'gemini', 'Muse is off for videos');
  assert.match(notes, /Gemini decides the length of a video by itself, 5 s could not be asked for.*9:16 selected in UI/);
  assert.deepEqual(order('film fixture'), { text: 'film fixture', ratio: '纵向 (9:16)', files: ['image/webp'] }, 'the words as they are, everything else in the page');
  assert.deepEqual(introductions, []);

  // From a chat, with that clip: its shape decides, and the page offers none.
  const chat = await client.callTool({ name: 'generate_web_video', arguments: { provider: 'gemini', prompt: 'odd words', reference_files: [made.path], aspect_ratio: '9:16', return_preview: true } });
  assert.equal(chat.structuredContent?.status, 'done', chat.content[0].text);
  assert.deepEqual([chat.structuredContent.provider, chat.structuredContent.videos[0].bytes], ['gemini', film.length]);
  assert.match(chat.structuredContent.notes, /keeps the shape of the reference clip, 9:16 was not used/);
  assert.deepEqual(order('odd words'), { text: 'odd words', ratio: null, files: ['video/mp4'] });
  assert.equal(chat.content[1]?.mimeType, 'image/jpeg', 'a still of the clip');

  // Playwright refuses files of this size in a browser that it has only connected to.
  const large = path.join(home, 'large.mp4');
  fs.writeFileSync(large, film);
  fs.truncateSync(large, 60 * 1024 * 1024);
  const heavy = JSON.parse(await cli('video', '-P', 'gemini', '-p', 'heavy fixture', '-r', large, '-r', picture, '--json'));
  assert.equal(heavy.videos[0].bytes, film.length);
  assert.deepEqual(order('heavy fixture').files, ['video/mp4', 'image/webp']);
  fs.rmSync(large);

  // The page never hears which chat is its own, and somebody else has begun one, too.
  const lost = JSON.parse(await cli('video', '-P', 'gemini', '-p', 'lost fixture', '--json'));
  assert.equal(lost.videos[0].bytes, film.length);
  assert.ok(lost.durationMs > 4500, 'not before it was missed');
  assert.deepEqual(left, { '/videos': 0, '/app/a5': 0 }, 'pages are loaded again, also after sending');

  // Two of one batch side by side in the studio. Each takes its own.
  const jobs = await studio('update', 'generate', { kind: 'video', prompt: 'batch', count: 2 });
  let state = {};
  for (;;) {
    state = await studio('query', 'state', { since: state.rev, waitMs: 5000, muse: true });
    const mine = state.jobs.filter((j) => jobs.some(({ id }) => id === j.id));
    if (mine.some((j) => ['queued', 'running'].includes(j.status))) continue;
    assert.deepEqual(mine.map((j) => [j.status, j.provider, j.images.length]), [['done', 'gemini', 1], ['done', 'gemini', 1]], JSON.stringify(mine.map((j) => j.error)));
    break;
  }
  assert.equal(state.videoChannel, 'gemini');
  assert.equal((await studio('query', 'list_images', { filter: 'video' })).total, 6);
  const own = clips.filter(([id]) => id !== 'other');
  assert.deepEqual([asked.length, new Set(own.map(([id]) => id)).size], [1 + 6, 6], 'nothing was asked for twice, and every file was fetched');
  assert.ok(own.every(([, login]) => login), 'with the cookies of the login');

  // The rest of this command opens a window on the screen of whoever runs the test.
  await assert.rejects(cli('inspect', '-P', 'chatgpt', '--video'), /ChatGPT makes no videos/);
});
