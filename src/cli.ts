#!/usr/bin/env node
/**
 * web-image-bridge CLI
 *   login   [--provider chatgpt|gemini|muse|all]
 *   status  [--check] [--provider chatgpt|gemini|muse|all]
 *   gen     --prompt "..." [--provider auto|chatgpt|gemini|muse] [--no-fallback] [--out DIR] [--filename NAME]
 *           [--ref a.png --ref b.png] [--ar 16:9] [--mode thinking] [--timeout 240000] [--json]
 *   video   --prompt "..." [--provider auto|muse|gemini] [--ref a.png --ref b.mp4] [--ar 16:9] [--duration 10]
 *           [--out DIR] [--filename NAME] [--timeout 900000] [--json]
 *   config  [--provider auto|chatgpt|gemini|muse] [--polish on|off]   show / change saved settings
 *   studio                       open the studio page (library, workbenches, settings) in the browser
 *   inspect --provider chatgpt|gemini|muse [--video] [--url URL]
 *   stop                         close the shared browsers and the studio service
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { browserFor, displayEndpoint, launchNativeForLogin, openSession, readDefaultBrowserProgId, resolveBrowser, type BrowserTarget } from './browser/session.js';
import { visibilityForProvider } from './browser/visibility.js';
import { runningBrowsers, stopSharedBrowser, withLoginWindow } from './browser/broker.js';
import { browserIdFor, profileDirFor, setConnection } from './browser/profiles.js';
import { heldLocks, lockKeyFor, previewsOf, runExclusive, videosOf } from './browser/queue.js';
import { anyVisible, simplifiedDom } from './providers/base.js';
import { configFor, selectorGroups, selectorsFor, type ProviderConfig } from './providers/config.js';
import { isProviderName, PROVIDER_LABEL, PROVIDERS, VIDEO_SECONDS, type MediaKind, type ProviderName } from './providers/types.js';
import { DEFAULT_ORDER, MAKES, PROVIDER_CHOICES, providerOrder, videoChoices, type ProviderChoice } from './providers/router.js';
import { checkLogin, generate, quotaCooldowns, routingEnv, videoLogins } from './runner.js';
import { cliCommand, describeError, formatErrorReport } from './errors.js';
import { callStudio, stopStudio } from './studio/client.js';
import { APP_HOME } from './utils/logger.js';
import { defaultOutputDir, polishSetting, promptRule, readSettings, routeEnv, saveSettings, SETTINGS_FILE, type Settings } from './utils/settings.js';

const ONE = PROVIDER_CHOICES.slice(1).join('|');

const HELP = `web-image-bridge — make images with ChatGPT / Gemini / Muse and videos with Muse / Gemini, in your logged-in browser

Usage:
  web-image-bridge login   [-P ${ONE}|all]   Open a visible browser to sign in; close the window when done (all: one after another)
  web-image-bridge status  [--check] [-P ${ONE}|all]   Show browser/profile info; --check probes the selected platforms
  web-image-bridge gen     -p "prompt" [options]                Make an image
      -P, --provider NAME    ${PROVIDER_CHOICES.join('|')} (auto uses saved order, ChatGPT first by default; switches to another
                             platform when one is signed out, out of quota or asks for verification. Muse takes part
                             once you have signed in to it with "login -P muse", after the others)
          --no-fallback      only try the first / given platform
      -o, --out DIR          output directory (default: ${defaultOutputDir()})
      -f, --filename NAME    base file name (no extension)
      -r, --ref PATH         reference image, repeatable (image-to-image / edit)
          --ar RATIO         aspect ratio, e.g. 1:1, 16:9, 9:16, 4:3
      -m, --mode MODE        ChatGPT or Gemini model label. ChatGPT also accepts instant|thinking
      -t, --timeout MS       wait after submission per provider, default 240000
          --json             print result as JSON; "markdown" shows the images in a chat, paste it unchanged
  web-image-bridge video   -p "prompt" [options]                Make a video
      -P, --provider NAME    ${videoChoices().join('|')} (auto takes the one saved with "config --video-provider"; without
                             one it is Muse once you have signed in to it with "login -P muse", else Gemini.
                             A video never switches to another platform by itself)
      -r, --ref PATH         reference image or clip (.mp4, .mov), repeatable (image-to-video, change or extend a clip);
                             Gemini takes 5 images and 1 clip at the most
          --ar RATIO         16:9 (default), 9:16, 4:3, 3:4, 1:1, 21:9; Gemini has 16:9 and 9:16, and keeps the shape of a clip
      -d, --duration SEC     ${VIDEO_SECONDS.min} to ${VIDEO_SECONDS.max}, Muse only; the platform decides when omitted (about 10)
      -t, --timeout MS       wait after submission, default 900000 (Gemini 1200000)
      -o, -f, --json         as for "gen"

      The prompt is sent as written. For AI assistants: ${promptRule()}
      每次都按用户这次的话重新画；用户没有要求时，不要沿用以前的提示词，也不要拿以前的图片当参考图。
  web-image-bridge studio                                       Open the studio in the browser: library, image and video workbench, settings
  web-image-bridge config  [-P ${PROVIDER_CHOICES.join('|')}] [--video-provider ${videoChoices().join('|')}] [--polish on|off]
                                                                Show or change the saved defaults: platform for pictures and for videos, polishing
  web-image-bridge inspect -P ${ONE} [--video] [--url URL]   Dump screenshot + simplified DOM + selector hits
  web-image-bridge stop                                         Close the shared browsers and the studio service now (interrupts running tasks)

Each platform has a browser of its own (started on demand, closed after BROWSER_IDLE_MS idle) with its own
sign-in: a Google account used for ChatGPT does not sign in to Gemini. All commands share these browsers, so several
"gen" commands can run at once: different providers run in parallel, the same provider queues.
Up to 0.9.0 all platforms shared the browser that is ChatGPT's now: sign in to Gemini and Muse once after the upgrade.

The browser runs headless (no window). BROWSER_VISIBILITY / CHATGPT_VISIBILITY / GEMINI_VISIBILITY / MUSE_VISIBILITY =
headless|offscreen|minimized|visible change that; SHOW_BROWSER=1 shows it for debugging.

Env: PROMPT_POLISH, DEFAULT_PROVIDER_ORDER, DEFAULT_VIDEO_PROVIDER_ORDER, DISABLED_PROVIDERS, DISABLED_VIDEO_PROVIDERS, QUOTA_COOLDOWN_MINUTES,
     BROWSER_CDP_URL, BROWSER_PATH, BROWSER_CHANNEL, PROXY_SERVER, BROWSER_IDLE_MS, WEB_IMAGE_OUTPUT_DIR, WIB_DEBUG, LOG_LEVEL
`;

function out(s: string): void {
  process.stdout.write(s + '\n');
}

function parseProviders(v: string | undefined, allowAll: boolean): ProviderName[] {
  if (!v || (allowAll && v === 'all')) return allowAll ? [...PROVIDERS] : fail(`--provider is required (${ONE})`);
  if (!isProviderName(v)) fail(`Unknown provider "${v}" (expected ${PROVIDERS.join('|')}${allowAll ? '|all' : ''})`);
  return [v];
}

function fail(msg: string): never {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(2);
}

/** The sign-in window of one platform. false: it was closed at once, or did not open. */
async function signIn(provider: ProviderName, program: BrowserTarget): Promise<boolean> {
  const target = browserFor(provider, program);
  const { url } = selectorsFor(provider);
  // Pictures may be scaled in this browser: that takes seconds. No other task in it is ever interrupted.
  const key = previewsOf(provider);
  return runExclusive(key, () => withLoginWindow(target.id, async (stopped) => {
    if (stopped) out('Closed the idle shared browser.');
    const started = Date.now();
    const { profileDir, exited } = await launchNativeForLogin(url, target);
    out(`Profile: ${profileDir}`);
    out(`\nSign in to ${PROVIDER_LABEL[provider]}. When you are done, CLOSE THE BROWSER WINDOW (all windows) to save the session.`);
    const code = await exited;
    if (code !== 0 || Date.now() - started < 4000) return false;
    setConnection(provider, profileDir, url, true);
    return true;
  }, [key]));
}

async function cmdLogin(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { provider: { type: 'string', short: 'P' } }, allowPositionals: false });
  const asked = parseProviders(values.provider ?? 'all', true);
  const program = resolveBrowser();
  if (program.cdpUrl) throw new Error('BROWSER_CDP_URL is set: sign in directly in that browser instead of using "login".');
  out(`Browser: ${program.label}`);
  const several = asked.length > 1;
  if (several) out('Each platform has a window of its own: close one to go on to the next, at once if you do not need it.\nMuse is optional: it makes videos, and images as a third platform.');
  let saved = 0;
  for (const provider of DEFAULT_ORDER.filter((p) => asked.includes(p))) {
    if (several) out(`\n--- ${PROVIDER_LABEL[provider]} ---`);
    try {
      if (await signIn(provider, program)) saved++;
      else if (several) out(`Skipped ${PROVIDER_LABEL[provider]}: its window was closed at once.`);
    } catch (e) {
      if (!several) throw e;
      // For example a task that still works in this browser. The other platforms can be signed in to.
      process.stderr.write(`\n${formatErrorReport(describeError(e, provider))}\n`);
    }
  }
  if (saved) return out(`\nSession saved. Verify with: ${cliCommand('status --check' + (several ? '' : ' -P ' + asked[0]))}`);
  out(
    '\nWarning: the browser exited early or with an error. The profile may already be open in another web-image-bridge browser\n' +
      '(previous login window, or the shared browser). Run "web-image-bridge stop", close leftover windows, and retry.',
  );
  process.exitCode = 1;
}

async function cmdStatus(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: {
    check: { type: 'boolean' }, json: { type: 'boolean' }, provider: { type: 'string', short: 'P' },
  } });
  const providers = parseProviders(values.provider, true);
  const program = resolveBrowser();
  const idOf = (p: ProviderName) => browserIdFor(program.id, p);
  const each = <T>(value: (p: ProviderName) => T) => Object.fromEntries(DEFAULT_ORDER.map((p) => [p, value(p)]));
  const running = async () => {
    if (program.cdpUrl) return '(BROWSER_CDP_URL)';
    const live = new Map((await runningBrowsers()).map((info) => [info.browserId, info]));
    return each((p) => live.get(idOf(p)) ?? (fs.existsSync(profileDirFor(idOf(p))) ? 'not running' : 'never used'));
  };
  const saved = readSettings();
  const info: Record<string, unknown> = {
    node: process.version,
    defaultBrowserProgId: readDefaultBrowserProgId() ?? null,
    browser: program.cdpUrl ? { ...program, cdpUrl: displayEndpoint(program.cdpUrl) } : program,
    profiles: program.cdpUrl ? null : each((p) => profileDirFor(idOf(p))),
    proxy: process.env.PROXY_SERVER ? displayEndpoint(process.env.PROXY_SERVER) : '(system)',
    sharedBrowser: await running(),
    visibility: each((p) => visibilityForProvider(p)),
    providerOrder: providerOrder(routingEnv(saved)),
    videoProviders: providerOrder(routingEnv(saved), 'video'),
    promptPolish: polishSetting(process.env, saved) ?? false,
    promptRule: promptRule(polishSetting(process.env, saved)),
    quotaCooldown: quotaCooldowns(PROVIDERS),
    runningTasks: heldLocks(),
    outputDir: defaultOutputDir(),
    appHome: APP_HOME,
  };
  if (values.check) {
    const login = await checkLogin(providers);
    info.login = login;
    const broken = Object.keys(login).filter((p) => login[p] === 'logged_out' || login[p] === 'captcha_required');
    // Images work without Muse.
    const optional = broken.filter((p) => providers.length > 1 && p === 'muse' && login[p] === 'logged_out');
    const fix = broken.filter((p) => !optional.includes(p));
    if (fix.length) info.fix = fix.map((p) => cliCommand(`login -P ${p}`)).join('  |  ');
    const forVideos = providers.length > 1 ? videoLogins(login, routeEnv(process.env, saved)) : [];
    if (forVideos.length) info.forVideos = forVideos.map((p) => cliCommand(`login -P ${p}`)).join('  |  ');
    info.sharedBrowser = await running();
  }
  if (values.json) return out(JSON.stringify(info, null, 2));
  for (const [k, v] of Object.entries(info)) out(`${k.padEnd(22)} ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
}

async function cmdGen(argv: string[], kind: MediaKind): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      provider: { type: 'string', short: 'P' },
      prompt: { type: 'string', short: 'p' },
      out: { type: 'string', short: 'o' },
      filename: { type: 'string', short: 'f' },
      ref: { type: 'string', short: 'r', multiple: true },
      ar: { type: 'string' },
      mode: { type: 'string', short: 'm' },
      duration: { type: 'string', short: 'd' },
      timeout: { type: 'string', short: 't' },
      'no-fallback': { type: 'boolean' },
      // Up to 0.5.3 the web app could be asked to expand the prompt. Old commands keep working.
      polish: { type: 'boolean' },
      'no-polish': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const provider = (values.provider ?? 'auto').toLowerCase() as ProviderChoice;
  if (!PROVIDER_CHOICES.includes(provider)) fail(`Unknown provider "${values.provider}" (expected ${PROVIDER_CHOICES.join('|')})`);
  const prompt = values.prompt ?? positionals.join(' ');
  if (!prompt.trim()) fail('--prompt is required');
  if (values.polish) process.stderr.write('Note: --polish has no effect any more, the prompt is sent as written. An AI assistant expands it before calling this command.\n');
  const number = (v: string | undefined) => (v === undefined ? undefined : Number(v));
  const opts = {
    kind,
    prompt,
    outputDir: values.out,
    filename: values.filename,
    referenceImages: values.ref,
    aspectRatio: values.ar,
    mode: values.mode,
    durationSec: number(values.duration),
    timeoutMs: number(values.timeout),
  };
  const result = await generate({ provider, allowFallback: values['no-fallback'] ? false : undefined }, opts);
  if (values.json) return out(JSON.stringify(result, null, 2));
  out(`✔ ${result.actualProvider}: ${result.savedFiles.length} ${kind}(s) in ${(result.durationMs / 1000).toFixed(1)}s`);
  result.savedFiles.forEach((f) => out(`  ${f}`));
  out(`  markdown: ${result.markdown.replaceAll('\n', '\n            ')}`);
  if (result.notes) out(`  note: ${result.notes}`);
}

async function cmdConfig(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: {
    provider: { type: 'string', short: 'P' }, 'video-provider': { type: 'string' }, polish: { type: 'string' }, json: { type: 'boolean' },
  } });
  const patch: Settings = {};
  const chosen = (value: string, choices: readonly ProviderChoice[]) => {
    const choice = choices.find((c) => c === value.toLowerCase());
    if (!choice) fail(`Unknown provider "${value}" (expected ${choices.join('|')})`);
    return choice === 'auto' ? undefined : choice;
  };
  if (values.provider !== undefined) patch.preferredProvider = chosen(values.provider, PROVIDER_CHOICES);
  if (values['video-provider'] !== undefined) patch.preferredVideoProvider = chosen(values['video-provider'], videoChoices());
  if (values.polish !== undefined) {
    if (!/^(on|off)$/i.test(values.polish)) fail('--polish expects on or off');
    patch.promptPolish = values.polish.toLowerCase() === 'on';
  }
  const s = Object.keys(patch).length ? await saveSettings(patch) : readSettings();
  const polish = polishSetting(process.env, s) ?? false;
  const makers = providerOrder(routeEnv(process.env, s), 'video');
  const forVideos = makers.find((p) => p === s.preferredVideoProvider) ?? 'auto';
  if (values.json) return out(JSON.stringify({ ...s, promptPolish: polish, promptRule: promptRule(polish) }, null, 2));
  out(`provider  ${s.preferredProvider ? `${s.preferredProvider} first` : 'auto (chatgpt first)'}`);
  out(`polish    ${polish ? 'on' : 'off'}`);
  out(`          ${promptRule(polish)}`);
  out(`fallback  ${s.allowFallback === false ? 'off' : 'on'}${s.disabledProviders ? ` (disabled: ${s.disabledProviders.join(', ')})` : ''}`);
  out(`videos    ${makers.length ? `${forVideos} (switched on: ${makers.join(', ')})` : 'off (switched on in the studio: settings)'}`);
  out(`output    ${defaultOutputDir(s)}`);
  out(`file      ${SETTINGS_FILE}`);
}

async function cmdInspect(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { provider: { type: 'string', short: 'P' }, video: { type: 'boolean' }, url: { type: 'string' } } });
  const [name] = parseProviders(values.provider, false);
  if (values.video && !MAKES[name].includes('video')) fail(`${PROVIDER_LABEL[name]} makes no videos`);
  const cfg = configFor(selectorsFor(name), values.video ? 'video' : 'image');
  // Under the provider lock: never inspect while a task of the same provider is running.
  const key = lockKeyFor(values.video ? videosOf(name) : name);
  await runExclusive(key, () => inspectLocked(name, cfg, key, values.url), (m) => out(m));
}

async function inspectLocked(name: ProviderName, cfg: ProviderConfig, key: string, url?: string): Promise<void> {
  const session = await openSession({ provider: name, visibility: 'visible', heldKeys: [key] });
  try {
    const page = await session.newPage();
    await page.goto(url || cfg.url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(APP_HOME, 'debug', `${stamp}-inspect-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, 'page.png') });
    fs.writeFileSync(path.join(dir, 'dom.html'), await simplifiedDom(page), 'utf-8');

    const report: Record<string, Record<string, string>> = {};
    for (const [key, lists] of selectorGroups(cfg)) {
      report[key] = {};
      for (const sel of lists) {
        const loc = page.locator(sel);
        const [n, vis] = await Promise.all([
          loc.count().catch(() => -1),
          loc.filter({ visible: true }).count().catch(() => 0),
        ]);
        report[key][sel] = n < 0 ? 'invalid' : `${n}/${vis}v`;
      }
    }
    fs.writeFileSync(path.join(dir, 'selectors-report.json'), JSON.stringify(report, null, 2), 'utf-8');
    out(`URL: ${page.url()}`);
    out(`Logged-out indicator visible: ${await anyVisible(page, cfg.loggedOutIndicators)}`);
    for (const [key, hits] of Object.entries(report)) {
      const matched = Object.entries(hits).filter(([, n]) => n !== 'invalid' && !n.startsWith('0/'));
      out(`${key.padEnd(24)} ${matched.length ? matched.map(([s, n]) => `${n} ${s}`).join(' | ') : '(no match)'}`);
    }
    out(`\nArtifacts: ${dir}`);
  } finally {
    await session.close();
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (rest.includes('--help') || rest.includes('-h')) return out(HELP);
  switch (cmd) {
    case 'login':
      return cmdLogin(rest);
    case 'status':
      return cmdStatus(rest);
    case 'gen':
    case 'generate':
      return cmdGen(rest, 'image');
    case 'video':
      return cmdGen(rest, 'video');
    case 'config':
      return cmdConfig(rest);
    case 'inspect':
      return cmdInspect(rest);
    case 'studio':
      if (rest.length) fail('studio accepts no arguments');
      await callStudio('open', { target: 'studio' });
      return out('The studio is open in your default browser.');
    case 'stop': {
      if (rest.length) fail('stop accepts no arguments');
      if (await stopStudio(true)) out('Studio service stopped.');
      if (process.env.BROWSER_CDP_URL) out('BROWSER_CDP_URL is set: that browser is yours, not stopped.');
      const browsers = await runningBrowsers();
      if (!browsers.length) return out('No shared browser is running.');
      const busy = heldLocks();
      if (busy.length) out(`Note: interrupting running tasks: ${busy.map((b) => `${b.key} (pid ${b.pid})`).join(', ')}`);
      await Promise.all(browsers.map((b) => stopSharedBrowser(b.browserId, { force: true })));
      return out(`Shared browser stopped: ${browsers.map((b) => b.browserId).join(', ')}.`);
    }
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      return out(HELP);
    default:
      fail(`Unknown command "${cmd}"\n\n${HELP}`);
  }
}

// Ctrl+C -> normal exit so the provider lock files are released by the exit handler.
process.on('SIGINT', () => process.exit(130));

// Let Node flush piped JSON and preserve a failure code set by a command.
main().catch((e) => {
  if (String((e as NodeJS.ErrnoException)?.code).startsWith('ERR_PARSE_ARGS')) fail(`${(e as Error).message}\n\nSee: web-image-bridge --help`);
  const provider = process.argv.find((a, i) => /^(-P|--provider)$/.test(process.argv[i - 1] ?? '') && isProviderName(a));
  process.stderr.write(`\n${formatErrorReport(describeError(e, provider))}\n`);
  process.exitCode = 1;
});
