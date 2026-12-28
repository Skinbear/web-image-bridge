/**
 * Optional integration test: what `inspect -P flow` saves of a page, in a real browser without a window.
 * The page is made up. It has what makes such a page hard to copy, not the hooks of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const page = `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>Fixture</title><style>
    app-root, app-card, [role=menuitem] { display: block } app-frame { display: contents }
    cdk-virtual-scroll-viewport { display: block; height: 200px; width: 500px; overflow: auto }
    .cdk-overlay-container { position: fixed; inset: 0; pointer-events: none } .cdk-overlay-pane { position: absolute; top: 40px; pointer-events: auto }
    .cdk-overlay-backdrop { position: absolute; inset: 0; pointer-events: auto; opacity: 0 }
  </style>
  <app-root _nghost-abc ng-version="0"></app-root>
  <div class="cdk-overlay-container"></div>
  <script nonce="fixture">
    window.seen = [];
    for (const type of ['pointerdown', 'click', 'keydown', 'input', 'submit', 'focusin']) addEventListener(type, (e) => seen.push(type), true);
    const make = (tag, attributes = {}, ...children) => {
      const el = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
      el.append(...children);
      return el;
    };
    const layer = document.querySelector('.cdk-overlay-container');
    const open = (...items) => layer.append(
      make('div', { class: 'cdk-overlay-backdrop cdk-overlay-backdrop-showing' }),
      make('div', { class: 'cdk-overlay-pane' }, make('div', { role: 'menu' }, ...items.map((text) => make('button', { role: 'menuitem' }, text)))),
    );
    // The app draws itself some time after the page has loaded.
    setTimeout(() => {
      const model = make('button', { 'aria-haspopup': 'menu', 'aria-expanded': 'false', _ngcontent: '', 'data-x': 'https://a.invalid/b?key=secret' }, make('mat-icon', {}, 'tune'), ' Model');
      model.onclick = () => { open('First model', 'Second model'); model.setAttribute('aria-expanded', 'true'); };
      const box = make('app-prompt', { id: 'prompt' });
      box.attachShadow({ mode: 'open' }).append(
        make('div', { contenteditable: 'true', role: 'textbox', 'aria-label': 'Describe it' }, 'typed by the user'),
        make('button', { role: 'switch', 'aria-checked': 'true', 'aria-label': 'Agent' }),
        make('button', { disabled: '' }, 'Create'), make('input', { type: 'file', multiple: '', accept: 'image/*', style: 'display:none' }),
      );
      const list = make('cdk-virtual-scroll-viewport', { class: 'cdk-virtual-scroll-viewport' }, make('div', { style: 'height:4000px' },
        make('app-card', {}, make('img', { src: '/picture.svg?Signature=secret', width: '160', height: '120', alt: 'A result' }))));
      const more = make('button', { 'aria-label': 'More' });
      const card = list.querySelector('app-card');
      card.onmouseenter = () => card.append(more);
      card.onmouseleave = () => more.remove();
      document.querySelector('app-root').append(
        make('button', { 'aria-label': 'Account: somebody@example.com' }, make('svg', {}, 'not a drawing')), make('app-frame', {}, model), box, list,
        make('div', { style: 'display:none' }, make('button', {}, 'Not shown')), make('iframe', { src: '/account?token=secret', width: '300', height: '80' }),
      );
      fetch('/v1/projects/0123456789abcdef0123/media?key=secret', { method: 'POST' });
    }, 1200);
  </script></html>`;

test('inspect -P flow copies a page without touching it, and with it every menu that somebody opens', { timeout: 60_000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-flow-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  // Patch before importing the bridge. The keeper also needs this home.
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '15000',
  });
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    res.setHeader('Content-Security-Policy', "script-src 'nonce-fixture'; require-trusted-types-for 'script'");
    if (pathname === '/picture.svg') res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>');
    else if (pathname === '/account') res.writeHead(200, { 'Content-Type': 'text/html' }).end('<button>Credits</button>');
    else if (pathname.startsWith('/v1/')) res.writeHead(429).end();
    else if (pathname === '/start') res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<button>New project</button><a href="/project" target="_blank">My project</a><a href="http://localhost:${server.address().port}/elsewhere" target="_blank">Help</a>`);
    else if (pathname === '/project') res.writeHead(200, { 'Content-Type': 'text/html' }).end('<button>Only in the project</button>');
    else if (pathname === '/elsewhere') res.writeHead(200, { 'Content-Type': 'text/html' }).end('<button>Private mail</button>');
    else res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { APP_HOME } = await import('../dist/utils/logger.js');
    assert.equal(APP_HOME, path.join(home, '.web-image-bridge'));
    const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
    const { runExclusive } = await import('../dist/browser/queue.js');
    const { stopSharedBrowser } = await import('../dist/browser/broker.js');
    const { browserIdFor } = await import('../dist/browser/profiles.js');
    const { survey } = await import('../dist/providers/survey.js');
    try {
      await runExclusive('flow', async () => {
        const session = await openSession({ provider: 'flow', visibility: 'headless', heldKeys: ['flow'] });
        try {
          const tab = await session.newPage();
          const dir = path.join(home, 'copies');
          const said = [];
          const saved = (name) => new Promise((resolve) => {
            const timer = setInterval(() => said.some((line) => line.includes(name)) && resolve(clearInterval(timer)), 50);
          });
          const running = survey(tab, { url: `http://127.0.0.1:${server.address().port}/`, navigationMs: 20_000, dir, watch: true, say: (line) => said.push(line) });
          await saved('窗口会一直开着');
          assert.deepEqual(await tab.evaluate(() => window.seen), [], 'nothing was clicked, typed or focused');

          const read = (name) => fs.readFileSync(path.join(dir, name), 'utf-8');
          const first = JSON.parse(read('report.json'));
          assert.deepEqual(fs.readdirSync(dir).sort(), ['dom.html', 'page.png', 'report.json']);
          assert.deepEqual([first.signedIn, first.language[0], first.fileInputs[0].multiple, first.backdrops], [false, 'zh-CN', true, []]);
          const labels = (report) => report.controls.map((c) => c.label);
          assert.deepEqual(labels(first), ['Account: (e-mail)', 'tune Model', 'Describe it', 'Agent', 'Create']);
          assert.deepEqual(first.controls[3].state, { checked: 'true' });
          assert.match(first.controls[3].where, /app-root > app-prompt#prompt > button$/);
          assert.equal(first.scrollers.find((s) => s.virtual)?.element, 'cdk-virtual-scroll-viewport');
          assert.deepEqual([first.media[0].size, first.media[0].shown], [[640, 480], [160, 120]]);
          assert.deepEqual(first.frames.map((f) => [new URL(f.url).pathname, labels(f)]), [['/account', ['Credits']]]);
          const host = `127.0.0.1:${server.address().port}`;
          assert.equal(first.requests[`POST 429 fetch ${host}/v1/projects/<id>/media`], 1, JSON.stringify(first.requests));

          const dom = read('dom.html');
          for (const part of [
            '<template shadowrootmode="open">', 'aria-label="Agent"', '/picture.svg?Signature"', 'wib-box="', '<div class="cdk-overlay-container"></div>',
            '<div wib-hidden>', '<app-frame>', '>Credits</button>', 'data-x="https://a.invalid/b?…"',
          ]) assert.ok(dom.includes(part), `${part}\n${dom}`);
          assert.doesNotMatch(dom + read('report.json') + said.join(), /secret|somebody@|_ngcontent|_nghost|<script|<style/);

          // Somebody opens a menu, and moves the mouse over a result.
          await tab.locator('app-frame button').click();
          await saved('step-02');
          assert.match(said.at(-1), /First model、Second model/);
          const second = JSON.parse(read('step-02.json'));
          assert.deepEqual([second.backdrops.length, second.overlays.map((o) => o.text)], [1, ['First model Second model']]);
          assert.match(read('step-02.html'), /role="menuitem"[^>]*>Second model</);
          await tab.evaluate(() => document.querySelector('.cdk-overlay-container').replaceChildren());
          await tab.locator('app-card img').hover();
          await saved('step-03');
          assert.match(read('step-03.html'), /aria-label="More"/);
          // What is known already is not saved again.
          await tab.mouse.move(700, 700);
          await tab.locator('app-frame button').click();
          await new Promise((resolve) => setTimeout(resolve, 2500));
          // It goes along to another page and into the tab that a link opens, but not to another site.
          await tab.goto(`http://127.0.0.1:${server.address().port}/start`);
          await saved('step-04');
          await Promise.all([tab.waitForEvent('popup'), tab.locator('a', { hasText: 'Help' }).click()]);
          await new Promise((resolve) => setTimeout(resolve, 2000));
          const [project] = await Promise.all([tab.waitForEvent('popup'), tab.locator('a', { hasText: 'My project' }).click()]);
          await saved('step-05');
          assert.deepEqual([4, 5].map((n) => JSON.parse(read(`step-0${n}.json`))).map((r) => [new URL(r.url).pathname, labels(r)]), [
            ['/start', ['New project', 'My project', 'Help']], ['/project', ['Only in the project']],
          ]);
          // Closing one of the tabs does not end it, closing the window does.
          await project.close();
          await new Promise((resolve) => setTimeout(resolve, 1000));
          assert.equal(await Promise.race([running.then(() => 'ended'), 'still watching']), 'still watching');
          for (const open of tab.context().pages()) await open.close();
          await running;
          assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('step-')).length, 12, said.join('\n'));
        } finally {
          await session.close();
        }
      });
    } finally {
      await stopSharedBrowser(browserIdFor(resolveBrowser().id, 'flow'));
    }
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
