import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright-core';

// Import APP_HOME consumers only after isolating the test. No browser is launched.
delete process.env.WIB_SERIAL;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-browser-'));
const originalHome = os.homedir;
os.homedir = () => home;
const { withFileLock } = await import('../src/utils/file-lock.js');
const { heldLocks, runExclusive, runGeneration } = await import('../src/browser/queue.js');
const { armDownload, DOWNLOAD_DIR, pruneDownloads } = await import('../src/browser/downloads.js');
const { acquireSharedSession, releaseSharedSession, closeSharedSession, profileDirFor, resolveBrowser } = await import('../src/browser/session.js');
const {
  ensureSharedBrowser, readRunInfo, writeRunInfo, liveRunInfo, stopSharedBrowser, unpublishIfIdle, withLaunchLock, withLoginWindow, RUN_DIR,
} = await import('../src/browser/broker.js');
os.homedir = originalHome;
assert.equal(RUN_DIR, path.join(home, '.web-image-bridge', 'run'));
after(() => fs.rmSync(home, { recursive: true, force: true }));

test('an unsupported channel cannot silently resolve to a stable browser', (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: '', BROWSER_CHANNEL: 'chrome-beta' };
  assert.throws(() => resolveBrowser(), /BROWSER_CHANNEL=chrome-beta.*BROWSER_PATH/);
  process.env.BROWSER_PATH = home;
  assert.throws(() => resolveBrowser(), /BROWSER_PATH must point/);
});

test('one provider queues in order even after failure, other providers can run concurrently', async () => {
  const trace: string[] = [];
  const first = runExclusive('gemini', async () => {
    trace.push('first');
    await runExclusive('chatgpt', async () => {
      assert.deepEqual(heldLocks().map((l) => l.key).sort(), ['chatgpt', 'gemini']);
      trace.push('parallel');
    });
    throw new Error('expected');
  });
  const second = runExclusive('gemini', async () => trace.push('second'));
  const third = runExclusive('gemini', async () => trace.push('third'));
  await Promise.all([assert.rejects(first, /expected/), second, third]);
  assert.deepEqual(trace, ['first', 'parallel', 'second', 'third']);
  assert.deepEqual(heldLocks(), []);
});

test('only siblings share a provider lock, and the last sibling releases it', async () => {
  const trace: string[] = [];
  let finish!: () => void;
  const first = runGeneration('gemini', 'batch', async () => {
    trace.push('first');
    await new Promise<void>((r) => { finish = r; });
  });
  const next = runGeneration('gemini', 'other', async () => trace.push('other'));
  const check = runExclusive('gemini', async () => trace.push('check'));
  await assert.rejects(runGeneration('gemini', 'batch', async () => {
    trace.push('sibling');
    throw new Error('one failed');
  }), /one failed/);
  assert.deepEqual(trace, ['first', 'sibling']);
  assert.deepEqual(heldLocks().map((l) => l.key), ['gemini']);
  finish();
  await Promise.all([first, next, check]);
  assert.deepEqual(trace, ['first', 'sibling', 'other', 'check']);
  assert.deepEqual(heldLocks(), []);
});

test('a batch can lose one or all waiters without taking another task’s lock', async () => {
  let sibling!: Promise<number>;
  await runExclusive('chatgpt', async () => {
    const cancel = new AbortController();
    const never = async () => assert.fail('canceled job started');
    const first = runGeneration('chatgpt', 'a', never, undefined, cancel.signal);
    sibling = runGeneration('chatgpt', 'a', async () => 42);
    const last = runGeneration('chatgpt', 'b', never, undefined, cancel.signal);
    cancel.abort(new Error('canceled'));
    await Promise.all([assert.rejects(first, /canceled/), assert.rejects(last, /canceled/)]);
    assert.deepEqual(heldLocks().map((l) => l.key), ['chatgpt']);
  });
  assert.equal(await sibling, 42);
  await runExclusive('chatgpt', async () => {});
  assert.deepEqual(heldLocks(), []);
});

test('stale lock cleanup rechecks ownership and never removes a live replacement', async () => {
  const file = path.join(home, 'stale.lock');
  const dead = JSON.stringify({ pid: -1 });
  fs.writeFileSync(file, dead, 'utf-8');
  const waiting = withFileLock(file, async () => assert.fail('stole live replacement'), 20);
  const live = '\uFEFF' + JSON.stringify({ pid: process.pid });
  fs.writeFileSync(file, live, 'utf-8');
  await assert.rejects(waiting, /Timed out waiting for lock/);
  assert.equal(fs.readFileSync(file, 'utf-8'), live);
  fs.writeFileSync(file, dead, 'utf-8');
  fs.writeFileSync(file + '.reap', dead, 'utf-8');
  await withFileLock(file, async () => assert.equal(fs.existsSync(file), true));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + '.reap'), false);
});

test('a launch lock with a live PID cannot be broken by age, and is not a task lock', async () => {
  await withLaunchLock('test', async () => {
    const file = path.join(RUN_DIR, 'browser-test.launch.lock');
    fs.utimesSync(file, 1, 1);
    await assert.rejects(withFileLock(file, async () => assert.fail('stole launch lock'), 20), /Timed out/);
    assert.deepEqual(heldLocks(), []);
  });
});

test('a native login reserves even an unused profile and releases it on failure', async () => {
  const file = path.join(RUN_DIR, 'browser-login.launch.lock');
  await assert.rejects(withLoginWindow('login', async (stopped) => {
    assert.equal(stopped, false);
    await assert.rejects(withFileLock(file, async () => assert.fail('started during login'), 20), /Timed out/);
    throw new Error('login launch failed');
  }), /login launch failed/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await withLoginWindow('login', async (stopped) => stopped), false);
});

test('login holds the launch lock across idle browser shutdown and the whole window lifetime', async (t) => {
  const target = { id: 'idle', label: 'Test' };
  const info = {
    browserId: target.id, keeperPid: 123, browserPid: 456, port: 1234,
    profileDir: profileDirFor(target), visibility: 'headless', startedAt: new Date().toISOString(),
  };
  fs.mkdirSync(info.profileDir, { recursive: true });
  fs.writeFileSync(path.join(info.profileDir, 'DevToolsActivePort'), '1234\n/devtools/browser/ours', 'utf-8');
  writeRunInfo(info);
  const commands: string[] = [];
  const file = path.join(RUN_DIR, 'browser-idle.launch.lock');
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(signal, 0);
    if (pid === info.browserPid && commands.length) throw new Error('browser exited');
    return true;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:1234/devtools/browser/ours' }));
  t.mock.method(chromium, 'connectOverCDP', async () => ({
    newBrowserCDPSession: async () => ({ send: async (command: string) => commands.push(command) }),
    async close() {},
  }));
  const result = await withLoginWindow(target.id, async (stopped) => {
    assert.equal(stopped, true);
    assert.deepEqual(commands, ['Browser.close']);
    assert.equal(readRunInfo(target.id), null);
    await assert.rejects(withFileLock(file, async () => assert.fail('keeper restarted during login'), 20), /Timed out/);
    return 'closed';
  });
  assert.equal(result, 'closed');
  assert.equal(fs.existsSync(file), false);
});

test('shutdown rechecks task ownership and rejects a stale port reused by another browser', async (t) => {
  const target = { id: 'test', label: 'Test' };
  const info = {
    browserId: target.id, keeperPid: 123, browserPid: 456, port: 1234,
    profileDir: profileDirFor(target), visibility: 'visible', startedAt: new Date().toISOString(),
  };
  fs.mkdirSync(info.profileDir, { recursive: true });
  fs.writeFileSync(path.join(info.profileDir, 'DevToolsActivePort'), '1234\n/devtools/browser/ours', 'utf-8');
  writeRunInfo(info);
  t.mock.method(process, 'kill', (_pid: number, signal: number) => {
    assert.equal(signal, 0, 'only PID checks are allowed');
    return true;
  });
  let endpoint = 'someone-else';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:1234/devtools/browser/${endpoint}` }));
  t.mock.method(chromium, 'connectOverCDP', () => assert.fail('unexpected browser connection'));
  assert.equal(await liveRunInfo(target.id), null);
  assert.equal(await stopSharedBrowser(target.id), false);
  endpoint = 'ours';
  await runExclusive('task-test', async () => {
    await assert.rejects(ensureSharedBrowser(target, 'headless'), /shared browser is busy in visible mode/);
    await assert.rejects(stopSharedBrowser(target.id), /shared browser is busy/);
    await assert.rejects(withLoginWindow(target.id, async () => assert.fail('interrupted a task')), /shared browser is busy/);
    assert.deepEqual(readRunInfo(target.id), info);
    await withLaunchLock(target.id, async () => {
      assert.equal(unpublishIfIdle(info, ['task-test']), true);
      assert.equal(readRunInfo(target.id), null);
    });
  });
});

function fakeDownload(fail = false) {
  const cdp = Object.assign(new EventEmitter(), {
    detached: false,
    async detach() { this.detached = true; },
    async send() { if (fail) throw new Error('CDP setup failed'); },
  });
  const pageSession = {
    detached: false,
    async detach() { this.detached = true; },
    async send() { return { frameTree: { frame: { id: 'ours' } } }; },
  };
  const page = {
    context: () => ({
      browser: () => ({ newBrowserCDPSession: async () => cdp }),
      newCDPSession: async () => pageSession,
    }),
  } as unknown as Page;
  return { cdp, page, pageSession };
}

test('a browser-wide download from another page cannot win the file race', async () => {
  const { cdp, page, pageSession } = fakeDownload();
  const armed = await armDownload(page, 1000);
  try {
    for (const guid of ['other', 'ours']) {
      fs.writeFileSync(path.join(DOWNLOAD_DIR, guid), guid, 'utf-8');
      cdp.emit('Browser.downloadWillBegin', { guid, frameId: guid });
      cdp.emit('Browser.downloadProgress', { guid, state: 'completed' });
    }
    assert.equal((await armed.result)?.toString(), 'ours');
    pruneDownloads();
    assert.equal(fs.readFileSync(path.join(DOWNLOAD_DIR, 'other'), 'utf-8'), 'other');
  } finally {
    await armed.dispose();
  }
  assert.ok(cdp.detached && pageSession.detached);
});

test('download sessions detach on setup failure and disposal settles a pending result', async () => {
  const failed = fakeDownload(true);
  await assert.rejects(armDownload(failed.page), /CDP setup failed/);
  assert.ok(failed.cdp.detached && failed.pageSession.detached);
  const pending = fakeDownload();
  const armed = await armDownload(pending.page);
  await armed.dispose();
  assert.equal(await armed.result, null);
  assert.ok(pending.cdp.detached);
});

test('releasing a disconnected MCP session cannot close a replacement still in use', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid', BROWSER_IDLE_MS: '5' };
  t.mock.method(chromium, 'connectOverCDP', async (_url: string, opts: { noDefaults: boolean }) => {
    assert.equal(opts.noDefaults, true);
    let connected = true;
    const browser = new EventEmitter();
    return Object.assign(browser, {
      contexts: () => [new EventEmitter()],
      isConnected: () => connected,
      async close() { connected = false; browser.emit('disconnected'); },
    });
  });
  try {
    const old = await acquireSharedSession();
    await old.browser.close();
    const next = await acquireSharedSession();
    const same = await acquireSharedSession();
    assert.equal(next, same);
    releaseSharedSession(old);
    releaseSharedSession(same);
    await delay(30);
    assert.ok(next.browser.isConnected());
    releaseSharedSession(next);
    await delay(30);
    assert.equal(next.browser.isConnected(), false);
  } finally {
    await closeSharedSession();
  }
});
