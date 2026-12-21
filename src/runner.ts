/** Glue shared by CLI and MCP server: queue + session + router + provider. */
import path from 'node:path';
import type { GenerateOptions, ProviderName, RunHooks } from './providers/base.js';
import { createProvider } from './providers/index.js';
import { cooldownLeft, cooldownMs, FileQuotaStore } from './providers/quota-state.js';
import { candidatesFor, PROVIDER_LABEL, routeGenerate, clockZh, type RoutedResult, type RouteRequest } from './providers/router.js';
import fs from 'node:fs';
import { lockKeyFor, runExclusive } from './browser/queue.js';
import { acquireSharedSession, openSession, profileDirFor, releaseSharedSession, resolveBrowser, type OpenSessionOptions, type Session } from './browser/session.js';
import { liveRunInfo } from './browser/broker.js';
import { visibilityForTask } from './browser/visibility.js';
import { cliCommand } from './errors.js';
import { assertReadableFiles, defaultOutputDir } from './utils/image.js';
import { polishSetting, routeEnv } from './utils/settings.js';

export interface RunOptions {
  /** Keep one browser warm across calls (MCP server). CLI uses a one-shot browser. */
  shared?: boolean;
}

export function normalizeOptions(o: Partial<GenerateOptions> & { prompt: string }): GenerateOptions {
  return {
    prompt: o.prompt,
    outputDir: path.resolve(o.outputDir || defaultOutputDir()),
    filename: o.filename || undefined,
    referenceImages: (o.referenceImages ?? []).map((p) => path.resolve(p)),
    aspectRatio: o.aspectRatio || undefined,
    mode: o.mode || undefined,
    timeoutMs: o.timeoutMs && o.timeoutMs > 0 ? o.timeoutMs : 240_000,
    polish: o.polish ?? polishSetting() ?? false,
  };
}

// All processes share one browser per profile (broker/keeper); each task works in its own
// tab. Generation is serialized per provider (in-process + cross-process lock).
async function withSession<T>(shared: boolean, opts: OpenSessionOptions, fn: (s: Session) => Promise<T>): Promise<T> {
  if (shared) {
    const s = await acquireSharedSession(opts);
    try {
      return await fn(s);
    } finally {
      releaseSharedSession();
    }
  }
  const s = await openSession(opts);
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}

let taskSeq = 0;
/**
 * Hold a lock of our own (unique key, never waits) for a whole task, on top of the per-provider
 * locks taken inside it: the browser must not count as idle between two platforms, nor be
 * restarted or closed by another process while this task is still connected.
 */
function withTaskLock<T>(fn: (key: string) => Promise<T>): Promise<T> {
  const key = `task-${process.pid}-${++taskSeq}`;
  return runExclusive(key, () => fn(key));
}

/** Route the request over the platforms (router.ts) inside ONE browser session. */
export async function generate(
  route: RouteRequest,
  opts: GenerateOptions,
  hooks: RunHooks = {},
  run: RunOptions = {},
): Promise<RoutedResult> {
  assertReadableFiles(opts.referenceImages ?? []); // before any browser work
  const env = routeEnv();
  const visibility = visibilityForTask(candidatesFor(route, env));
  return withTaskLock((key) =>
    withSession(!!run.shared, { visibility, heldKeys: [key] }, (session) =>
      routeGenerate(route, {
        quota: new FileQuotaStore(),
        env,
        onProgress: hooks.onProgress,
        run: (provider) =>
          runExclusive(
            lockKeyFor(provider),
            async () => {
              const page = await session.newPage();
              try {
                return await createProvider(provider).generate(session.context, page, opts, hooks);
              } finally {
                await page.close().catch(() => undefined);
              }
            },
            hooks.onProgress,
          ),
      }),
    ),
  );
}

export async function checkLogin(providers: ProviderName[], run: RunOptions = {}): Promise<Record<string, string>> {
  return withTaskLock((key) =>
    withSession(!!run.shared, { visibility: visibilityForTask(providers), heldKeys: [key] }, async (session) => {
      const out: Record<string, string> = {};
      for (const name of providers) {
        const result = await runExclusive(lockKeyFor(name), async () => {
          const page = await session.newPage();
          try {
            return await createProvider(name).checkLogin(page);
          } catch (e) {
            return `error: ${e instanceof Error ? e.message : String(e)}`;
          } finally {
            await page.close().catch(() => undefined);
          }
        });
        out[name] = result;
      }
      return out;
    }),
  );
}

/** Platforms still in quota cooldown, as readable text (empty when none). */
export function quotaCooldowns(providers: readonly ProviderName[]): Partial<Record<ProviderName, string>> {
  const store = new FileQuotaStore();
  const now = Date.now();
  const out: Partial<Record<ProviderName, string>> = {};
  for (const p of providers) {
    const entry = store.get(p);
    const left = cooldownLeft(entry, now, cooldownMs());
    if (!entry || !left) continue;
    out[p] =
      `${PROVIDER_LABEL[p]} 在 ${clockZh(Date.parse(entry.exceededAt), now)} 达到额度上限` +
      `${entry.retryHint ? `（页面提示${entry.retryHint}恢复）` : ''}，冷却剩余约 ${Math.ceil(left / 60_000)} 分钟`;
  }
  return out;
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

/**
 * Small JPEG preview (longest side <= maxSide) of a saved image. Scaled on a canvas inside a
 * page of the shared browser (no image library, and no screenshot: background tabs may not
 * paint). Returns null when it cannot be made.
 */
export async function makePreview(file: string, maxSide = 512, run: RunOptions = {}): Promise<{ data: string; mimeType: string } | null> {
  const ext = path.extname(file).slice(1).toLowerCase().replace('jpeg', 'jpg');
  const mime = MIME[ext];
  if (!mime) return null;
  const dataUrl = `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
  // Every use of the shared browser runs under a lock: the keeper treats "no lock held" as idle.
  return runExclusive('preview', () =>
    // Any mode the browser happens to run in will do.
    withSession(!!run.shared, { heldKeys: ['preview'] }, async (session) => {
      const page = await session.newPage();
      try {
        const jpeg = await page.evaluate(
          async ({ src, max }: { src: string; max: number }) => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const g = canvas.getContext('2d')!;
            g.fillStyle = '#fff';
            g.fillRect(0, 0, canvas.width, canvas.height);
            g.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.72);
          },
          { src: dataUrl, max: maxSide },
        );
        const data = jpeg.replace(/^data:image\/jpeg;base64,/, '');
        return data ? { data, mimeType: 'image/jpeg' } : null;
      } finally {
        await page.close().catch(() => undefined);
      }
    }),
  );
}

export interface AuthReport {
  browser: { name: string; id: string; executablePath: string | null; detectedBy: string; cdpUrl?: string };
  profileDir: string | null;
  sharedBrowserRunning: boolean;
  status: Record<string, string>;
  allLoggedIn: boolean;
  /** Platforms that ran out of quota recently (generation skips them for a while). */
  quotaCooldown?: Partial<Record<ProviderName, string>>;
  /** provider -> command to run in a terminal (only for providers that need it). */
  fix: Record<string, string>;
  summary: string;
}

const STATUS_ZH: Record<string, string> = {
  logged_in: '已登录',
  logged_out: '未登录',
  captcha_required: '需要人机验证',
  unknown: '状态未知（页面未正常加载）',
};

/** Browser detection + profile + per-provider login state + repair commands. */
export async function authReport(providers: ProviderName[], run: RunOptions = {}): Promise<AuthReport> {
  const target = resolveBrowser();
  const status = await checkLogin(providers, run);
  const quotaCooldown = quotaCooldowns(providers);
  const fix: Record<string, string> = {};
  for (const [p, st] of Object.entries(status)) {
    if (st === 'logged_out' || st === 'captcha_required') fix[p] = cliCommand(`login -P ${p}`);
    else if (st !== 'logged_in') fix[p] = cliCommand('status --check');
  }
  const parts = Object.entries(status).map(([p, st]) => `${p} ${STATUS_ZH[st] ?? st}`);
  const summary =
    Object.keys(fix).length === 0
      ? `${parts.join('；')}。可以直接生图。`
      : Object.values(status).includes('logged_in')
        ? `${parts.join('；')}。可以直接生图（自动路由会使用已登录的平台）；修复另一个平台后，额度用完时才能自动切换。`
      : `${parts.join('；')}。请在终端运行对应的修复命令${Object.values(fix).some((c) => c.includes(' login ')) ? '，在弹出的窗口中手动登录 / 完成验证后关闭窗口' : ''}，然后再生图。`;
  return {
    browser: {
      name: target.label,
      id: target.id,
      executablePath: target.executablePath ?? null,
      detectedBy: target.source,
      ...(target.cdpUrl ? { cdpUrl: target.cdpUrl } : {}),
    },
    profileDir: target.cdpUrl ? null : profileDirFor(target),
    sharedBrowserRunning: target.cdpUrl ? true : !!(await liveRunInfo(target.id)),
    status,
    allLoggedIn: Object.keys(fix).length === 0,
    ...(Object.keys(quotaCooldown).length ? { quotaCooldown } : {}),
    fix,
    summary,
  };
}
