import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Browser, type Page } from 'playwright-core';

// Import APP_HOME consumers only after isolating the test. No browser is launched.
delete process.env.WIB_SERIAL;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-browser-'));
const originalHome = os.homedir;
os.homedir = () => home;
const { withFileLock } = await import('../src/utils/file-lock.js');
const { heldLocks, locksOn, loginLocks, runExclusive, runExclusiveAll, runGeneration, withSubmitLock } = await import('../src/browser/queue.js');
const { armDownload, DOWNLOAD_DIR, folderIsKept, pruneDownloads } = await import('../src/browser/downloads.js');
const { browserIdFor, platformOf, profileDirFor, programOf } = await import('../src/browser/profiles.js');
const { acquireSharedSession, releaseSharedSession, closeSharedSessions, browserFor, noDownloadsPanelArgs, resolveBrowser, sameProcessArgs } = await import('../src/browser/session.js');
const { visibilityForProvider } = await import('../src/browser/visibility.js');
const {
  ensureSharedBrowser, readRunInfo, runningBrowsers, writeRunInfo, liveRunInfo, stopSharedBrowser, unpublishIfIdle, withLaunchLock, withLoginWindow, RUN_DIR,
} = await import('../src/browser/broker.js');
os.homedir = originalHome;
assert.equal(RUN_DIR, path.join(home, '.web-image-bridge', 'run'));
after(() => fs.rmSync(home, { recursive: true, force: true }));

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 5000; !done(); await delay(10)) assert.ok(Date.now() < end, 'timed out');
}

test('an unsupported channel cannot silently resolve to a stable browser', (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: '', BROWSER_CHANNEL: 'chrome-beta' };
  assert.throws(() => resolveBrowser(), /BROWSER_CHANNEL=chrome-beta.*BROWSER_PATH/);
  process.env.BROWSER_PATH = home;
  assert.throws(() => resolveBrowser(), /BROWSER_PATH must point/);
});

test('Edge stays in the process that was started, for a login as well as for the shared browser', () => {
  const skip = ['--edge-skip-compat-layer-relaunch'];
  assert.deepEqual(sameProcessArgs({ id: 'msedge', label: 'Edge' }), skip);
  assert.deepEqual(sameProcessArgs({ id: 'msedge-gemini', label: 'Edge' }), skip);
  assert.deepEqual(sameProcessArgs({ id: 'custom', label: 'Edge', executablePath: path.join('x', 'MSEdge.exe') }), skip);
  assert.deepEqual(sameProcessArgs({ id: 'chrome', label: 'Chrome', executablePath: path.join('x', 'chrome.exe') }), []);
  // Its downloads panel is a page that never answers in the windows of other tasks. Nobody else has one.
  assert.deepEqual(noDownloadsPanelArgs({ id: 'msedge', label: 'Edge' }), ['--disable-features=msDownloadsHub']);
  assert.deepEqual(noDownloadsPanelArgs({ id: 'chrome', label: 'Chrome' }), []);
});

test('each platform has a browser of its own: the same program on another profile', (t) => {
  const ids = (['chatgpt', 'gemini', 'muse'] as const).map((p) => browserIdFor('msedge', p));
  // ChatGPT keeps the profile that all shared up to 0.9, with its login.
  assert.deepEqual(ids, ['msedge', 'msedge-gemini', 'msedge-muse']);
  assert.deepEqual(ids.map(platformOf), ['chatgpt', 'gemini', 'muse']);
  assert.deepEqual(ids.map(programOf), ['msedge', 'msedge', 'msedge']);
  assert.equal(new Set(ids.map(profileDirFor)).size, 3);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath };
  assert.deepEqual(browserFor('gemini'), { ...resolveBrowser(), id: 'custom-gemini' });
  process.env.BROWSER_CDP_URL = 'http://cdp.invalid';
  assert.deepEqual(browserFor('gemini'), resolveBrowser(), 'the browser of the user is one for all');
});

test('a task keeps only the browser of its platform busy', async () => {
  const busy = () => ['msedge', 'msedge-gemini', 'msedge-muse'].map((id) => locksOn(id).map((l) => l.key));
  await runExclusiveAll(['gemini', 'muse-video', 'chatgpt-preview'], async () => {
    assert.deepEqual(busy(), [['chatgpt-preview'], ['gemini'], ['muse-video']]);
  });
  // WIB_SERIAL, and the tasks of a version up to 0.9 that still runs: they do not tell where they work.
  for (const key of ['all-providers', 'task-12-3', 'preview']) {
    await runExclusive(key, async () => assert.deepEqual(busy(), [[key], [key], [key]]));
  }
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

test('whatever changes a login waits for the videos, too, and for one lock only when everything shares it', async (t) => {
  t.after(() => { delete process.env.WIB_SERIAL; });
  let finish!: () => void;
  const video = runGeneration('muse-video', undefined, () => new Promise<void>((r) => (finish = r)));
  let held: string[] | undefined;
  const logout = runExclusiveAll(loginLocks('muse'), async () => { held = heldLocks().map((l) => l.key).sort(); });
  // A picture of the same platform is not kept waiting by the video, nor by the logout that waits for it.
  assert.equal(await runGeneration('muse', undefined, async () => 'picture'), 'picture');
  assert.equal(held, undefined);
  finish();
  await Promise.all([video, logout]);
  assert.deepEqual(held, ['muse', 'muse-submit', 'muse-video']);
  process.env.WIB_SERIAL = '1';
  assert.deepEqual(loginLocks('muse'), ['all-providers']);
  assert.equal(await runExclusiveAll(loginLocks('muse'), async () => 'no deadlock'), 'no deadlock');
  assert.deepEqual(heldLocks(), []);
});

test('a video holds up the pictures of its platform only until it has been sent', async (t) => {
  t.after(() => { delete process.env.WIB_SERIAL; });
  const trace: string[] = [];
  let finish!: () => void;
  const video = runExclusive('flow-video', async () => {
    await withSubmitLock('flow', async () => {
      trace.push('form of the video');
      await delay(50);
      trace.push('video sent');
    });
    await new Promise<void>((r) => (finish = r));
    trace.push('video done');
  });
  const waits: string[] = [];
  const picture = () => runExclusive('flow', () => withSubmitLock('flow', async () => {
    assert.deepEqual(heldLocks().map((l) => l.key).sort(), ['flow', 'flow-submit', 'flow-video']);
    trace.push('picture');
    throw new Error('expected');
  }, (msg) => waits.push(msg)));
  await assert.rejects(picture(), /expected/);
  assert.match(waits.join(), /flow-submit/);
  // Whoever is cancelled while waiting for it leaves nothing behind.
  await withSubmitLock('flow', async () => {
    await assert.rejects(withSubmitLock('flow', async () => trace.push('never'), undefined, AbortSignal.timeout(20)), { name: 'TimeoutError' });
  });
  finish();
  await video;
  assert.deepEqual(trace, ['form of the video', 'video sent', 'picture', 'video done']);
  assert.deepEqual(heldLocks(), []);
  process.env.WIB_SERIAL = '1';
  await runExclusive('all-providers', () => withSubmitLock('flow', async () => assert.deepEqual(heldLocks().map((l) => l.key), ['all-providers'], 'no deadlock')));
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

test('login holds the launch lock across idle browser shutdown and the whole window lifetime, while another platform works', async (t) => {
  const running = (browserId: string, port: number) => {
    const info = { browserId, keeperPid: 123, browserPid: port, port, profileDir: profileDirFor(browserId), visibility: 'headless', startedAt: new Date().toISOString() };
    fs.mkdirSync(info.profileDir, { recursive: true });
    fs.writeFileSync(path.join(info.profileDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/ours`, 'utf-8');
    writeRunInfo(info);
    return info;
  };
  const neighbor = running('idle', 1233);
  const info = running('idle-gemini', 1234);
  const target = { id: info.browserId };
  const commands: string[] = [];
  const file = path.join(RUN_DIR, 'browser-idle-gemini.launch.lock');
  t.mock.method(process, 'kill', (pid: number, signal: number) => {
    assert.equal(signal, 0);
    if (pid === info.browserPid && commands.length) throw new Error('browser exited');
    return true;
  });
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    Response.json({ webSocketDebuggerUrl: `ws://${new URL(url).host}/devtools/browser/ours` }));
  t.mock.method(chromium, 'connectOverCDP', async (url: string) => {
    assert.equal(url, 'http://127.0.0.1:1234', 'the other browser is left alone');
    return { newBrowserCDPSession: async () => ({ send: async (command: string) => commands.push(command) }), async close() {} };
  });
  const result = await runExclusive('chatgpt', () => withLoginWindow(target.id, async (stopped) => {
    assert.equal(stopped, true);
    assert.deepEqual(commands, ['Browser.close']);
    assert.equal(readRunInfo(target.id), null);
    assert.deepEqual(await runningBrowsers(), [neighbor]);
    await assert.rejects(withFileLock(file, async () => assert.fail('keeper restarted during login'), 20), /Timed out/);
    return 'closed';
  }));
  assert.equal(result, 'closed');
  assert.equal(fs.existsSync(file), false);
});

/** A shared browser that seems to run. `port.answers`: whose browser is found at its port. */
function seemsToRun(t: TestContext, browserId: string, visibility: string, port = { answers: 'ours' }) {
  const info = {
    browserId, keeperPid: 123, browserPid: 456, port: 1234, profileDir: profileDirFor(browserId), visibility, startedAt: new Date().toISOString(),
  };
  fs.mkdirSync(info.profileDir, { recursive: true });
  fs.writeFileSync(path.join(info.profileDir, 'DevToolsActivePort'), '1234\n/devtools/browser/ours', 'utf-8');
  writeRunInfo(info);
  t.mock.method(process, 'kill', (_pid: number, signal: number) => {
    assert.equal(signal, 0, 'only PID checks are allowed');
    return true;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:1234/devtools/browser/${port.answers}` }));
  t.mock.method(chromium, 'connectOverCDP', () => assert.fail('unexpected browser connection'));
  return info;
}

test('shutdown rechecks task ownership and rejects a stale port reused by another browser', async (t) => {
  const target = { id: 'test', label: 'Test' };
  const port = { answers: 'someone-else' };
  const info = seemsToRun(t, target.id, 'visible', port);
  assert.equal(await liveRunInfo(target.id), null);
  assert.equal(await stopSharedBrowser(target.id), false);
  port.answers = 'ours';
  await runExclusive('task-test', async () => {
    await assert.rejects(ensureSharedBrowser(target, 'headless', [], 0), /shared browser is busy in visible mode/);
    await assert.rejects(stopSharedBrowser(target.id), /shared browser is busy/);
    await assert.rejects(withLoginWindow(target.id, async () => assert.fail('interrupted a task')), /shared browser is busy/);
    assert.deepEqual(readRunInfo(target.id), info);
    await withLaunchLock(target.id, async () => {
      assert.equal(unpublishIfIdle(info, ['task-test']), true);
      assert.equal(readRunInfo(target.id), null);
    });
  });
});

test('a task waits until the browser can change its mode, and never holds up those that use it meanwhile', async (t) => {
  assert.deepEqual([{}, { FLOW_VISIBILITY: 'offscreen' }].map((env) => visibilityForProvider('flow', env)), ['headless', 'offscreen']);
  const target = { id: 'msedge-flow', label: 'Edge' };
  const info = seemsToRun(t, target.id, 'headless');
  const flow = () => heldLocks().find(({ key }) => key === 'flow');
  let finish = () => {};
  const video = runExclusive('flow-video', () => new Promise<void>((resolve) => { finish = resolve; }));
  await until(() => heldLocks().length === 1);

  const wants = (patience: number) => runExclusive('flow', async () => {
    try {
      return await ensureSharedBrowser(target, 'offscreen', ['flow'], patience);
    } finally {
      assert.equal(flow()?.waiting, undefined, 'from now on its page may be in the browser');
    }
  });
  const picture = wants(20_000);
  await until(() => !!flow()?.waiting);
  assert.deepEqual(readRunInfo(target.id), info, 'nobody closes a browser that is in use');
  await assert.rejects(stopSharedBrowser(target.id), /busy/);
  // Two that wait would otherwise wait for each other.
  await withLaunchLock(target.id, async () => {
    assert.equal(unpublishIfIdle(info, ['flow-video']), true, 'only the task itself is in the browser');
    writeRunInfo({ ...info, visibility: 'offscreen' });
  });
  assert.equal((await picture).visibility, 'offscreen');
  assert.equal((await ensureSharedBrowser(target, 'headless')).visibility, 'offscreen', 'no window shows in either mode');

  writeRunInfo(info);
  await assert.rejects(wants(500), /shared browser is busy in headless mode; requested offscreen/);
  assert.deepEqual([flow(), readRunInfo(target.id)], [undefined, info]);
  finish();
  await video;
});

/** A browser with pages of its own. `folder` lists what happened to its download folder. */
function fakeBrowser(fail?: 'folder' | 'page') {
  const folder: string[] = [];
  const sessions: { detached: boolean }[] = [];
  const session = (send: (command: string) => void) => {
    const s = Object.assign(new EventEmitter(), {
      detached: false,
      async detach() { s.detached = true; folder.push('reset'); },
      async send(command: string) { send(command); },
    });
    sessions.push(s);
    return s;
  };
  const browser = {
    newBrowserCDPSession: async () => session((command) => {
      assert.equal(command, 'Browser.setDownloadBehavior');
      if (fail === 'folder') throw new Error('CDP setup failed');
      folder.push('set');
    }),
  } as unknown as Browser;
  const newPage = () => {
    const cdp = session(() => { if (fail === 'page') throw new Error('CDP setup failed'); });
    cdp.detach = async () => { cdp.detached = true; };
    const context = { browser: () => browser, newCDPSession: async () => cdp };
    const save = (guid: string, text: string | null) => {
      cdp.emit('Page.downloadWillBegin', { guid, frameId: 'any', suggestedFilename: 'x' });
      if (text !== null) fs.writeFileSync(path.join(DOWNLOAD_DIR, guid), text, 'utf-8');
      cdp.emit('Page.downloadProgress', { guid, state: text === null ? 'canceled' : 'completed' });
    };
    return { page: { context: () => context } as unknown as Page, save };
  };
  return { browser, newPage, folder, sessions };
}

test('a task that is done does not take the download folder away from one that still waits', async () => {
  const { newPage, folder, sessions } = fakeBrowser();
  const picture = newPage();
  const clip = newPage();
  const [first, second] = await Promise.all([armDownload(picture.page), armDownload(clip.page)]);
  assert.deepEqual(folder, ['set'], 'one setting for both');
  picture.save('picture', 'a picture');
  assert.equal((await first.result)?.toString(), 'a picture');
  await first.dispose();
  assert.deepEqual(folder, ['set'], 'the clip is still on its way');
  clip.save('clip', 'a clip');
  assert.equal((await second.result)?.toString(), 'a clip');
  await second.dispose();
  // In the user's own browser, later downloads go where they always went.
  assert.deepEqual(folder, ['set', 'reset']);
  assert.ok(sessions.every((s) => s.detached));
  const again = await armDownload(picture.page);
  await again.dispose();
  assert.equal(await again.result, null, 'disposal settles a pending result');
  assert.deepEqual(folder, ['set', 'reset', 'set', 'reset']);
  await until(() => fs.readdirSync(DOWNLOAD_DIR).length === 0);
});

test('the shared browser keeps its folder: no task sets or drops it', async () => {
  const { browser, newPage, folder } = fakeBrowser();
  folderIsKept(browser);
  const { page, save } = newPage();
  const armed = await armDownload(page);
  save('kept', 'original');
  save('second', 'the user clicked twice');
  assert.equal((await armed.result)?.toString(), 'original');
  await armed.dispose();
  const canceled = await armDownload(page);
  save('canceled', null);
  assert.equal(await canceled.result, null);
  await canceled.dispose();
  assert.deepEqual(folder, []);
  // What nobody took is removed later, when no other browser can still be writing it.
  pruneDownloads();
  assert.equal(fs.readFileSync(path.join(DOWNLOAD_DIR, 'second'), 'utf-8'), 'the user clicked twice');
  const old = new Date(Date.now() - 2 * 3600_000);
  fs.utimesSync(path.join(DOWNLOAD_DIR, 'second'), old, old);
  pruneDownloads();
  await until(() => fs.readdirSync(DOWNLOAD_DIR).length === 0);
});

test('a download that cannot be prepared leaves no connection open', async () => {
  for (const fail of ['folder', 'page'] as const) {
    const { newPage, sessions } = fakeBrowser(fail);
    const { page } = newPage();
    await assert.rejects(armDownload(page), /CDP setup failed/);
    await assert.rejects(armDownload(page), /CDP setup failed/, 'and the next task tries again');
    assert.ok(sessions.filter((s, i) => i > 0 || fail === 'page').every((s) => s.detached));
  }
});

test('releasing a disconnected MCP session cannot close a replacement still in use', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid', BROWSER_IDLE_MS: '5' };
  t.mock.method(chromium, 'connectOverCDP', async (_url: string, opts: { noDefaults: boolean; maxPageAttachTime: number }) => {
    assert.equal(opts.noDefaults, true);
    assert.ok(opts.maxPageAttachTime > 0, 'one page that does not answer must not keep a new task out');
    let connected = true;
    const browser = new EventEmitter();
    return Object.assign(browser, {
      contexts: () => [new EventEmitter()],
      isConnected: () => connected,
      async close() { connected = false; browser.emit('disconnected'); },
    });
  });
  try {
    const old = await acquireSharedSession({ provider: 'chatgpt' });
    await old.browser.close();
    const next = await acquireSharedSession({ provider: 'chatgpt' });
    const same = await acquireSharedSession({ provider: 'gemini' }); // The browser of the user is one for all.
    assert.equal(next, same);
    releaseSharedSession(old);
    releaseSharedSession(same);
    await delay(30);
    assert.ok(next.browser.isConnected());
    releaseSharedSession(next);
    await delay(30);
    assert.equal(next.browser.isConnected(), false);
  } finally {
    await closeSharedSessions();
  }
});
