/** Channels in the studio: last known login state, quota cooldown and local sign-in/out. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsConnection, setConnection } from '../browser/connections.js';
import { loginLocks, runExclusiveAll } from '../browser/queue.js';
import { acquireSharedSession, profileDirFor, releaseSharedSession } from '../browser/session.js';
import { describeError } from '../errors.js';
import { selectorsFor } from '../providers/config.js';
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

// Sign out locally only. Never take the cookie filter from a page, custom selectors or MCP input.
// Google sign-in cookies on .google.com are shared with Gemini. Keep ChatGPT's session separate
// even when the user originally signed in to ChatGPT with Google.
const SIGN_IN = {
  chatgpt: { origin: 'https://chatgpt.com', domain: /^\.?(?:(?:[\w-]+\.)*chatgpt\.com|(?:(?:auth|chat)\.)?openai\.com)$/i },
  gemini: { origin: 'https://gemini.google.com', domain: /^\.?(?:(?:accounts|gemini)\.)?google\.com$/i },
  // auth.meta.com only signs in to Muse here. Left alone, it would bring back the same account.
  muse: { origin: 'https://muse.ai', domain: /^\.?(?:(?:[\w-]+\.)*muse\.ai|auth\.meta\.com)$/i },
};
const EXTERNAL_BROWSER = '使用外部浏览器时，请在该浏览器中手动退出登录。';

/** Waits for the platform's pictures and videos that are being made. */
async function clearLogin(channel: Channel): Promise<void> {
  const heldKeys = loginLocks(channel);
  await runExclusiveAll(heldKeys, async () => {
    const session = await acquireSharedSession({ heldKeys });
    try {
      if (session.target.cdpUrl || !session.keeperPid || session.profileDir !== profileDirFor(session.target)) {
        throw new InvalidInputError(EXTERNAL_BROWSER);
      }
      await session.context.clearCookies({ domain: SIGN_IN[channel].domain });
      setConnection(channel, session.profileDir, SIGN_IN[channel].origin, false);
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

type Seen = Partial<Record<Channel, { login: LoginStatus; checkedAt: number }>>;

export class Channels {
  private readonly store: JsonStore<Seen>;
  private readonly busy = new Map<Channel, NonNullable<ChannelView['busy']>>();
  private readonly problems = new Map<Channel, string>();

  constructor(file: string, private readonly onChange: () => void, private readonly profileDir: string | null) {
    this.store = new JsonStore<Seen>(file, {});
  }

  private disconnected = (id: Channel): boolean => needsConnection(id, this.profileDir, siteOf(id));

  view(): ChannelView[] {
    const seen = this.store.read();
    const env = routeEnv();
    const enabled = { image: providerOrder(env), video: providerOrder(env, 'video') };
    const cooldown = quotaCooldowns(ALL);
    return ALL.map((id) => ({
      id,
      label: PROVIDER_LABEL[id],
      site: siteOf(id),
      on: Object.fromEntries(MAKES[id].map((kind) => [kind, enabled[kind].includes(id)])),
      enabled: enabled.image.includes(id),
      ...(this.disconnected(id)
        ? { login: 'logged_out' as const, needsConnection: true }
        : { login: seen[id]?.login ?? 'unknown', checkedAt: seen[id]?.checkedAt }),
      cooldown: cooldown[id],
      busy: this.busy.get(id),
      problem: this.problems.get(id),
    }));
  }

  private remember(channel: Channel, login: LoginStatus): Promise<void> {
    return this.store.update((s) => {
      s[channel] = { login, checkedAt: Date.now() };
    });
  }

  /** Remember a login state that a check or a finished job has shown. */
  async seen(channel: Channel, login: LoginStatus): Promise<void> {
    this.problems.delete(channel);
    await this.remember(channel, login).catch((e) => log.warn('could not save the login state', e));
    this.onChange();
  }

  /**
   * The sign-in window uses the profile of the shared browser: nothing else may start that
   * browser before the user has closed the window.
   */
  get signingIn(): boolean {
    return [...this.busy.values()].includes('login');
  }

  /** Hold new jobs until the selected account is ready. */
  get changingSession(): boolean {
    return this.signingIn || [...this.busy.values()].includes('logout');
  }

  get working(): boolean {
    return this.busy.size > 0;
  }

  /** A shared browser may still be in use by a CLI or MCP generation. Wait under its lock. */
  logout(channel: Channel): void {
    if (this.busy.size) throw new InvalidInputError('渠道正在检查或切换登录状态，请稍后再退出。');
    if (process.env.BROWSER_CDP_URL) throw new InvalidInputError(EXTERNAL_BROWSER);
    if (new URL(selectorsFor(channel).url).origin !== SIGN_IN[channel].origin) {
      throw new InvalidInputError('此渠道使用了自定义网站，请在网站上手动退出登录。');
    }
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
    if (this.signingIn) throw new InvalidInputError('登录窗口还开着。请先完成登录并关掉它。');
    const idle = channels.filter((c) => !this.busy.has(c));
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
    if (this.signingIn) throw new InvalidInputError('登录窗口还开着。请先完成登录并关掉它，再登录另一个渠道。');
    if (this.busy.size) throw new InvalidInputError('正在检查或退出登录，请稍后再登录。');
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

  stamp = () => [this.store.stamp(), ...ALL.filter(this.disconnected)].join('-');
}
