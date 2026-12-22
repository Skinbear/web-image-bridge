import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { chromium } from 'playwright-core';

// A simulated keeper and CDP connection. No installed browser, account or network required.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-logout-'));
const originalHome = os.homedir;
os.homedir = () => home;
const { Channels } = await import('../src/studio/channels.js');
const { Studio } = await import('../src/studio/studio.js');
const { READ_OPS, WRITE_OPS } = await import('../src/studio/types.js');
const { selectorsFor } = await import('../src/providers/config.js');
const { needsConnection, setConnection } = await import('../src/browser/connections.js');
const { checkLogin, generate, listModels, routingEnv } = await import('../src/runner.js');
const { describeError } = await import('../src/errors.js');
const { heldLocks, runExclusive } = await import('../src/browser/queue.js');
const { writeRunInfo, RUN_DIR } = await import('../src/browser/broker.js');
const { providerOrder } = await import('../src/providers/router.js');
const { closeSharedSession, profileDirFor, resolveBrowser } = await import('../src/browser/session.js');
os.homedir = originalHome;
assert.equal(RUN_DIR, path.join(home, '.web-image-bridge', 'run'));
after(() => fs.rmSync(home, { recursive: true, force: true }));

test('logout is a write for one provider, never an external browser or a custom website', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid' };
  const studio = new Studio(() => '', path.join(home, 'studio'));
  assert.ok(WRITE_OPS.includes('logout'));
  assert.ok(!new Set<string>(READ_OPS).has('logout'));
  await assert.rejects(studio.call('logout', { provider: 'auto' }), /provider/);
  await assert.rejects(studio.call('logout', { provider: 'gemini' }), /外部浏览器/);
  delete process.env.BROWSER_CDP_URL;
  const file = path.join(home, 'selectors.json');
  fs.writeFileSync(file, JSON.stringify({ gemini: { ...selectorsFor('gemini'), url: 'https://other.invalid/' } }), 'utf-8');
  process.env.WIB_SELECTORS = file;
  await assert.rejects(studio.call('logout', { provider: 'gemini' }), /自定义网站/);
  assert.equal(studio.busy, false);
});

test('a stale studio draft cannot submit to a disabled channel', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid', DISABLED_PROVIDERS: 'gemini' };
  const studio = new Studio(() => '', path.join(home, 'disabled'));
  await assert.rejects(studio.call('generate', { prompt: 'stale', provider: 'gemini' }), /Gemini 已在生图渠道里停用/);
  assert.equal(studio.busy, false);
});

test('local logout waits for the channel lock, isolates cookies and persists success only', async (t) => {
  const env = process.env;
  t.after(async () => { await closeSharedSession(); process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, WIB_SERIAL: '' };
  const target = resolveBrowser();
  const profileDir = profileDirFor(target);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '2345\n/devtools/browser/mock', 'utf-8');
  writeRunInfo({ browserId: target.id, keeperPid: process.pid, browserPid: process.pid, port: 2345, profileDir, visibility: 'headless', startedAt: '' });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:2345/devtools/browser/mock' }));

  const gpt = ['.chatgpt.com', 'chatgpt.com', 'auth.openai.com', '.openai.com'];
  const gemini = ['.google.com', 'gemini.google.com', 'accounts.google.com'];
  const muse = ['.muse.ai', 'muse.ai', 'www.muse.ai', 'auth.meta.com'];
  const others = ['chatgpt.com.invalid', 'notgoogle.com', 'mail.google.com', 'foo.invalid', 'notmuse.ai', '.meta.com', '.facebook.com'];
  let cookies = [...gpt, ...gemini, ...muse, ...others];
  const locks: string[][] = [];
  let fail = false;
  const context = Object.assign(new EventEmitter(), {
    async addInitScript() {},
    async clearCookies({ domain }: { domain: RegExp }) {
      locks.push(heldLocks().map((l) => l.key).sort());
      if (fail) throw new Error('mock browser disconnected');
      cookies = cookies.filter((host) => !domain.test(host));
    },
  });
  t.mock.method(chromium, 'connectOverCDP', async () => Object.assign(new EventEmitter(), {
    contexts: () => [context], isConnected: () => true, async close() {},
  }));
  const file = path.join(home, 'channels.json');
  const events = new EventEmitter();
  const channels = new Channels(file, () => { if (!channels.changingSession) events.emit('idle'); }, profileDir);
  await channels.seen('chatgpt', 'logged_in');
  await channels.seen('gemini', 'logged_in');
  // An old check may have seen Google's session from ChatGPT. It cannot authorize
  // any requests, even with Google cookies present and a warm browser connection.
  const site = selectorsFor('gemini').url;
  const disconnected = channels.stamp();
  assert.equal(channels.view()[1].login, 'logged_out');
  assert.equal(channels.view()[1].needsConnection, true);
  assert.equal(channels.view()[1].checkedAt, undefined);
  assert.equal(needsConnection('gemini', null, site), false);
  assert.equal(needsConnection('gemini', profileDir, 'https://other.invalid/'), false);
  assert.equal(needsConnection('chatgpt', profileDir, selectorsFor('chatgpt').url), false);
  assert.deepEqual(await checkLogin(['gemini'], { shared: true }), { gemini: 'logged_out' });
  await assert.rejects(listModels('gemini'), { code: 'AUTH_REQUIRED' });
  await assert.rejects(generate({ provider: 'gemini', allowFallback: false },
    { prompt: 'must never reach Gemini', outputDir: home }, {}, { shared: true }), { code: 'AUTH_REQUIRED' });
  assert.deepEqual(cookies, [...gpt, ...gemini, ...muse, ...others]);

  setConnection('gemini', profileDir, site, true);
  assert.notEqual(channels.stamp(), disconnected);
  assert.equal(needsConnection('gemini', profileDir, site), false);
  assert.equal(needsConnection('gemini', path.join(home, 'different-profile'), site), true);
  const cleared = once(events, 'idle');
  await runExclusive('chatgpt', async () => {
    channels.logout('chatgpt');
    assert.equal(channels.view()[0].busy, 'logout');
    assert.throws(() => channels.logout('gemini'), /登录状态/);
    assert.throws(() => channels.login('chatgpt'), /退出登录/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locks.length, 0);
  });
  await cleared;
  assert.deepEqual(cookies, [...gemini, ...muse, ...others]);
  assert.deepEqual(new Channels(file, () => {}, profileDir).view().map((c) => [c.id, c.login]), [['chatgpt', 'logged_out'], ['gemini', 'logged_in'], ['muse', 'logged_out']]);

  fail = true;
  channels.logout('gemini');
  await once(events, 'idle');
  assert.equal(channels.view()[1].login, 'logged_in');
  assert.equal(needsConnection('gemini', profileDir, site), false);
  assert.match(channels.view()[1].problem!, /无法确认退出登录/);
  fail = false;
  process.env.WIB_SERIAL = '1';
  channels.logout('gemini');
  await once(events, 'idle');
  assert.equal(channels.view()[1].login, 'logged_out');
  assert.equal(needsConnection('gemini', profileDir, site), true);
  assert.equal(channels.view()[1].problem, undefined);
  assert.deepEqual(cookies, [...muse, ...others]);
  assert.deepEqual(locks, [['chatgpt', 'chatgpt-video'], ['gemini', 'gemini-video'], ['all-providers']]);

  // Muse signs in through auth.meta.com. Other sites of Meta are none of our business.
  delete process.env.WIB_SERIAL;
  setConnection('muse', profileDir, selectorsFor('muse').url, true);
  await channels.seen('muse', 'logged_in');
  assert.equal(channels.view()[2].login, 'logged_in');
  // A chat may be making a video with it right now.
  const signedOut = once(events, 'idle');
  await runExclusive('muse-video', async () => {
    channels.logout('muse');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locks.length, 3);
  });
  await signedOut;
  assert.deepEqual(locks.at(-1), ['muse', 'muse-video']);
  assert.equal(channels.view()[2].needsConnection, true);
  assert.deepEqual(cookies, others);
  assert.deepEqual(heldLocks(), []);
});

test('Muse joins the automatic choice once the user has signed in to it, and is asked for only then', async (t) => {
  const env = process.env;
  t.after(async () => { await closeSharedSession(); process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, DEFAULT_PROVIDER_ORDER: '', DISABLED_PROVIDERS: '' };
  const profileDir = path.join(home, 'muse-profile');
  const site = selectorsFor('muse').url;
  const order = (saved = {}) => providerOrder(routingEnv(saved, profileDir));
  assert.deepEqual(order(), ['chatgpt', 'gemini'], 'nothing changes for those who do not use it');
  assert.deepEqual(order({ preferredProvider: 'muse' }), ['chatgpt', 'gemini']);
  assert.deepEqual(order({ disabledProviders: ['gemini'] }), ['chatgpt']);
  assert.deepEqual(order({ disabledProviders: ['chatgpt', 'gemini'] }), ['muse'], 'the only one left is not swapped for one that is switched off');
  assert.deepEqual(order({ disabledProviders: ['chatgpt', 'gemini', 'muse'] }), []);
  fs.mkdirSync(profileDir, { recursive: true });
  setConnection('muse', profileDir, site, true);
  assert.deepEqual(order(), ['chatgpt', 'gemini', 'muse']);
  assert.deepEqual(order({ preferredProvider: 'muse' }), ['muse', 'chatgpt', 'gemini']);
  assert.deepEqual(order({ disabledProviders: ['muse'] }), ['chatgpt', 'gemini']);
  setConnection('muse', profileDir, site, false);
  assert.deepEqual(order(), ['chatgpt', 'gemini']);
  // A browser of the user's own does not tell whether Muse is signed in there.
  assert.deepEqual(providerOrder(routingEnv({}, null)), ['chatgpt', 'gemini']);
  assert.deepEqual(providerOrder(routingEnv({ preferredProvider: 'muse' }, null)), ['muse', 'chatgpt', 'gemini']);
  process.env.DEFAULT_PROVIDER_ORDER = 'gemini, Muse';
  assert.deepEqual(providerOrder(routingEnv({}, null)), ['gemini', 'muse', 'chatgpt']);
  process.env.DEFAULT_PROVIDER_ORDER = '';
  // A selector file of the user's own, from a time before Muse: the bundled selectors serve for it.
  const file = path.join(home, 'old-selectors.json');
  fs.writeFileSync(file, JSON.stringify({ chatgpt: selectorsFor('chatgpt'), gemini: selectorsFor('gemini') }), 'utf-8');
  process.env.WIB_SELECTORS = file;
  assert.deepEqual(order(), ['chatgpt', 'gemini']);
  setConnection('muse', profileDir, site, true);
  assert.deepEqual(order(), ['chatgpt', 'gemini', 'muse']);
});

test('a video goes to Muse alone, and never to a platform that cannot make one', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid' };
  await assert.rejects(generate({ provider: 'chatgpt' }, { kind: 'video', prompt: 'a boat', outputDir: home }), /ChatGPT 不能生成视频/);
});

test('a channel that is switched off is not used from anywhere, also when it is named', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  const refused = (request: Parameters<typeof generate>[0], kind: 'image' | 'video', reason: RegExp) =>
    assert.rejects(generate(request, { kind, prompt: 'a boat', outputDir: home }), (e) => {
      const report = describeError(e);
      assert.deepEqual([report.code, reason.test(report.reason)], ['INVALID_INPUT', true], report.reason);
      assert.match(report.recovery.join(), /设置 → /);
      return true;
    });
  process.env = { ...env, BROWSER_CDP_URL: 'http://127.0.0.1:1', DISABLED_PROVIDERS: 'gemini,muse' };
  await refused({ provider: 'gemini' }, 'image', /^Gemini 已在生图渠道里停用/);
  await refused({ provider: 'muse' }, 'image', /^Muse 已在生图渠道里停用/);
  process.env.DISABLED_PROVIDERS = 'chatgpt,gemini,muse';
  await refused({}, 'image', /^生图渠道都已停用/);
  await refused({ provider: 'chatgpt' }, 'image', /^ChatGPT 已在生图渠道里停用/);
  // These get as far as the browser: Muse makes videos when only its pictures are off, and the other way round.
  await assert.rejects(generate({}, { kind: 'video', prompt: 'a boat', outputDir: home }), (e) => describeError(e).code !== 'INVALID_INPUT');
  process.env = { ...env, BROWSER_CDP_URL: 'http://127.0.0.1:1', DISABLED_VIDEO_PROVIDERS: 'muse' };
  await refused({}, 'video', /^视频渠道都已停用/);
  await refused({ provider: 'muse' }, 'video', /^Muse 已在视频渠道里停用/);
  await assert.rejects(generate({ provider: 'muse' }, { prompt: 'a boat', outputDir: home }), (e) => describeError(e).code !== 'INVALID_INPUT');
});
