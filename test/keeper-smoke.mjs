/**
 * Optional integration test: a shared browser that cannot be found for a moment. It uses the installed browser without a
 * window, in a temporary home, and opens no website.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/** For the keepers that are started here. While the file "mute" is there, no browser answers them: it counts their questions. Nor do they pause for long. */
const PRELUDE = `
const fs = require('node:fs');
require('node:os').homedir = () => __dirname;
const mute = require('node:path').join(__dirname, 'mute');
const { fetch, setTimeout } = globalThis;
globalThis.fetch = async (...args) => {
  if (!fs.existsSync(mute)) return fetch(...args);
  fs.appendFileSync(mute, '?');
  throw new Error('no answer');
};
globalThis.setTimeout = (work, ms, ...args) => setTimeout(work, ms === 5000 ? 200 : ms, ...args);
`;

test('a browser that does not answer in time is found again and goes on with its task, and one that nobody can find any more ends by itself', { timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-keeper-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, PRELUDE, 'utf-8');
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '2000',
  });
  const { ensureSharedBrowser, liveRunInfo, removeRunInfo, stopSharedBrowser } = await import('../dist/browser/broker.js');
  const { runExclusive } = await import('../dist/browser/queue.js');
  const { browserFor } = await import('../dist/browser/session.js');
  const { pidAlive } = await import('../dist/utils/file-lock.js');
  const target = browserFor('gemini');
  const until = async (happened) => {
    for (const end = Date.now() + 30_000; !happened() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  };
  const mute = path.join(home, 'mute');
  const questions = () => fs.statSync(mute).size;
  const running = [];
  const start = async () => {
    const info = await ensureSharedBrowser(target, 'headless', ['gemini']);
    running.push(info);
    return info;
  };
  let first;
  try {
    await runExclusive('gemini', async () => {
      first = await start();
      // A computer with a lot to do, or one that has just woken up: two questions in a row get no answer.
      const ask = globalThis.fetch;
      let silent = 2;
      const asked = t.mock.method(globalThis, 'fetch', (...args) => (silent-- > 0 ? Promise.reject(new Error('no answer')) : ask(...args)));
      assert.deepEqual(await ensureSharedBrowser(target, 'headless', ['gemini']), first, 'the same browser, not a second one in its profile');
      asked.mock.restore();
      // Nor does its keeper get an answer for a while. Ending the browser would end the task that is at work in it.
      fs.writeFileSync(mute, '');
      await until(() => questions() >= 10 || !pidAlive(first.browserPid));
      assert.ok(pidAlive(first.browserPid), `ended with a task in it, after ${questions()} questions without an answer`);
      fs.rmSync(mute);
    });
    assert.deepEqual(await liveRunInfo(target.id), first, 'the next task finds it, too');
    // A program that was ended after it had taken the entry away, and before it could close the browser.
    removeRunInfo(target.id);
    await until(() => !pidAlive(first.browserPid));
    assert.equal(pidAlive(first.browserPid), false, 'nobody finds this browser, and no other can start in its profile');
    // One that never answers again has to go in the end: its task may wait forever, and holds up all others.
    await runExclusive('gemini', async () => {
      const second = await start();
      fs.writeFileSync(mute, '');
      await until(() => !pidAlive(second.browserPid));
      assert.equal(pidAlive(second.browserPid), false, `still there after ${questions()} questions without an answer`);
    });
  } finally {
    await stopSharedBrowser(target.id, { force: true }).catch(() => undefined);
    // Without its keeper the browser ends, too. Both are of this test.
    for (const { keeperPid } of running) if (pidAlive(keeperPid)) process.kill(keeperPid);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
