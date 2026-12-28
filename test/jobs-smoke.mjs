/**
 * Optional integration test: videos that cost credits, in a real browser without a window and in several processes.
 * The page is made up. It has a price, a button and cards, not the hooks of the real one. No account is used.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const page = `<!DOCTYPE html><html><meta charset="utf-8"><title>Fixture</title>
  <input id="prompt"><output id="price">4 credits</output><button id="create">Create</button><main></main>
  <script>
    const $ = (s) => document.querySelector(s);
    const draw = async () => {
      for (const { key, prompt, done } of await (await fetch('/state')).json()) {
        if (!document.getElementById(key)) $('main').insertAdjacentHTML('beforeend', '<section id="' + key + '">' + prompt + '</section>');
        const card = document.getElementById(key);
        // The player loads the clip in pieces.
        if (done && !card.querySelector('video')) card.insertAdjacentHTML('beforeend', '<video src="/clip/' + key + '" preload="auto" muted></video><a href="/file/' + key + '" download>Download</a>');
      }
      $('main').dataset.ready = '';
    };
    draw();
    setInterval(draw, 100);
    $('#create').onclick = () => fetch('/make', { method: 'POST', body: $('#prompt').value });
  </script></html>`;

/** What an adapter does, for the page above. `log` gets what it has been asked for. */
async function driverFor(origin, log = [], on = {}) {
  const { armDownload, fetchWhole } = await import('../dist/browser/downloads.js');
  const step = async (name, tab) => {
    log.push(name);
    await on[name]?.(tab);
  };
  const cards = async (tab) => {
    await tab.waitForSelector('main[data-ready]', { state: 'attached' });
    return tab.$$eval('section', (all) => all.map((s) => ({ key: s.id, prompt: s.firstChild.data, done: !!s.querySelector('a') })));
  };
  return {
    provider: 'flow',
    prepare: async (tab, { prompt }) => {
      await tab.goto(origin + '/project/test');
      await tab.fill('#prompt', prompt);
      await step('prepare', tab);
      return { projectUrl: tab.url(), estimatedCredits: parseInt(await tab.textContent('#price'), 10), baselineMediaKeys: (await cards(tab)).map((c) => c.key) };
    },
    send: async (tab) => {
      await Promise.all([tab.waitForResponse('**/make'), tab.click('#create')]);
      await step('sent', tab);
      return [];
    },
    open: async (tab, job) => {
      await tab.goto(job.projectUrl);
      await step('open', tab);
    },
    look: async (tab, job) => {
      await step('look', tab);
      const mine = (await cards(tab)).filter((c) => c.prompt === job.prompt && !job.baselineMediaKeys.includes(c.key));
      const ready = mine.filter((c) => c.done).map((c) => c.key);
      return { ready, busy: ready.length < mine.length };
    },
    downloads: [
      async (tab, key) => {
        await step('button', tab);
        const armed = await armDownload(tab, 10_000);
        try {
          await tab.click(`#${key} a`);
          const bytes = await armed.result;
          if (!bytes) throw new Error('no download');
          return bytes;
        } finally {
          await armed.dispose();
        }
      },
      async (tab, key) => {
        await step('link', tab);
        return fetchWhole(tab.context(), new URL(await tab.getAttribute(`#${key} video`, 'src'), tab.url()).href);
      },
    ],
  };
}

const TIMES = { render: 20_000, look: 5000, poll: 150, gap: [0, 0], page: 10_000, long: 20_000 };
const facts = (job) => [job.status, job.charged, job.errorCode].filter(Boolean).join(' ');

/** Patch before importing the bridge. The keeper also needs this home. */
function useHome(home) {
  os.homedir = () => home;
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  for (const name of Object.keys(process.env)) if (/^(FLOW_|BROWSER_|WIB_|SHOW_BROWSER)/.test(name)) delete process.env[name];
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '15000', BROWSER_VISIBILITY: 'headless',
  });
}

/** Another process: it sends a video and is killed right after the click. */
async function killedAtTheClick([home, origin, outputDir]) {
  useHome(home);
  const { videoJobs } = await import('../dist/runner.js');
  const jobs = videoJobs(await driverFor(origin, [], { sent: () => process.kill(process.pid, 'SIGKILL') }), {}, TIMES);
  await jobs.wait((await jobs.start({ prompt: 'left behind', outputDir })).jobId);
}

async function smoke() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-jobs-'));
  useHome(home);
  const outputDir = path.join(home, 'videos');
  // A real clip, made larger by an empty box at its end.
  const clip = fs.readFileSync(path.join(path.dirname(self), 'clip.mp4'));
  const space = Buffer.alloc(60 * 1024);
  space.writeUInt32BE(space.length, 0);
  space.write('free', 4, 'latin1');
  const film = Buffer.concat([clip, space]);

  const made = [];
  const served = [];
  let renderMs = 0;
  let half = false;
  const server = http.createServer((req, res) => {
    const [, kind, key] = req.url.split('/');
    const send = (status, bytes, headers = {}) => res.writeHead(status, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length, ...headers }).end(bytes);
    const piece = film.subarray(0, 30_000);
    if (kind === 'project') res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'login=1; HttpOnly; Path=/' }).end(page);
    else if (kind === 'state') res.end(JSON.stringify(made.map(({ at, ...card }) => ({ ...card, done: Date.now() - at >= renderMs }))));
    else if (kind === 'make') {
      let prompt = '';
      req.on('data', (d) => (prompt += d)).on('end', () => {
        made.push({ key: 'v' + (made.length + 1), prompt, at: Date.now() });
        res.end();
      });
    } else if (['clip', 'file', 'piece', 'broken'].includes(kind)) {
      const login = /login=1/.test(req.headers.cookie ?? '');
      const part = kind === 'piece' || req.headers.range;
      served.push(`${kind}${part ? ' in pieces' : ''}`);
      if (!login) send(403, Buffer.from('sign in'));
      else if (kind === 'broken') {
        res.writeHead(200, { 'Content-Length': film.length }).write(piece);
        setTimeout(() => res.destroy(), 100);
      } else if (part) send(206, piece, { 'Content-Range': `bytes 0-${piece.length - 1}/${film.length}` });
      else if (kind === 'file') send(200, half ? piece : film, { 'Content-Disposition': `attachment; filename="${key}.mp4"` });
      else send(200, film);
    } else res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const { APP_HOME } = await import('../dist/utils/logger.js');
    assert.equal(APP_HOME, path.join(home, '.web-image-bridge'));
    const { videoJobs } = await import('../dist/runner.js');
    const { fetchWhole } = await import('../dist/browser/downloads.js');
    const { openSession, resolveBrowser } = await import('../dist/browser/session.js');
    const { heldLocks, runExclusive, withSubmitLock } = await import('../dist/browser/queue.js');
    const { runningBrowsers, stopSharedBrowser } = await import('../dist/browser/broker.js');
    const { browserIdFor, profileDirFor } = await import('../dist/browser/profiles.js');
    const browserId = browserIdFor(resolveBrowser().id, 'flow');
    const log = [];
    const on = {};
    const jobs = videoJobs(await driverFor(origin, log, on), {}, TIMES);
    const run = async (prompt, more = {}) => jobs.wait((await jobs.start({ prompt, outputDir, ...more })).jobId);
    try {
      assert.equal(facts(await run('nobody has signed in')), 'failed no AUTH_REQUIRED');
      assert.deepEqual([log, await runningBrowsers()], [[], []], 'known without a browser');
      fs.mkdirSync(profileDirFor(browserId), { recursive: true });

      const { estimatedCredits, charged } = await jobs.quote({ prompt: 'only the price', outputDir });
      assert.deepEqual([estimatedCredits, charged, made.length], [4, 'no', 0]);
      assert.equal(facts(await run('too expensive', { maxCredits: 3 })), 'failed no CREDIT_CAP_EXCEEDED');
      assert.equal(made.length, 0);

      // While the site makes the video, somebody else works in the same browser, and goes on when the job closes its page.
      await runExclusive('flow', async () => {
        const session = await openSession({ provider: 'flow', visibility: 'headless', heldKeys: ['flow'] });
        try {
          const picture = await session.newPage();
          const pages = () => session.context.pages().filter((p) => p.url().startsWith(origin)).length;
          renderMs = 2500;
          const { jobId } = await jobs.start({ prompt: 'a paper boat', outputDir, filename: 'boat' });
          while (!log.includes('look')) await new Promise((r) => setTimeout(r, 20));
          assert.deepEqual(heldLocks().map((l) => l.key).sort(), ['flow', 'flow-video']);
          await withSubmitLock('flow', () => picture.goto(origin + '/project/test'));
          assert.equal((await jobs.get(jobId)).status, 'running');
          assert.equal(pages(), 2);
          const job = await jobs.wait(jobId);
          assert.equal(facts(job), 'done yes', job.errorMessage);
          assert.deepEqual(job.savedFiles, [path.join(outputDir, 'boat.mp4')]);
          assert.deepEqual(fs.readFileSync(job.savedFiles[0]), film);
          const { width, height, durationSec, bytes } = job.mediaMeta;
          assert.deepEqual([width, height, durationSec, bytes, job.estimatedCredits], [320, 180, 2, film.length, 4]);
          assert.ok(served.includes('clip in pieces') && served.includes('file'), served.join());
          assert.equal(pages(), 1);
          assert.equal(await picture.title(), 'Fixture');

          // Cancelled while it is made: only its own page goes.
          renderMs = 60_000;
          log.length = 0;
          const late = await jobs.start({ prompt: 'given up', outputDir });
          while (!log.includes('look')) await new Promise((r) => setTimeout(r, 20));
          assert.equal(facts(await jobs.cancel(late.jobId)), 'canceled yes');
          assert.deepEqual([pages(), await picture.title()], [1, 'Fixture']);
          renderMs = 0;

          for (const [url, why] of [['/piece/v1', /206/], ['/broken/v1', /./], ['/clip/v1', undefined]]) {
            const whole = fetchWhole(session.context, origin + url);
            if (why) await assert.rejects(whole, why, url);
            else assert.deepEqual(await whole, film);
          }
        } finally {
          await session.close();
        }
      });

      // The button gives half a file. The address of the player gives all of it to who does not ask for pieces.
      half = true;
      log.length = 0;
      const link = await run('half a boat');
      assert.equal(facts(link), 'done yes', link.errorMessage);
      assert.deepEqual([fs.readFileSync(link.savedFiles[0]).equals(film), log.slice(-2)], [true, ['button', 'link']]);
      half = false;

      // Its page crashes while the video is made.
      renderMs = 1500;
      log.length = 0;
      on.look = async (tab) => {
        delete on.look;
        const cdp = await tab.context().newCDPSession(tab);
        await Promise.race([cdp.send('Page.crash').catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
      };
      const crashed = await run('a storm');
      assert.equal(facts(crashed), 'done yes', crashed.errorMessage);
      assert.deepEqual(log.filter((s) => s !== 'look'), ['prepare', 'sent', 'open', 'button']);

      // A process that is killed right after the click leaves the video to this one.
      const before = made.length;
      const child = spawn(process.execPath, [self, home, origin, outputDir], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, env: { ...process.env, WIB_TEST_KILLED: '1' } });
      await once(child, 'exit');
      const [left] = fs.readdirSync(path.join(APP_HOME, 'jobs')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(APP_HOME, 'jobs', f), 'utf-8')))
        .filter((j) => j.prompt === 'left behind');
      assert.equal(facts(left), 'submitting maybe');
      log.length = 0;
      const found = await run('left behind');
      assert.deepEqual([found.jobId, facts(found), log[0]], [left.jobId, 'done yes', 'open']);
      assert.equal(made.length, before + 1, 'sent once');
      assert.deepEqual(heldLocks(), []);
    } finally {
      await jobs.close();
      await stopSharedBrowser(browserId);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

if (process.env.WIB_TEST_KILLED) await killedAtTheClick(process.argv.slice(2));
else test('a video that costs credits: price, click, whole file, a crash, a killed process, and never sent twice', { timeout: 60_000 }, smoke);
