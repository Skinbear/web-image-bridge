/**
 * How the shared browser is shown, and how its background modes look to a page.
 *
 *   headless   (default) new headless mode: no window, no taskbar button, never takes focus
 *   offscreen  a real window parked at -32000,-32000 — per-platform fallback when a site objects to headless
 *   minimized  a minimized window (taskbar button visible)
 *   visible    a normal window (login, inspect, SHOW_BROWSER=1)
 *
 * One profile can only be open in ONE browser process, so a task that may touch two platforms
 * runs in the most "windowed" mode any of them asks for. This module has no side effects.
 */
export type Visibility = 'headless' | 'offscreen' | 'minimized' | 'visible';

const RANK: Record<Visibility, number> = { headless: 0, offscreen: 1, minimized: 2, visible: 3 };

/** Fixed desktop viewport of the background modes. */
export const VIEWPORT = { width: 1440, height: 900 } as const;

type Env = Record<string, string | undefined>;

export function parseVisibility(v: string | undefined): Visibility | undefined {
  const s = (v ?? '').trim().toLowerCase();
  if (Object.hasOwn(RANK, s)) return s as Visibility;
  if (['1', 'true', 'yes', 'on', 'show'].includes(s)) return 'visible';
  return undefined;
}

/** SHOW_BROWSER=1 (debugging) > <PROVIDER>_VISIBILITY > BROWSER_VISIBILITY > SHOW_BROWSER=<mode> > headless. */
export function visibilityForProvider(provider: string | undefined, env: Env = process.env): Visibility {
  const show = parseVisibility(env.SHOW_BROWSER);
  if (show === 'visible') return 'visible';
  return (
    (provider ? parseVisibility(env[`${provider.toUpperCase()}_VISIBILITY`]) : undefined) ??
    parseVisibility(env.BROWSER_VISIBILITY) ??
    show ??
    'headless'
  );
}

/** Mode for a task that may use any of these platforms: the most windowed one wins. */
export function visibilityForTask(providers: readonly string[], env: Env = process.env): Visibility {
  if (!providers.length) return visibilityForProvider(undefined, env);
  return providers.map((p) => visibilityForProvider(p, env)).reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

/** Can a task that wants `wanted` run in a browser already running as `running`? undefined = any mode is fine. */
export function satisfies(running: string, wanted: Visibility | undefined): boolean {
  return wanted === undefined || running === wanted || (wanted === 'headless' && running === 'offscreen');
}

/** Browser switches for a mode. `userAgent` is only used by headless (its default UA says "HeadlessChrome"). */
export function visibilityArgs(visibility: Visibility, userAgent?: string): string[] {
  const size = `--window-size=${VIEWPORT.width},${VIEWPORT.height}`;
  // Without a startup window the keeper can create the first one without activating it.
  const offscreen = ['--window-position=-32000,-32000', '--no-startup-window'];
  const background = [size, '--lang=zh-CN', '--accept-lang=zh-CN,zh,en-US,en', '--mute-audio'];
  switch (visibility) {
    case 'headless':
      return ['--headless=new', ...background, ...(userAgent ? [`--user-agent=${userAgent}`] : [])];
    case 'offscreen':
      return [...offscreen, ...background];
    case 'minimized':
      return ['--start-minimized'];
    case 'visible':
      return [];
  }
}

/**
 * The UA the same browser sends when it is not headless: no "Headless", major version of the
 * running binary (`product` is the "Browser" field of /json/version, e.g. "Edg/159.0.4402.72").
 */
export function normalUserAgent(userAgent: string, product: string): string {
  const major = /\/(\d+)\./.exec(product)?.[1];
  const ua = userAgent.replace(/Headless/gi, '');
  return major ? ua.replace(/\b(Chrome|Edg)\/\d+\.0\.0\.0/g, `$1/${major}.0.0.0`) : ua;
}
