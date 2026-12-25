import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { describeError, formatErrorReport } from '../src/errors.js';
import { ProviderError, type GenerateResult, type ProviderErrorCode, type ProviderName } from '../src/providers/types.js';
import { FileQuotaStore, type QuotaEntry, type QuotaStore } from '../src/providers/quota-state.js';
import { providerOrder, RouteError, routeGenerate, videoChoices, type RouteRequest } from '../src/providers/router.js';

type Outcome = 'ok' | ProviderErrorCode | { code: ProviderErrorCode; retryHint?: string } | Error;

class MemoryStore implements QuotaStore {
  constructor(readonly state: Partial<Record<ProviderName, QuotaEntry>> = {}) {}
  read() {
    return { ...this.state };
  }
  mark(p: ProviderName, e: QuotaEntry) {
    this.state[p] = e;
  }
  clear(p: ProviderName) {
    delete this.state[p];
  }
}

const NOW = Date.parse('2026-12-20T12:00:00Z');
const minutesAgo = (n: number): QuotaEntry => ({ exceededAt: new Date(NOW - n * 60_000).toISOString() });

/** What the router is given for a user who has not signed in to Muse (routingEnv). */
const NO_MUSE = { DISABLED_PROVIDERS: 'muse' };

/** Mock platforms: every call is recorded, nothing touches a browser. */
function setup(outcomes: Partial<Record<ProviderName, Outcome>>, state: Partial<Record<ProviderName, QuotaEntry>> = {}, env: Record<string, string> = {}) {
  const calls: ProviderName[] = [];
  const quota = new MemoryStore(state);
  const run = async (p: ProviderName): Promise<GenerateResult> => {
    calls.push(p);
    const o = outcomes[p] ?? new Error(p + ' must not be used');
    if (o === 'ok') {
      const file = path.join(os.tmpdir(), p + '.png');
      return { provider: p, savedFiles: [file], images: [{ path: file, width: 512, height: 512, bytes: 4096 }], durationMs: 1 };
    }
    if (o instanceof Error) throw o;
    const { code, retryHint } = typeof o === 'string' ? { code: o, retryHint: undefined } : o;
    throw new ProviderError(code, `${p}: ${code}`, undefined, retryHint);
  };
  const go = (req: RouteRequest = {}) => routeGenerate(req, { run, quota, now: () => NOW, env: { ...NO_MUSE, ...env } });
  const goFail = async (req: RouteRequest = {}): Promise<unknown> => {
    try {
      await go(req);
    } catch (e) {
      return e;
    }
    throw new assert.AssertionError({ message: 'expected the route to fail' });
  };
  return { calls, quota, go, goFail };
}

describe('core scenarios', () => {
  it('1. both signed in: auto uses ChatGPT only', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'ok' });
    const r = await t.go();
    assert.deepEqual(t.calls, ['chatgpt']);
    assert.equal(r.actualProvider, 'chatgpt');
    assert.deepEqual(r.attemptedProviders, ['chatgpt']);
    assert.equal(r.fallbackReason, undefined);
    assert.equal(r.notes, undefined);
  });

  it('2. only Gemini signed in: auto ends up on Gemini', async () => {
    const t = setup({ chatgpt: 'AUTH_REQUIRED', gemini: 'ok' });
    const r = await t.go();
    assert.deepEqual(t.calls, ['chatgpt', 'gemini']);
    assert.equal(r.actualProvider, 'gemini');
    assert.deepEqual(r.attemptedProviders, ['chatgpt', 'gemini']);
    assert.match(r.fallbackReason ?? '', /ChatGPT 未登录/);
    assert.deepEqual(t.quota.state, {}, 'being signed out is not a quota problem');
  });

  it('3. ChatGPT out of quota: switches to Gemini, says so, remembers it', async () => {
    const t = setup({ chatgpt: { code: 'QUOTA_EXCEEDED', retryHint: '约 2 小时后' }, gemini: 'ok' });
    const r = await t.go();
    assert.deepEqual(t.calls, ['chatgpt', 'gemini']);
    assert.equal(r.actualProvider, 'gemini');
    assert.match(r.fallbackReason ?? '', /ChatGPT 当前额度已耗尽.*约 2 小时后/);
    assert.match(r.notes ?? '', /ChatGPT 当前额度已耗尽.*已自动切换为 Gemini 完成生图/);
    assert.deepEqual(t.quota.state.chatgpt, { exceededAt: new Date(NOW).toISOString(), retryHint: '约 2 小时后' });
  });

  it('4. both out of quota: ALL_QUOTAS_EXCEEDED with each recovery time', async () => {
    const t = setup({ chatgpt: { code: 'QUOTA_EXCEEDED', retryHint: '约 2 小时后' }, gemini: 'QUOTA_EXCEEDED' });
    const e = await t.goFail();
    assert.ok(e instanceof RouteError);
    assert.equal(e.code, 'ALL_QUOTAS_EXCEEDED');
    const report = describeError(e);
    assert.equal(report.code, 'ALL_QUOTAS_EXCEEDED');
    assert.match(report.reason, /ChatGPT 与 Gemini 当前均已达到生图额度上限，请稍后再试/);
    assert.match(report.reason, /ChatGPT：约 2 小时后恢复/);
    assert.match(report.reason, /Gemini：页面未给出恢复时间/);
    assert.deepEqual(Object.keys(t.quota.state).sort(), ['chatgpt', 'gemini']);
  });

  it('5. ChatGPT out of quota, Gemini signed out: mixed report with a login command', async () => {
    const t = setup({ chatgpt: 'QUOTA_EXCEEDED', gemini: 'AUTH_REQUIRED' });
    const e = await t.goFail();
    assert.ok(e instanceof RouteError);
    assert.equal(e.code, 'ALL_PROVIDERS_UNAVAILABLE');
    const text = formatErrorReport(describeError(e));
    assert.match(text, /ChatGPT：额度已耗尽/);
    assert.match(text, /Gemini：未登录/);
    assert.match(text, /cli\.js"? login -P gemini/);
    assert.doesNotMatch(text, /login -P chatgpt/, 'ChatGPT is signed in');
  });
});

describe('routing rules', () => {
  it('both signed out: ALL_AUTH_REQUIRED', async () => {
    const e = await setup({ chatgpt: 'AUTH_REQUIRED', gemini: 'AUTH_REQUIRED' }).goFail();
    const report = describeError(e);
    assert.equal(report.code, 'ALL_AUTH_REQUIRED');
    assert.match(report.recovery.join('\n'), /cli\.js"? login /);
  });

  it('a client that was not restarted after an update hears that, not that it is signed out', async () => {
    const r = await setup({ chatgpt: 'RESTART_REQUIRED', gemini: 'ok' }).go();
    assert.equal(r.actualProvider, 'gemini');
    assert.match(r.fallbackReason ?? '', /还没有重启，读不到 ChatGPT 的登录/);
    const text = formatErrorReport(describeError(await setup({ chatgpt: 'RESTART_REQUIRED', gemini: 'RESTART_REQUIRED' }).goFail()));
    assert.equal(text.match(/托盘图标退出/g)?.length, 1, 'one restart is enough for both');
    assert.doesNotMatch(text, /未登录|login -P/);
    const mixed = formatErrorReport(describeError(await setup({ chatgpt: 'RESTART_REQUIRED', gemini: 'UPLOAD_FAILED' }).goFail()));
    assert.match(mixed, /^\[UPLOAD_FAILED\][\s\S]*再试一次[\s\S]*托盘图标退出/);
    const alone = describeError(await setup({ chatgpt: 'RESTART_REQUIRED' }).goFail({ provider: 'chatgpt', allowFallback: false }));
    assert.equal(alone.code, 'RESTART_REQUIRED');
    assert.match(alone.recovery[0], /完全退出/);
  });

  it('human verification switches platform too', async () => {
    const r = await setup({ chatgpt: 'CAPTCHA_REQUIRED', gemini: 'ok' }).go();
    assert.equal(r.actualProvider, 'gemini');
    assert.match(r.fallbackReason ?? '', /人机验证/);
  });

  it('explicit gemini goes first and falls back to ChatGPT', async () => {
    const ok = setup({ chatgpt: 'ok', gemini: 'ok' });
    await ok.go({ provider: 'gemini' });
    assert.deepEqual(ok.calls, ['gemini']);
    const out = setup({ chatgpt: 'ok', gemini: 'QUOTA_EXCEEDED' });
    const r = await out.go({ provider: 'gemini' });
    assert.deepEqual(out.calls, ['gemini', 'chatgpt']);
    assert.match(r.notes ?? '', /已自动切换为 ChatGPT 完成生图/);
  });

  it('allowFallback=false tries one platform and keeps its own error', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'QUOTA_EXCEEDED' });
    const e = await t.goFail({ provider: 'gemini', allowFallback: false });
    assert.ok(e instanceof ProviderError);
    assert.equal(e.code, 'QUOTA_EXCEEDED');
    assert.deepEqual(t.calls, ['gemini']);
  });

  it('other failures never switch platform', async () => {
    for (const code of ['TIMEOUT', 'REFUSED', 'NO_IMAGES', 'DOWNLOAD_FAILED'] as const) {
      const t = setup({ chatgpt: code, gemini: 'ok' });
      const e = await t.goFail();
      assert.ok(e instanceof ProviderError && e.code === code);
      assert.deepEqual(t.calls, ['chatgpt']);
    }
  });

  it('a different failure after a switch reports both platforms', async () => {
    const e = await setup({ chatgpt: 'AUTH_REQUIRED', gemini: 'TIMEOUT' }).goFail();
    const report = describeError(e);
    assert.equal(report.code, 'TIMEOUT');
    assert.equal(report.platforms?.length, 2);
    assert.match(formatErrorReport(report), /ChatGPT：未登录/);
    const crash = describeError(await setup({ chatgpt: 'AUTH_REQUIRED', gemini: new Error('Target closed') }).goFail());
    assert.equal(crash.code, 'INTERNAL_ERROR');
  });

  it('DEFAULT_PROVIDER_ORDER overrides the auto order', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'ok' }, {}, { DEFAULT_PROVIDER_ORDER: 'gemini, chatgpt' });
    await t.go();
    assert.deepEqual(t.calls, ['gemini']);
    assert.deepEqual(providerOrder(NO_MUSE), ['chatgpt', 'gemini']);
    assert.deepEqual(providerOrder({ ...NO_MUSE, DEFAULT_PROVIDER_ORDER: 'gemini' }), ['gemini', 'chatgpt']);
    assert.deepEqual(providerOrder({ ...NO_MUSE, DEFAULT_PROVIDER_ORDER: 'nope' }), ['chatgpt', 'gemini']);
  });
});

describe('Muse', () => {
  const SIGNED_IN = { DISABLED_PROVIDERS: '' };

  it('comes last for pictures, after ChatGPT and Gemini', async () => {
    assert.deepEqual(providerOrder({}), ['chatgpt', 'gemini', 'muse']);
    const first = setup({ chatgpt: 'ok' }, {}, SIGNED_IN);
    await first.go();
    assert.deepEqual(first.calls, ['chatgpt']);
    const last = setup({ chatgpt: 'QUOTA_EXCEEDED', gemini: 'AUTH_REQUIRED', muse: 'ok' }, {}, SIGNED_IN);
    const r = await last.go();
    assert.deepEqual(last.calls, ['chatgpt', 'gemini', 'muse']);
    assert.match(r.notes ?? '', /已自动切换为 Muse 完成生图/);
  });

  it('can be chosen, and the others then stand in for it', async () => {
    const t = setup({ chatgpt: 'ok', muse: 'QUOTA_EXCEEDED' }, {}, SIGNED_IN);
    const r = await t.go({ provider: 'muse' });
    assert.deepEqual(t.calls, ['muse', 'chatgpt']);
    assert.match(r.fallbackReason ?? '', /Muse 当前额度已耗尽/);
  });

  it('three platforms without quota are named together', async () => {
    const e = await setup({ chatgpt: 'QUOTA_EXCEEDED', gemini: 'QUOTA_EXCEEDED', muse: 'QUOTA_EXCEEDED' }, {}, SIGNED_IN).goFail();
    assert.match(describeError(e).reason, /^ChatGPT、Gemini 与 Muse 当前均已达到生图额度上限/);
  });

  it('is switched on or off for each kind', () => {
    assert.deepEqual(providerOrder({}, 'video'), ['muse', 'gemini'], 'only who can make videos');
    assert.deepEqual(providerOrder({ DEFAULT_PROVIDER_ORDER: 'gemini', DISABLED_PROVIDERS: 'muse' }, 'video'), ['muse', 'gemini'], 'what is chosen for pictures does not count');
    assert.deepEqual(providerOrder({ DISABLED_VIDEO_PROVIDERS: 'muse' }, 'video'), ['gemini']);
    assert.deepEqual(providerOrder({ DISABLED_VIDEO_PROVIDERS: 'gemini, muse' }, 'video'), [], 'not swapped for one that is switched off');
    assert.deepEqual(providerOrder({ DISABLED_VIDEO_PROVIDERS: 'gemini,muse' }), ['chatgpt', 'gemini', 'muse']);
    assert.deepEqual(providerOrder({ DISABLED_PROVIDERS: 'chatgpt,gemini,muse' }), []);
  });

  it('makes the videos that name no channel, whatever is chosen or switched off for pictures', async () => {
    for (const [req, env] of [[{}, NO_MUSE], [{ provider: 'auto' }, SIGNED_IN], [{ provider: 'muse', allowFallback: true }, { DEFAULT_PROVIDER_ORDER: 'gemini' }]] as const) {
      const t = setup({ muse: 'ok' }, { muse: minutesAgo(5) }, env);
      const r = await t.go({ kind: 'video', ...req });
      assert.deepEqual(t.calls, ['muse']);
      assert.deepEqual([r.fallbackReason, r.notes], [undefined, undefined]);
      assert.ok(t.quota.state.muse, 'a video says nothing about the quota for pictures');
    }
  });

  it('leaves them to Gemini when it is off for videos, or when the user names Gemini', async () => {
    for (const [req, env] of [[{}, { DISABLED_VIDEO_PROVIDERS: 'muse' }], [{ provider: 'gemini' }, SIGNED_IN]] as const) {
      const t = setup({ gemini: 'ok' }, { gemini: minutesAgo(5) }, env);
      const r = await t.go({ kind: 'video', ...req });
      assert.deepEqual([t.calls, r.actualProvider, r.fallbackReason, r.notes], [['gemini'], 'gemini', undefined, undefined]);
      assert.ok(t.quota.state.gemini, 'a video says nothing about the quota for pictures');
    }
  });

  it('one of them can be chosen for videos, apart from the choice for pictures', async () => {
    const GEMINI = { DEFAULT_VIDEO_PROVIDER_ORDER: 'gemini' };
    assert.deepEqual(providerOrder(GEMINI, 'video'), ['gemini', 'muse']);
    assert.deepEqual(providerOrder(GEMINI), ['chatgpt', 'gemini', 'muse'], 'pictures stay as they are');
    assert.deepEqual(providerOrder({ ...GEMINI, DEFAULT_PROVIDER_ORDER: 'muse' }, 'video'), ['gemini', 'muse']);
    assert.deepEqual(providerOrder({ ...GEMINI, DISABLED_VIDEO_PROVIDERS: 'gemini' }, 'video'), ['muse'], 'switched off counts more');
    assert.deepEqual(providerOrder({ DEFAULT_VIDEO_PROVIDER_ORDER: 'chatgpt, nope' }, 'video'), ['muse', 'gemini'], 'only who can make videos');
    assert.deepEqual(videoChoices(), ['auto', 'muse', 'gemini']);
    for (const [req, made] of [[{}, 'gemini'], [{ provider: 'auto' }, 'gemini'], [{ provider: 'muse' }, 'muse']] as const) {
      const t = setup({ gemini: 'ok', muse: 'ok' }, {}, { ...SIGNED_IN, ...GEMINI });
      assert.equal((await t.go({ kind: 'video', ...req })).actualProvider, made);
      assert.deepEqual(t.calls, [made]);
    }
    const t = setup({ gemini: 'AUTH_REQUIRED', muse: 'ok' }, {}, { ...SIGNED_IN, ...GEMINI });
    await t.goFail({ kind: 'video', allowFallback: true });
    assert.deepEqual(t.calls, ['gemini'], 'the other one is not asked in its place');
  });

  it('a video that cannot be made is never tried elsewhere, and its limit is not held against pictures', async () => {
    for (const code of ['QUOTA_EXCEEDED', 'AUTH_REQUIRED', 'RESTART_REQUIRED', 'CAPTCHA_REQUIRED'] as const) {
      for (const [provider, other] of [['muse', 'gemini'], ['gemini', 'muse']] as const) {
        const t = setup({ chatgpt: 'ok', [other]: 'ok', [provider]: code }, {}, SIGNED_IN);
        const e = await t.goFail({ kind: 'video', provider: provider === 'muse' ? 'auto' : provider, allowFallback: true });
        assert.ok(e instanceof ProviderError && e.code === code);
        assert.deepEqual(t.calls, [provider]);
        assert.deepEqual(t.quota.state, {});
      }
    }
  });
});

describe('quota cooldown', () => {
  it('auto skips a platform in cooldown', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'ok' }, { chatgpt: minutesAgo(5) });
    const r = await t.go();
    assert.deepEqual(t.calls, ['gemini']);
    assert.deepEqual(r.attemptedProviders, ['gemini']);
    assert.match(r.fallbackReason ?? '', /冷却期（剩余约 15 分钟）/);
    assert.ok(t.quota.state.chatgpt, 'still remembered');
  });

  it('expires after 20 minutes, or QUOTA_COOLDOWN_MINUTES', async () => {
    const expired = setup({ chatgpt: 'ok', gemini: 'ok' }, { chatgpt: minutesAgo(21) });
    await expired.go();
    assert.deepEqual(expired.calls, ['chatgpt']);
    assert.equal(expired.quota.state.chatgpt, undefined, 'success clears the entry');
    const longer = setup({ chatgpt: 'ok', gemini: 'ok' }, { chatgpt: minutesAgo(21) }, { QUOTA_COOLDOWN_MINUTES: '60' });
    await longer.go();
    assert.deepEqual(longer.calls, ['gemini']);
    const off = setup({ chatgpt: 'ok', gemini: 'ok' }, { chatgpt: minutesAgo(1) }, { QUOTA_COOLDOWN_MINUTES: '0' });
    await off.go();
    assert.deepEqual(off.calls, ['chatgpt']);
  });

  it('an explicitly chosen platform is tried in spite of its cooldown', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'ok' }, { chatgpt: minutesAgo(5) });
    await t.go({ provider: 'chatgpt' });
    assert.deepEqual(t.calls, ['chatgpt']);
  });

  it('both in cooldown: both are tried for real, in the normal order', async () => {
    const state = { chatgpt: minutesAgo(5), gemini: minutesAgo(3) };
    const recovered = setup({ chatgpt: 'ok', gemini: 'ok' }, { ...state });
    assert.equal((await recovered.go()).fallbackReason, undefined);
    assert.deepEqual(recovered.calls, ['chatgpt']);
    const still = setup({ chatgpt: 'QUOTA_EXCEEDED', gemini: 'QUOTA_EXCEEDED' }, { ...state });
    const text = formatErrorReport(describeError(await still.goFail()));
    assert.deepEqual(still.calls, ['chatgpt', 'gemini']);
    assert.match(text, /\[ALL_QUOTAS_EXCEEDED\]/);
    assert.match(text, /上次耗尽/);
  });

  it('backup signed out while the first choice cools down: the first choice still gets a real try', async () => {
    const t = setup({ chatgpt: 'ok', gemini: 'AUTH_REQUIRED' }, { chatgpt: minutesAgo(5) });
    const r = await t.go();
    assert.deepEqual(t.calls, ['gemini', 'chatgpt']);
    assert.equal(r.actualProvider, 'chatgpt');
  });

  it('uses one snapshot even if another process clears a cooldown while routing', async () => {
    const store = new MemoryStore({ chatgpt: minutesAgo(1) });
    let reads = 0;
    store.read = () => (++reads === 1 ? { ...store.state } : {});
    const result = await routeGenerate({}, {
      quota: store, now: () => NOW,
      run: async (provider) => ({ provider, savedFiles: [], images: [], durationMs: 0 }),
    });
    assert.equal(result.actualProvider, 'gemini');
    assert.match(result.fallbackReason ?? '', /冷却期/);
    assert.equal(reads, 1);
  });

  it('the state file survives concurrent updates, a BOM and garbage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-quota-'));
    try {
      const file = path.join(dir, 'quota-state.json');
      const store = new FileQuotaStore(file);
      assert.deepEqual(store.read(), {});
      await Promise.all([store.mark('chatgpt', minutesAgo(1)), new FileQuotaStore(file).mark('gemini', minutesAgo(2))]);
      assert.deepEqual(store.read(), { chatgpt: minutesAgo(1), gemini: minutesAgo(2) });
      await store.clear('chatgpt');
      assert.deepEqual(new FileQuotaStore(file).read(), { gemini: minutesAgo(2) });
      fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ chatgpt: { exceededAt: 1 }, gemini: { ...minutesAgo(2), retryHint: {} } }), 'utf-8');
      assert.deepEqual(store.read(), { gemini: minutesAgo(2) });
      fs.writeFileSync(file, '{broken', 'utf-8');
      assert.deepEqual(store.read(), {});
      await store.mark('gemini', minutesAgo(0));
      assert.ok(store.read().gemini);
      assert.deepEqual(fs.readdirSync(dir), ['quota-state.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
