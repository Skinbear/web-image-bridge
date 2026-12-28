import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { chromium } from 'playwright-core';

// Simulated keepers and CDP connections. No installed browser, account or network required.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-logout-'));
const originalHome = os.homedir;
os.homedir = () => home;
const { Channels } = await import('../src/studio/channels.js');
const { Studio } = await import('../src/studio/studio.js');
const { READ_OPS, WRITE_OPS } = await import('../src/studio/types.js');
const { selectorsFor } = await import('../src/providers/config.js');
const { browserIdFor, neverSignedIn, profileDirFor, setConnection } = await import('../src/browser/profiles.js');
const { authReport, checkLogin, generate, listModels, routingEnv, videoLogins } = await import('../src/runner.js');
const { describeError } = await import('../src/errors.js');
const { heldLocks, runExclusive } = await import('../src/browser/queue.js');
const { writeRunInfo, RUN_DIR } = await import('../src/browser/broker.js');
const { providerOrder } = await import('../src/providers/router.js');
const { browsersUsedHere, closeSharedSessions, resolveBrowser } = await import('../src/browser/session.js');
os.homedir = originalHome;
assert.equal(RUN_DIR, path.join(home, '.web-image-bridge', 'run'));
after(() => fs.rmSync(home, { recursive: true, force: true }));

const ALL = ['chatgpt', 'gemini', 'flow', 'muse'] as const;
const site = (channel: (typeof ALL)[number]) => selectorsFor(channel).url;
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(done(), 'timed out');
}
/** The browser of each platform "runs" and has cookies of its own, also those of the account behind a login. */
function mockBrowsers(t: TestContext) {
  const program = resolveBrowser().id;
  const jars = {
    chatgpt: ['chatgpt.com', 'auth.openai.com', '.google.com'], gemini: ['gemini.google.com', '.google.com'], flow: ['flow.google.com', '.google.com'], muse: ['muse.ai', 'auth.meta.com'],
  };
  const mock = { jars, locks: [] as string[][], fail: false };
  const contexts = ALL.map((channel, i) => {
    const browserId = browserIdFor(program, channel);
    const [port, profileDir] = [2345 + i, profileDirFor(browserId)];
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/mock`, 'utf-8');
    writeRunInfo({ browserId, keeperPid: process.pid, browserPid: process.pid, port, profileDir, visibility: 'headless', startedAt: '' });
    return Object.assign(new EventEmitter(), {
      async addInitScript() {},
      async clearCookies() {
        mock.locks.push(heldLocks().map((l) => l.key).filter((k) => k.startsWith(channel) || k.startsWith('all')).sort());
        if (mock.fail) throw new Error('mock browser disconnected');
        jars[channel] = [];
      },
    });
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => Response.json({ webSocketDebuggerUrl: `ws://${new URL(url).host}/devtools/browser/mock` }));
  t.mock.method(chromium, 'connectOverCDP', async (url: string) => Object.assign(new EventEmitter(), {
    contexts: () => [contexts[Number(new URL(url).port) - 2345]], isConnected: () => true, async close() {},
  }));
  return mock;
}

test('logout is a write for one provider, and never touches a browser of the user', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid' };
  const studio = new Studio(() => '', path.join(home, 'studio'));
  assert.ok(WRITE_OPS.includes('logout'));
  assert.ok(!new Set<string>(READ_OPS).has('logout'));
  await assert.rejects(studio.call('logout', { provider: 'auto' }), /provider/);
  await assert.rejects(studio.call('logout', { provider: 'gemini' }), /外部浏览器/);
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

test('a login counts for its own channel only, and who never had one hears so without a browser', async (t) => {
  const env = process.env;
  t.after(async () => { await closeSharedSessions(); process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, WIB_SERIAL: '' };
  const connect = t.mock.method(chromium, 'connectOverCDP', () => assert.fail('no browser is needed'));
  const file = path.join(home, 'old-channels.json');
  // From a version up to 0.9: one browser for all channels, which was signed in to all of them.
  const before = { login: 'logged_in', checkedAt: 1 };
  fs.writeFileSync(file, JSON.stringify({ chatgpt: before, gemini: before, muse: before }), 'utf-8');
  const program = resolveBrowser().id;
  const channels = new Channels(file, () => {}, program);
  const states = () => channels.view().map((c) => [c.login, c.needsConnection, c.checkedAt]);
  const [out, optional] = [['logged_out', undefined, undefined], ['logged_out', true, undefined]];
  assert.deepEqual(states(), [out, out, optional, optional]);
  assert.ok(channels.view().every((c) => !c.problem), 'nothing to explain to a new user');
  const profile = profileDirFor(program);
  fs.mkdirSync(profile, { recursive: true });
  for (const c of ['gemini', 'muse']) fs.writeFileSync(path.join(profile, `wib-${c}-connected.json`), 'true', 'utf-8');
  assert.deepEqual(states(), [['logged_in', undefined, 1], out, optional, optional], 'that browser is the one of ChatGPT now');
  assert.deepEqual(channels.view().map((c) => /重新登录一次/.test(c.problem ?? '')), [false, true, false, true]);
  const three = ['gemini', 'flow', 'muse'] as const;
  assert.deepEqual(await checkLogin([...three], { shared: true }), { gemini: 'logged_out', flow: 'logged_out', muse: 'logged_out' });
  await assert.rejects(listModels('gemini'), { code: 'AUTH_REQUIRED' });
  await assert.rejects(generate({ provider: 'gemini', allowFallback: false },
    { prompt: 'must never reach Gemini', outputDir: home }, {}, { shared: true }), { code: 'AUTH_REQUIRED' });
  // The same in a client that still runs the program from before an update: another login would not help there.
  const old = { shared: true, replacedBy: () => '99.0.0' };
  await assert.rejects(generate({ provider: 'gemini', allowFallback: false }, { prompt: 'must never reach Gemini', outputDir: home }, {}, old),
    { code: 'RESTART_REQUIRED' });
  const report = await authReport([...three], old);
  assert.deepEqual([report.status, report.fix, report.videoLogin, report.allLoggedIn], [{ gemini: 'restart_required' }, {}, undefined, false]);
  assert.match(report.restart ?? '', /已更新到 99\.0\.0.*完全退出/);
  assert.ok(report.summary.startsWith(report.restart!));
  const current = await authReport([...three], { shared: true, replacedBy: () => undefined });
  assert.deepEqual([current.status, Object.keys(current.fix), current.restart, current.flow], [{ gemini: 'logged_out' }, ['gemini'], undefined, undefined], 'the additions are not a fault');
  assert.match(current.videoLogin ?? '', /login -P flow 或 .*login -P muse 或 .*login -P gemini$/, 'one of them is enough for a video');
  assert.match(current.summary, /生成视频需要登录 Flow（用积分）、Muse 或 Gemini（只在用户要视频时才需要）/);
  assert.equal((await authReport(['flow'], { shared: true })).status.flow, 'logged_out', 'who asks for it alone hears it');
  const alone = await authReport(['gemini'], { shared: true, replacedBy: () => undefined });
  assert.equal(alone.videoLogin, undefined, 'nobody has asked about the others');
  assert.deepEqual(browsersUsedHere(), []);
  connect.mock.restore();

  const stamp = channels.stamp();
  mockBrowsers(t); // Now each has a profile.
  assert.notEqual(channels.stamp(), stamp);
  assert.deepEqual(states(), [['logged_in', undefined, 1], ['unknown', undefined, undefined], optional, optional], 'what was seen in the old browser says nothing about the new one');
  assert.ok(channels.view().every((c) => !c.problem));
  await channels.seen('gemini', 'logged_in');
  assert.equal(channels.view()[1].login, 'logged_in');
  assert.equal(new Channels(file, () => {}, 'chrome').view()[1].login, 'logged_out', 'nor about one of another program');
  assert.equal(neverSignedIn('gemini', null, site('gemini')), false, 'a browser of the user');
  assert.equal(neverSignedIn('gemini', path.join(home, 'nowhere'), 'https://other.invalid/'), false, 'a website of the user');
});

test('a logout waits for the tasks of its channel only, and leaves the browsers of the others alone', async (t) => {
  const env = process.env;
  t.after(async () => { await closeSharedSessions(); process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, WIB_SERIAL: '' };
  const program = resolveBrowser().id;
  const mock = mockBrowsers(t);
  const { jars, locks } = mock;
  const kept = structuredClone(jars);
  const file = path.join(home, 'channels.json');
  const channels = new Channels(file, () => {}, program);
  const state = (channel: (typeof ALL)[number]) => channels.view()[ALL.indexOf(channel)];
  const idle = (channel: (typeof ALL)[number]) => until(() => !state(channel).busy);
  for (const channel of ['flow', 'muse'] as const) setConnection(channel, profileDirFor(browserIdFor(program, channel)), site(channel), true);
  for (const channel of ALL) await channels.seen(channel, 'logged_in');

  await runExclusive('chatgpt', async () => {
    channels.logout('chatgpt');
    assert.equal(state('chatgpt').busy, 'logout');
    assert.deepEqual(ALL.map((c) => channels.changingSession(c)), [true, false, false, false]);
    assert.throws(() => channels.logout('chatgpt'), /登录状态/);
    assert.throws(() => channels.login('chatgpt'), /退出登录/);
    // A picture is being made with ChatGPT. That is no reason to wait for Gemini.
    channels.logout('gemini');
    await idle('gemini');
    assert.equal(state('gemini').login, 'logged_out');
    assert.equal(state('chatgpt').busy, 'logout');
    assert.deepEqual(jars, { ...kept, gemini: [] }, 'the Google account behind ChatGPT stays');
  });
  await idle('chatgpt');
  assert.deepEqual(jars, { ...kept, gemini: [], chatgpt: [] });
  assert.deepEqual(locks, ['gemini', 'chatgpt'].map((c) => [c, c + '-submit', c + '-video']));
  assert.deepEqual(new Channels(file, () => {}, program).view().map((c) => c.login), ['logged_out', 'logged_out', 'logged_in', 'logged_in']);
  assert.deepEqual(browsersUsedHere().sort(), ['custom', 'custom-gemini']);

  mock.fail = true;
  channels.logout('muse');
  await idle('muse');
  assert.deepEqual([state('muse').login, state('muse').needsConnection], ['logged_in', undefined], 'only a success is remembered');
  assert.match(state('muse').problem!, /无法确认退出登录/);
  mock.fail = false;
  // A chat may be making a video with it right now.
  await runExclusive('muse-video', async () => {
    channels.logout('muse');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(locks.length, 3);
  });
  await idle('muse');
  assert.deepEqual([state('muse').login, state('muse').needsConnection, state('muse').problem], ['logged_out', true, undefined]);
  assert.deepEqual(jars.muse, []);
  // Its profile is still there, but it is as if nobody had ever signed in to it.
  channels.logout('flow');
  await idle('flow');
  assert.deepEqual([state('flow').login, state('flow').needsConnection, jars.flow], ['logged_out', true, []]);
  assert.deepEqual(providerOrder(routingEnv({})), ['chatgpt', 'gemini']);
  process.env.WIB_SERIAL = '1';
  channels.logout('chatgpt');
  await idle('chatgpt');
  assert.deepEqual(locks.at(-1), ['all-providers']);
  assert.deepEqual(heldLocks(), []);
});

test('two channels can be signed in to at the same time, each in a profile of its own', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  const own = path.join(home, 'two windows');
  const prelude = path.join(own, 'home.cjs');
  fs.mkdirSync(own);
  fs.writeFileSync(prelude, "require('node:os').homedir = () => __dirname;\n", 'utf-8');
  // In place of a browser: a program that does not know these switches and ends at once.
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, NODE_OPTIONS: '--require ' + JSON.stringify(prelude) };
  const channels = new Channels(path.join(own, 'channels.json'), () => {}, resolveBrowser().id);
  channels.login('chatgpt');
  channels.login('gemini');
  assert.deepEqual(channels.signingIn, ['chatgpt', 'gemini']);
  assert.throws(() => channels.login('gemini'), /已经打开/);
  assert.throws(() => channels.check(['gemini']), /登录窗口还开着/);
  await until(() => !channels.signingIn.length);
  assert.deepEqual(fs.readdirSync(path.join(own, '.web-image-bridge', 'profiles')).sort(), ['custom', 'custom-gemini']);
  assert.deepEqual(channels.view().map((c) => /没有正常打开/.test(c.problem ?? '')), [true, true, false, false]);
});

test('a login for videos is asked for only while no channel has one', () => {
  const out = { chatgpt: 'logged_in', gemini: 'logged_out', muse: 'logged_out', flow: 'logged_out' };
  assert.deepEqual(videoLogins(out, {}), ['flow', 'muse', 'gemini']);
  assert.deepEqual(videoLogins(out, { DISABLED_VIDEO_PROVIDERS: 'gemini,flow' }), ['muse']);
  assert.deepEqual(videoLogins(out, { DISABLED_VIDEO_PROVIDERS: 'gemini,muse,flow' }), [], 'the user wants no videos');
  assert.deepEqual(videoLogins({ ...out, gemini: 'logged_in' }, {}), []);
  assert.deepEqual(videoLogins({ ...out, gemini: 'logged_in' }, { DISABLED_VIDEO_PROVIDERS: 'gemini' }), ['flow', 'muse']);
  assert.deepEqual(videoLogins({ ...out, gemini: 'unknown' }, {}), [], 'not on a guess');
});

test('Muse joins the automatic choice once the user has signed in to it, and is asked for only then', async (t) => {
  const env = process.env;
  t.after(async () => { await closeSharedSessions(); process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, DEFAULT_PROVIDER_ORDER: '', DISABLED_PROVIDERS: '' };
  const profileDir = path.join(home, 'muse-profile');
  const profileOf = (channel: string) => path.join(home, channel + '-profile');
  const order = (saved = {}) => providerOrder(routingEnv(saved, profileOf));
  const videos = (saved = {}) => providerOrder(routingEnv(saved, profileOf), 'video');
  assert.deepEqual(videos(), ['gemini'], 'Gemini makes the videos of those who do not use Muse');
  assert.deepEqual(videos({ disabledProviders: ['gemini'] }), ['gemini'], 'pictures have switches of their own');
  assert.deepEqual(videos({ disabledVideoProviders: ['gemini'] }), ['muse'], 'the only one left says itself that it needs a login');
  assert.deepEqual(videos({ disabledVideoProviders: ['gemini', 'muse', 'flow'] }), []);
  assert.deepEqual(videos({ preferredVideoProvider: 'muse' }), ['gemini'], 'chosen, but nobody has signed in to it');
  assert.deepEqual(order(), ['chatgpt', 'gemini'], 'nothing changes for those who do not use it');
  assert.deepEqual(order({ preferredProvider: 'muse' }), ['chatgpt', 'gemini']);
  assert.deepEqual(order({ disabledProviders: ['gemini'] }), ['chatgpt']);
  assert.deepEqual(order({ disabledProviders: ['chatgpt', 'gemini'] }), ['muse'], 'the only one left is not swapped for one that is switched off');
  assert.deepEqual(order({ disabledProviders: ['chatgpt', 'gemini', 'muse', 'flow'] }), []);
  fs.mkdirSync(profileDir, { recursive: true });
  setConnection('muse', profileDir, site('muse'), true);
  assert.deepEqual(order(), ['chatgpt', 'gemini', 'muse']);
  assert.deepEqual(order({ preferredProvider: 'muse' }), ['muse', 'chatgpt', 'gemini']);
  assert.deepEqual(order({ disabledProviders: ['muse'] }), ['chatgpt', 'gemini']);
  assert.deepEqual(videos(), ['muse', 'gemini'], 'videos come from where they always did');
  assert.deepEqual(videos({ preferredProvider: 'gemini' }), ['muse', 'gemini']);
  assert.deepEqual(videos({ preferredVideoProvider: 'gemini' }), ['gemini', 'muse']);
  assert.deepEqual(order({ preferredVideoProvider: 'gemini' }), ['chatgpt', 'gemini', 'muse'], 'pictures have a choice of their own');
  assert.deepEqual(videos({ disabledVideoProviders: ['muse'] }), ['gemini']);
  setConnection('muse', profileDir, site('muse'), false);
  assert.deepEqual(order(), ['chatgpt', 'gemini']);
  // A browser of the user's own does not tell whether Muse is signed in there.
  const own = () => null;
  assert.deepEqual(providerOrder(routingEnv({}, own)), ['chatgpt', 'gemini']);
  assert.deepEqual(providerOrder(routingEnv({ preferredProvider: 'muse' }, own)), ['muse', 'chatgpt', 'gemini']);
  assert.deepEqual(providerOrder(routingEnv({}, own), 'video'), ['muse', 'gemini']);
  assert.deepEqual(providerOrder(routingEnv({ preferredVideoProvider: 'gemini' }, own), 'video'), ['gemini', 'muse']);
  assert.deepEqual(providerOrder(routingEnv({ preferredVideoProvider: 'flow' }, own), 'video'), ['flow', 'muse', 'gemini'], 'credits are only spent where the user has named it');
  process.env.DEFAULT_PROVIDER_ORDER = 'gemini, Muse';
  assert.deepEqual(providerOrder(routingEnv({}, own)), ['gemini', 'muse', 'chatgpt']);
  process.env.DEFAULT_PROVIDER_ORDER = '';
  // A selector file of the user's own, from a time before Muse: the bundled selectors serve for it.
  const file = path.join(home, 'old-selectors.json');
  fs.writeFileSync(file, JSON.stringify({ chatgpt: selectorsFor('chatgpt'), gemini: selectorsFor('gemini') }), 'utf-8');
  process.env.WIB_SELECTORS = file;
  assert.deepEqual(order(), ['chatgpt', 'gemini']);
  setConnection('muse', profileDir, site('muse'), true);
  assert.deepEqual(order(), ['chatgpt', 'gemini', 'muse']);
});

test('Flow joins with its login, too: before Muse for pictures, first for videos as long as it may spend credits', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, DEFAULT_PROVIDER_ORDER: '', DISABLED_PROVIDERS: '' };
  const profileOf = (channel: string) => path.join(home, channel + '-joins');
  const orders = (saved = {}) => (['image', 'video'] as const).map((kind) => providerOrder(routingEnv(saved, profileOf), kind));
  assert.deepEqual(orders(), [['chatgpt', 'gemini'], ['gemini']]);
  assert.deepEqual(orders({ preferredProvider: 'flow', preferredVideoProvider: 'flow' }), [['chatgpt', 'gemini'], ['gemini']], 'chosen, but nobody has signed in to it');
  assert.deepEqual(orders({ disabledVideoProviders: ['gemini', 'muse'] })[1], ['flow'], 'the only one left says itself what is missing');
  // Its profile alone is not enough: the window may have been closed without a login.
  fs.mkdirSync(profileOf('flow'), { recursive: true });
  assert.deepEqual(orders(), [['chatgpt', 'gemini'], ['gemini']]);
  setConnection('flow', profileOf('flow'), site('flow'), true);
  assert.deepEqual(orders(), [['chatgpt', 'gemini', 'flow'], ['flow', 'gemini']]);
  assert.deepEqual(orders({ preferredProvider: 'flow', preferredVideoProvider: 'gemini' }), [['flow', 'chatgpt', 'gemini'], ['gemini', 'flow']]);
  setConnection('muse', profileOf('muse') + '/', site('muse'), true);
  assert.deepEqual(orders(), [['chatgpt', 'gemini', 'flow', 'muse'], ['flow', 'muse', 'gemini']]);
  for (const limit of [{ FLOW_ALLOW_VIDEO_SPEND: 'false' }, { FLOW_MAX_CREDITS_PER_CALL: '0' }, { FLOW_MAX_CREDITS_PER_CALL: 'lots' }]) {
    process.env = { ...env, BROWSER_CDP_URL: '', BROWSER_PATH: process.execPath, ...limit };
    assert.deepEqual(orders(), [['chatgpt', 'gemini', 'flow', 'muse'], ['muse', 'gemini']], JSON.stringify(limit));
  }
});

test('a video never goes to a platform that cannot make it, and the browser stays closed', async (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, BROWSER_CDP_URL: 'http://cdp.invalid' };
  const video = (request: Parameters<typeof generate>[0], more = {}) => generate(request, { kind: 'video', prompt: 'a boat', outputDir: home, ...more });
  await assert.rejects(video({ provider: 'chatgpt' }), /ChatGPT 不能生成视频/);
  await assert.rejects(video({ provider: 'gemini' }, { aspectRatio: '1:1' }), (e) => {
    const report = describeError(e);
    assert.deepEqual([report.code, report.reason], ['INVALID_INPUT', 'Gemini 只能生成 16:9 或 9:16 的视频。']);
    assert.match(report.recovery.join(), /也可以改用 Muse 生成这个视频/);
    return true;
  });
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
  process.env.DISABLED_PROVIDERS = 'chatgpt,gemini,muse,flow';
  await refused({}, 'image', /^生图渠道都已停用/);
  await refused({ provider: 'flow' }, 'image', /^Flow 已在生图渠道里停用/);
  await refused({ provider: 'chatgpt' }, 'image', /^ChatGPT 已在生图渠道里停用/);
  // These get as far as the browser: Muse makes videos when only its pictures are off, and the other way round.
  await assert.rejects(generate({}, { kind: 'video', prompt: 'a boat', outputDir: home }), (e) => describeError(e).code !== 'INVALID_INPUT');
  process.env = { ...env, BROWSER_CDP_URL: 'http://127.0.0.1:1', DISABLED_VIDEO_PROVIDERS: 'muse' };
  await refused({ provider: 'muse' }, 'video', /^Muse 已在视频渠道里停用/);
  const used: string[] = [];
  await assert.rejects(generate({}, { kind: 'video', prompt: 'a boat', outputDir: home }, { onProvider: (p) => used.push(p) }), (e) => describeError(e).code !== 'INVALID_INPUT');
  assert.deepEqual(used, ['gemini'], 'the other one makes it');
  process.env.DISABLED_VIDEO_PROVIDERS = 'muse,gemini,flow';
  await refused({}, 'video', /^视频渠道都已停用/);
  await refused({ provider: 'flow' }, 'video', /^Flow 已在视频渠道里停用/);
  await refused({ provider: 'gemini' }, 'video', /^Gemini 已在视频渠道里停用/);
  await assert.rejects(generate({ provider: 'muse' }, { prompt: 'a boat', outputDir: home }), (e) => describeError(e).code !== 'INVALID_INPUT');
});
