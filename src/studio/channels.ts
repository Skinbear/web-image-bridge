/** Channels in the studio: last known login state, quota cooldown and local sign-in/out. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserIdFor, isConnected, neverSignedIn, OPTIONAL, profileDirFor, setConnection, signedInBefore } from '../browser/profiles.js';
import { loginLocks, runExclusiveAll } from '../browser/queue.js';
import { acquireSharedSession, releaseSharedSession } from '../browser/session.js';
import { describeError } from '../errors.js';
import { selectorsFor } from '../providers/config.js';
import { flowPause } from '../providers/flow-pause.js';
import { FlowMemory } from '../providers/flow-state.js';
import { DEFAULT_ORDER as ALL, MAKES, providerOrder } from '../providers/router.js';
import { PROVIDER_LABEL } from '../providers/types.js';
import { checkLogin, quotaCooldowns } from '../runner.js';
import { InvalidInputError } from '../utils/input.js';
import { createLogger } from '../utils/logger.js';
import { routeEnv } from '../utils/settings.js';
import { JsonStore } from './store.js';
import type { Channel, ChannelView, LoginStatus } from './types.js';

const log = createLogger('channels');
const KNOWN: readonly string[] = ['logged_in', 'logged_out', 'captcha_required', 'unknown'] satisfies LoginStatus[];

const EXTERNAL_BROWSER = '使用外部浏览器时，请在该浏览器中手动退出登录。';

/**
 * Signs out on this computer only. The profile is the channel's own: all its cookies go, also those of the Google
 * or Meta account behind the login, which would bring it back. Waits for the pictures and videos that are being made.
 */
async function clearLogin(channel: Channel): Promise<void> {
  const heldKeys = loginLocks(channel);
  await runExclusiveAll(heldKeys, async () => {
    const session = await acquireSharedSession({ provider: channel, heldKeys });
    try {
      // Never in a browser of the user's own.
      if (!session.profileDir || !session.keeperPid) throw new InvalidInputError(EXTERNAL_BROWSER);
      await session.context.clearCookies();
      setConnection(channel, session.profileDir, siteOf(channel), false);
      if (channel === 'flow') await new FlowMemory().save({ projectUrl: undefined, credits: undefined }); // of that account
    } finally {
      releaseSharedSession(session);
    }
  });
}

/** Custom selector files need not describe all platforms. */
function siteOf(id: Channel): string {
  try {
    return selectorsFor(id).url;
  } catch {
    return '';
  }
}

/** `browser`: the id of the one that was looked at. Up to 0.9 it was the same for all channels, and not noted down. */
type Seen = Partial<Record<Channel, { login: LoginStatus; checkedAt: number; browser?: string }>>;

export class Channels {
  private readonly store: JsonStore<Seen>;
  private readonly busy = new Map<Channel, NonNullable<ChannelView['busy']>>();
  private readonly problems = new Map<Channel, string>();

  /** `program`: the id of the browser program (resolveBrowser), null when there is none. */
  constructor(file: string, private readonly onChange: () => void, private readonly program: string | null) {
    this.store = new JsonStore<Seen>(file, {});
  }

  private browserOf = (id: Channel): string | null => this.program && browserIdFor(this.program, id);

  private profileOf(id: Channel): string | null {
    const browser = this.browserOf(id);
    return browser && browser !== 'cdp' ? profileDirFor(browser) : null;
  }

  /** Nobody is signed in: its window has never been open, or (Flow and Muse) the site has signed the user out. */
  private unused = (id: Channel): boolean => {
    const profile = this.profileOf(id);
    return !!profile && (neverSignedIn(id, profile, siteOf(id)) || !isConnected(id, profile, siteOf(id)));
  };

  private loginOf(id: Channel, last: Seen[Channel]): Pick<ChannelView, 'login' | 'checkedAt' | 'needsConnection'> {
    if (this.unused(id)) return { login: 'logged_out', ...(OPTIONAL.includes(id) ? { needsConnection: true } : {}) };
    // What was seen in another browser says nothing about this one.
    if (!last || (last.browser ?? this.program) !== this.browserOf(id)) return { login: 'unknown' };
    return { login: last.login, checkedAt: last.checkedAt };
  }

  private problemOf(id: Channel): string | undefined {
    if (this.busy.has(id)) return undefined;
    return this.problems.get(id) ?? (this.program && signedInBefore(this.program, id) ? '现在每个渠道使用自己的浏览器，请重新登录一次。' : undefined);
  }

  view(): ChannelView[] {
    const seen = this.store.read();
    const env = routeEnv();
    const enabled = { image: providerOrder(env), video: providerOrder(env, 'video') };
    const cooldown = { image: quotaCooldowns(ALL), video: quotaCooldowns(ALL, 'video') };
    return ALL.map((id) => ({
      id,
      label: PROVIDER_LABEL[id],
      site: siteOf(id),
      on: Object.fromEntries(MAKES[id].map((kind) => [kind, enabled[kind].includes(id)])),
      enabled: enabled.image.includes(id),
      ...this.loginOf(id, seen[id]),
      cooldown: cooldown.image[id],
      videoCooldown: cooldown.video[id],
      ...(id === 'flow' ? { pausedAt: flowPause.pausedAt } : {}),
      busy: this.busy.get(id),
      problem: this.problemOf(id),
    }));
  }

  private remember(channel: Channel, login: LoginStatus): Promise<void> {
    return this.store.update((s) => {
      s[channel] = { login, checkedAt: Date.now(), browser: this.browserOf(channel) ?? undefined };
    });
  }

  /** Remember a login state that a check or a finished job has shown. */
  async seen(channel: Channel, login: LoginStatus): Promise<void> {
    this.problems.delete(channel);
    await this.remember(channel, login).catch((e) => log.warn('could not save the login state', e));
    this.onChange();
  }

  /**
   * The sign-in window uses the browser profile of its channel: nothing else may start that browser
   * before the user has closed the window.
   */
  get signingIn(): Channel[] {
    return ALL.filter((id) => this.busy.get(id) === 'login');
  }

  /** Hold new jobs of this channel until the selected account is ready. */
  changingSession(channel: Channel): boolean {
    const doing = this.busy.get(channel);
    return doing === 'login' || doing === 'logout';
  }

  get working(): boolean {
    return this.busy.size > 0;
  }

  /** The browser may still be in use by a CLI or MCP generation. Wait under its lock. */
  logout(channel: Channel): void {
    if (this.busy.has(channel)) throw new InvalidInputError('渠道正在检查或切换登录状态，请稍后再退出。');
    if (process.env.BROWSER_CDP_URL) throw new InvalidInputError(EXTERNAL_BROWSER);
    this.busy.set(channel, 'logout');
    this.problems.delete(channel);
    this.onChange();
    void clearLogin(channel)
      .then(() => this.remember(channel, 'logged_out'))
      .catch((e) => this.problems.set(channel, '无法确认退出登录。' + describeError(e, channel).reason))
      .finally(() => {
        this.busy.delete(channel);
        this.onChange();
      });
  }

  /** Runs in the background: it waits for the platform's running task and takes up to a minute. */
  check(channels: readonly Channel[] = ALL): void {
    const idle = channels.filter((c) => !this.busy.has(c));
    if (!idle.length && channels.some((c) => this.busy.get(c) === 'login')) throw new InvalidInputError('登录窗口还开着。请先完成登录并关掉它。');
    if (!idle.length) return;
    for (const c of idle) this.busy.set(c, 'checking');
    this.onChange();
    void Promise.all(idle.map(async (c) => {
      let state: string;
      try {
        state = (await checkLogin([c], { shared: true }))[c];
      } catch (e) {
        state = 'error: ' + describeError(e, c).reason;
      }
      this.busy.delete(c);
      if (KNOWN.includes(state)) return this.seen(c, state as LoginStatus);
      await this.remember(c, 'unknown').catch((e) => log.warn('could not save the login state', e));
      this.problems.set(c, state.replace(/^error: /, '').split('\n')[0].slice(0, 300));
      this.onChange();
    }));
  }

  /** The visible sign-in window (a plain browser, see launchNativeForLogin). It ends when the user closes it. */
  login(channel: Channel): void {
    const doing = this.busy.get(channel);
    if (doing) throw new InvalidInputError(doing === 'login' ? '登录窗口已经打开。请在窗口里完成登录，再关掉它。' : '正在检查或退出登录，请稍后再登录。');
    const source = import.meta.url.endsWith('.ts');
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', source ? 'cli.ts' : 'cli.js');
    const child = spawn(process.execPath, [...(source ? ['--import', 'tsx'] : []), cli, 'login', '-P', channel], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, LOG_LEVEL: 'error' },
    });
    this.busy.set(channel, 'login');
    this.problems.delete(channel);
    this.onChange();
    let stderr = '';
    child.stderr.setEncoding('utf-8').on('data', (s: string) => (stderr = (stderr + s).slice(-4000)));
    const ended = (code: number | null) => {
      if (this.busy.get(channel) !== 'login') return;
      this.busy.delete(channel);
      if (code === 0) return this.check([channel]);
      log.warn(`login window for ${channel} ended with code ${code}`, stderr);
      this.problems.set(channel, /^\[\w+\] (.+)$/m.exec(stderr)?.[1] ?? '登录窗口没有正常打开，或刚打开就被关掉了。请重试。');
      this.onChange();
    };
    child.once('error', () => ended(null));
    child.once('close', ended);
  }

  stamp = () => [this.store.stamp(), ...ALL.filter(this.unused)].join('-');
}
