/**
 * Optional integration test: a shared browser that cannot be found for a moment. It uses the installed browser without a
 * window, in a temporary home, and opens no website.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('a browser that did not answer in time is found again, and one that nobody can find any more ends by itself', { timeout: 120_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-keeper-'));
  const prelude = path.join(home, 'home.cjs');
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  os.homedir = () => home;
  delete process.env.BROWSER_CDP_URL;
  Object.assign(process.env, {
    NODE_OPTIONS: '--require ' + JSON.stringify(prelude), LOG_LEVEL: 'error', PROXY_SERVER: 'http://127.0.0.1:1', BROWSER_IDLE_CLOSE_MS: '1000',
  });
  const { ensureSharedBrowser, liveRunInfo, removeRunInfo, stopSharedBrowser } = await import('../dist/browser/broker.js');
  const { runExclusive } = await import('../dist/browser/queue.js');
  const { browserFor } = await import('../dist/browser/session.js');
  const { pidAlive } = await import('../dist/utils/file-lock.js');
  const target = browserFor('gemini');
  let first;
  try {
    await runExclusive('gemini', async () => {
      first = await ensureSharedBrowser(target, 'headless', ['gemini']);
      // A computer with a lot to do, or one that has just woken up: two questions in a row get no answer.
      const ask = globalThis.fetch;
      let silent = 2;
      const asked = t.mock.method(globalThis, 'fetch', (...args) => (silent-- > 0 ? Promise.reject(new Error('no answer')) : ask(...args)));
      assert.deepEqual(await ensureSharedBrowser(target, 'headless', ['gemini']), first, 'the same browser, not a second one in its profile');
      asked.mock.restore();
    });
    assert.deepEqual(await liveRunInfo(target.id), first, 'the next task finds it, too');
    // A program that was ended after it had taken the entry away, and before it could close the browser.
    removeRunInfo(target.id);
    for (const end = Date.now() + 30_000; pidAlive(first.browserPid) && Date.now() < end;) await new Promise((r) => setTimeout(r, 250));
    assert.equal(pidAlive(first.browserPid), false, 'nobody finds this browser, and no other can start in its profile');
  } finally {
    await stopSharedBrowser(target.id, { force: true }).catch(() => undefined);
    // Without its keeper the browser ends, too. Both are of this test.
    if (first && pidAlive(first.keeperPid)) process.kill(first.keeperPid);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
