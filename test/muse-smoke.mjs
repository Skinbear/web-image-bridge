/**
 * Optional integration test: pictures and videos of Muse at the same time, from several programs, in one browser.
 * The chat is a loopback page with the hooks of the real one, read with the bundled selectors. No account is used.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dropLoads } from './dropped.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = (name) => path.join(root, 'dist', name + '.js');
const film = fs.readFileSync(path.join(root, 'test', 'clip.mp4'));
const pictures = ['library-light', 'library-dark', 'workbench-light'].map((name) => path.join(root, 'docs', 'images', name + '.webp'));

/** "I will send it here", a silent pause, then an answer with a card, whose menu has the original. */
const chat = `<!DOCTYPE html><html><meta charset="utf-8">
  <div data-hatch-composer-root><input type="file" multiple><span id="attached"></span><textarea aria-label="消息"></textarea>
    <button data-pel-click="chat_send_message" disabled>发送</button></div>
  <div id="thread"></div><div data-hatch-avatar-accessory="status-sidebar-bubble"><span id="idle" title="已连接">●</span></div>
  <script>
    const $ = (s) => document.querySelector(s);
    const later = (ms) => new Promise((r) => setTimeout(r, ms));
    const add = (role, html) => $('#thread').insertAdjacentHTML('beforeend', '<div data-message-item data-message-id="' + Math.random() + '" data-message-role="' + role + '">' + html + '</div>');
    setTimeout(() => document.documentElement.setAttribute('data-hatch-shell-hydration-state', 'hydrated'), 200);
    $('input').onchange = (e) => { for (const f of e.target.files) $('#attached').insertAdjacentHTML('beforeend', '<img width="20" src="' + URL.createObjectURL(f) + '">'); };
    $('textarea').oninput = () => { $('button').disabled = false; };
    $('button').onclick = async () => {
      const text = $('textarea').value;
      const kind = /生成 1 段视频/.test(text) ? 'video' : 'image';
      const files = document.querySelectorAll('#attached img').length;
      $('textarea').value = $('#attached').innerHTML = '';
      history.pushState(null, '', '/thread/1');
      add('user', 'request');
      $('#idle').hidden = true;
      add('assistant', '<button data-pel-click="chat_stop_response">停止</button>');
      fetch('/asked', { method: 'POST', body: JSON.stringify({ text, files }) });
      await later(300);
      $('#thread').lastChild.textContent = '好的，做好了发到这里。';
      await later(kind === 'video' ? 1500 : 500);
      const card = (n) => '<div data-testid="hatch-chat-attachment-presentation-' + kind + '"><div data-hatch-thread-media data-file="' + kind + '/' + n + '" style="width:200px;height:100px;background:teal"></div></div>';
      add('assistant', (text.startsWith('three') ? [0, 1, 2] : [0]).map(card).join(''));
      $('#idle').hidden = false;
    };
    document.oncontextmenu = (e) => {
      const { file: name } = e.target.dataset;
      if (!name) return;
      e.preventDefault();
      document.body.insertAdjacentHTML('beforeend', '<div role="menu"><button role="menuitem" data-pel-click="media_download">下载</button></div>');
      $('[role=menuitem]').onclick = async () => {
        const file = await (await fetch('/original/' + name)).blob();
        const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: 'original' });
        a.click();
        $('[role=menu]').remove();
      };
    };
  </script></html>`;

test('Muse makes pictures and videos at the same time, and nobody loses a file', { timeout: 90_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-muse-'));
  const prelude = path.join(home, 'home.cjs');
  const file = path.join(home, 'selectors.json');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  const env = {
    ...process.env, NODE_OPTIONS: '--require ' + JSON.stringify(prelude),
    WIB_SELECTORS: file, WIB_UPDATE_CHECK: '0', BROWSER_IDLE_MS: '30000', WEB_IMAGE_OUTPUT_DIR: home, LOG_LEVEL: 'warn',
    PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_VISIBILITY: 'headless', SHOW_BROWSER: '0',
  };
  for (const k of ['BROWSER_CDP_URL', 'GEMINI_VISIBILITY', 'CHATGPT_VISIBILITY', 'MUSE_VISIBILITY', 'WIB_DEBUG', 'WIB_SERIAL']) delete env[k];
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [dist('cli'), ...args], {
    env, encoding: 'utf-8', windowsHide: true, timeout: 60_000,
  })).stdout;

  /** What the chats were asked for. */
  const asked = [];
  /** Files wait in these lists while they exist: the test decides which task ends first. */
  const held = { image: null, video: null };
  const release = (kind) => {
    const files = held[kind] ?? [];
    held[kind] = null;
    files.forEach((send) => send());
  };
  /** The connection drops twice for the first page. */
  const { left, drop } = dropLoads({ '/thread/new': 2 });
  const server = http.createServer((req, res) => {
    if (drop(req)) return;
    if (req.url.startsWith('/original/')) {
      const [, , kind, n] = req.url.split('/');
      const video = kind === 'video';
      const send = () => {
        res.setHeader('Content-Type', video ? 'video/mp4' : 'image/webp');
        res.end(video ? film : fs.readFileSync(pictures[n]));
      };
      if (held[kind]) held[kind].push(send);
      else send();
    } else if (req.url === '/asked') {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        asked.push(JSON.parse(body));
        res.end();
      });
    } else {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(chat);
    }
  });
  const client = new Client({ name: 'wib-local-test', version: '1' });
  /** Tasks that may still run when a check has failed. */
  const started = [];
  const stop = () => isolated && cli('stop').catch(() => {});
  let isolated = false;
  t.after(async () => {
    release('image');
    release('video');
    await stop();
    await client.close().catch(() => {});
    await Promise.allSettled(started);
    await stop();
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));

  const { muse } = JSON.parse(fs.readFileSync(path.join(root, 'config', 'selectors.json'), 'utf-8').replace(/^\uFEFF/, ''));
  const url = `http://127.0.0.1:${server.address().port}/thread/new`;
  fs.writeFileSync(file, JSON.stringify({ muse: { ...muse, url, timeouts: { ...muse.timeouts, stableMs: 200, pollMs: 60, pauseMs: 50, idleMs: 1500 } } }), 'utf-8');
  const info = JSON.parse(await cli('status', '--json'));
  assert.equal(info.appHome, path.join(home, '.web-image-bridge'));
  assert.equal(info.sharedBrowser.muse, 'never used');
  isolated = true;
  // What the browser would do with a file that nobody takes. Never the real folder of whoever runs this test.
  const stray = path.join(home, 'stray');
  const preferences = path.join(info.profiles.muse, 'Default', 'Preferences');
  fs.mkdirSync(stray);
  fs.mkdirSync(path.dirname(preferences), { recursive: true });
  fs.writeFileSync(preferences, JSON.stringify({ download: { default_directory: stray }, savefile: { default_directory: stray } }), 'utf-8');

  await client.connect(new StdioClientTransport({ command: process.execPath, args: [dist('mcp-server')], env }));
  const studio = async (tool, op, params = {}) => {
    const reply = await client.callTool({ name: tool + '_web_image_studio', arguments: { op, params } });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  /** Runs a job of the studio to its end. */
  const finished = async (request) => {
    const [{ id }] = await studio('update', 'generate', request);
    for (let since; ;) {
      const state = await studio('query', 'state', { since, waitMs: 5000 });
      const job = state.jobs.find((j) => j.id === id);
      if (!['queued', 'running'].includes(job.status)) return { ...job, files: job.images.map((i) => state.images[i]) };
      since = state.rev;
    }
  };
  /**
   * A picture is begun, then a clip. The picture is done first, and `others` run before the clip has its file. In this
   * order Edge used to lock every new program out, and the end of the picture sent the clip to the wrong folder.
   */
  const together = async (picture, clip, others = async () => {}) => {
    /** Until the task asks for its file. */
    const reached = async (kind, task) => {
      started.push(task);
      while (!held[kind].length) await Promise.race([delay(50), task.then(() => assert.fail(`the ${kind} did not wait`))]);
    };
    held.image = [];
    held.video = [];
    const first = picture();
    await reached('image', first);
    const second = clip();
    await reached('video', second);
    release('image');
    const done = await first;
    await others();
    release('video');
    return [done, await second];
  };
  const order = (words) => asked.find((a) => a.text.startsWith(words));

  // Three programs: the studio makes some pictures, the command line a clip, and one that was not there before comes in.
  const [painted, clip] = await together(
    () => finished({ provider: 'muse', prompt: 'three pictures' }),
    () => cli('video', '-p', 'film fixture', '-r', pictures[0], '--ar', '9:16', '-d', '5', '-f', 'film', '--json').then((s) => JSON.parse(s)),
    async () => {
      const newcomer = JSON.parse(await cli('gen', '-p', 'newcomer', '-P', 'muse', '--no-fallback', '--json'));
      assert.equal(newcomer.images[0].bytes, fs.statSync(pictures[0]).size);
    },
  );
  assert.deepEqual(clip.videos, [{ path: path.join(home, 'film.mp4'), width: 320, height: 180, durationSec: 2, bytes: film.length }]);
  assert.deepEqual(fs.readFileSync(clip.savedFiles[0]), film);
  assert.match(clip.markdown, /^\[film fixture\]\(<.+film\.mp4>\)$/);
  assert.equal(order('film fixture').files, 1);
  assert.match(order('film fixture').text, /^film fixture\n\n（.*随附的文件生成 1 段视频.*时长：5 秒。画面比例：9:16。）$/);
  assert.equal(painted.status, 'done', JSON.stringify(painted.error));
  assert.deepEqual(painted.files.map((f) => f.bytes), pictures.map((f) => fs.statSync(f).size));
  assert.match(order('three pictures').text, /生成 1 张图片/);

  // The same inside one program, with a clip as the reference.
  const { items: [first] } = await studio('query', 'list_images', { filter: 'video' });
  assert.deepEqual([first.provider, first.durationSec], ['muse', 2]);
  const [beside, extended] = await together(
    () => finished({ provider: 'muse', prompt: 'beside it' }),
    () => finished({ kind: 'video', prompt: 'studio film', references: [first.id] }),
  );
  assert.equal(extended.status, 'done', JSON.stringify(extended.error));
  assert.deepEqual([extended.files[0].kind, extended.files[0].bytes, order('studio film').files], ['video', film.length, 1]);
  assert.equal(beside.status, 'done', JSON.stringify(beside.error));
  assert.deepEqual([beside.files[0].kind, beside.files[0].bytes], [undefined, fs.statSync(pictures[0]).size]);

  // Playwright refuses files of this size in a browser that it has only connected to.
  const large = path.join(home, 'large.mp4');
  fs.writeFileSync(large, film);
  fs.truncateSync(large, 60 * 1024 * 1024);
  const moved = await client.callTool({ name: 'generate_web_video', arguments: { prompt: 'chat fixture', reference_files: [large], return_preview: true } });
  fs.rmSync(large);
  assert.equal(moved.structuredContent?.status, 'done', moved.content[0].text);
  assert.deepEqual([moved.structuredContent.provider, order('chat fixture').files], ['muse', 1]);
  assert.equal(moved.structuredContent.videos[0].durationSec, 2);
  assert.equal(moved.content[1]?.mimeType, 'image/jpeg', 'a still of the clip');

  assert.deepEqual([left['/thread/new'], asked.length], [0, 6], 'the page is loaded again, and nothing was asked for twice');
  assert.deepEqual(fs.readdirSync(stray), [], 'every file was taken by its own task');
  const { total } = await studio('query', 'list_images', { filter: 'video' });
  assert.equal(total, 3);
  assert.equal((await studio('query', 'list_images', { filter: 'picture' })).total, 5);
});
