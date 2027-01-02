#!/usr/bin/env node
/**
 * web-image-bridge CLI
 *   login   [chatgpt|gemini|flow|muse|all]
 *   status  [--check] [--provider chatgpt|gemini|flow|muse|all]
 *   gen     --prompt "..." [--provider auto|chatgpt|gemini|flow|muse] [--no-fallback] [--out DIR] [--filename NAME]
 *           [--ref a.png --ref b.png] [--ar 16:9] [--mode thinking] [--timeout 240000] [--json]
 *   video   --prompt "..." [--provider auto|flow|muse|gemini] [--ref a.png --ref b.mp4] [--ar 16:9] [--duration 10]
 *           [--out DIR] [--filename NAME] [--timeout 900000] [--json]
 *   gen     --provider flow --prompt "..." [--model M] [--resolution 1k|2k|4k|8k] [--count N] ...
 *   video   --provider flow --prompt "..." [--dry-run] [--max-credits N] [--model M] [--resolution 720p] [--duration 8]
 *           [--mode t2v|frames|ingredients] [--first-frame a.png] [--last-frame b.png] [--ref-image c.png] [--count N] [--no-wait] ...
 *   video-status [--job ID] [--no-wait]    fetch a video of Flow that has been sent
 *   video-cancel --job ID
 *   flow-resume                  allow new Flow submissions before the pause ends, after a manual check
 *   config  [--provider auto|chatgpt|gemini|flow|muse] [--video-provider auto|flow|muse|gemini] [--polish on|off]   show / change saved settings
 *   studio                       open the studio page (library, workbenches, settings) in the browser
 *   inspect --provider chatgpt|gemini|muse [--video] [--url URL]
 *   inspect --provider flow [--url PROJECT] [--watch]
 *   stop                         close the shared browsers and the studio service
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { browserFor, displayEndpoint, launchNativeForLogin, openSession, readDefaultBrowserProgId, resolveBrowser, type BrowserTarget } from './browser/session.js';
import { visibilityForProvider } from './browser/visibility.js';
import { runningBrowsers, stopSharedBrowser, withLoginWindow } from './browser/broker.js';
import { browserIdFor, OPTIONAL, profileDirFor, setConnection } from './browser/profiles.js';
import { heldLocks, lockKeyFor, previewsOf, runExclusive, videosOf } from './browser/queue.js';
import { anyVisible, simplifiedDom } from './providers/base.js';
import { configFor, selectorGroups, selectorsFor, type ProviderConfig } from './providers/config.js';
import { assertOfficialFlowUrl, flowProjectOf } from './providers/flow-rules.js';
import { flowPause } from './providers/flow-pause.js';
import { FlowMemory } from './providers/flow-state.js';
import { survey } from './providers/survey.js';
import {
  FLOW_IMAGE_MODELS, FLOW_IMAGE_REFERENCES, FLOW_VIDEO_MODELS, isProviderName, PROVIDER_LABEL, PROVIDERS, VIDEO_SECONDS,
  type GenerateOptions, type GenerateVideoOptions, type MediaKind, type ProviderName,
} from './providers/types.js';
import { DEFAULT_ORDER, MAKES, PROVIDER_CHOICES, providerOrder, videoChoices, type ProviderChoice } from './providers/router.js';
import { errorOf, isActive, JobStore, type VideoJob } from './jobs/store.js';
import { checkLogin, checkSwitchedOn, finishedVideo, flowInfo, flowJobs, flowRequest, followJob, generate, quotaCooldowns, routingEnv, videoLogins } from './runner.js';
import { afterCancel, cliCommand, describeError, formatErrorReport } from './errors.js';
import { callStudio, stopStudio } from './studio/client.js';
import { APP_HOME } from './utils/logger.js';
import { defaultOutputDir, polishSetting, promptRule, readSettings, routeEnv, saveSettings, SETTINGS_FILE, type Settings } from './utils/settings.js';

const ANY = DEFAULT_ORDER.join('|');
const PROJECT = 'https://flow.google.com/project/<项目 ID>';

const HELP = `web-image-bridge — make images with ChatGPT / Gemini / Flow / Muse and videos with Flow / Muse / Gemini, in your logged-in browser

Usage:
  web-image-bridge login   [${ANY}|all]   Open a visible browser to sign in; close the window when done (all: one after another)
  web-image-bridge status  [--check] [-P ${ANY}|all]   Show browser/profile info; --check probes the selected platforms
  web-image-bridge flow-resume   The pause after unusual activity ends by itself. After checking Flow manually, end it
                             now. Never replays queued tasks
  web-image-bridge gen     -p "prompt" [options]                Make an image
      -P, --provider NAME    ${PROVIDER_CHOICES.join('|')} (auto uses saved order, ChatGPT first by default; switches to another
                             platform when one is signed out, out of quota or asks for verification. Flow and Muse take
                             part once you have signed in to them with "login -P flow" and "login -P muse")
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
                             one it is Flow, then Muse, once you have signed in to them, else Gemini.
                             A video of Flow TAKES CREDITS. If Flow cannot make it and has taken none, one of the
                             others does. No other video switches to another platform by itself)
      -r, --ref PATH         reference image or clip (.mp4, .mov), repeatable (image-to-video, change or extend a clip);
                             Gemini takes 5 images and 1 clip at the most, Flow only images
          --ar RATIO         16:9 (default), 9:16, 4:3, 3:4, 1:1, 21:9; Flow and Gemini have 16:9 and 9:16, Gemini keeps the shape of a clip
      -d, --duration SEC     ${VIDEO_SECONDS.min} to ${VIDEO_SECONDS.max}: Flow 3 to 15 (default 8), Muse 4 to 30; Gemini decides by itself
      -t, --timeout MS       wait after submission, default 900000 (Gemini 1200000)
      -o, -f, --json         as for "gen"

      The prompt is sent as written. For AI assistants: ${promptRule()}
      每次都按用户这次的话重新画；用户没有要求时，不要沿用以前的提示词，也不要拿以前的图片当参考图。
  web-image-bridge gen     -P flow -p "prompt" [options]        Only Google Flow can do this with an image. It takes no credits
          --model NAME       ${FLOW_IMAGE_MODELS.join(' | ')} (default: saved Flow model, initially ${FLOW_IMAGE_MODELS[0]})
          --resolution SIZE  1k (default), 2k, 4k or 8k. Only what the page gives away for free is downloaded
          --count N          1 (default) to 4 images
      -r, --ref PATH         up to ${FLOW_IMAGE_REFERENCES}; --ar also 3:2, 2:3, 4:5, 5:4, 4:1, 1:4, 8:1, 1:8. -o, -f, -t, --json as above
  web-image-bridge video   -P flow -p "prompt" [options]        Only Google Flow can do this with a video. It TAKES CREDITS, never more than FLOW_MAX_CREDITS_PER_CALL
          --dry-run          only read the price from the page, send nothing
          --max-credits N    allow less than FLOW_MAX_CREDITS_PER_CALL this time
          --model NAME       ${FLOW_VIDEO_MODELS.join(' | ')} (default: the cheapest that can make it)
          --resolution SIZE  360p, 720p (default), 1080p or 4k; -d, --duration 3 to 15 seconds (default 8); --ar 16:9 (default) or 9:16
          --first-frame PATH (or a single --ref) and --last-frame PATH, or --ref-image PATH (repeatable) for what appears in it;
          --mode t2v|frames|ingredients follows from them
          --count N          every further video takes the same credits again
          --project-url URL  another project than the usual one
          --idempotency-key KEY   one key never makes a second video, also after the first one is done
          --no-wait          return as soon as it has been sent. -o, -f, -t, --json as above
  web-image-bridge video-status [--job ID] [--no-wait] [--json] Fetch a video that Flow has been sent. Takes no credits. Without an ID: the last ones
  web-image-bridge video-cancel --job ID                        Stop waiting for it. Credits that it has taken do not come back
  web-image-bridge studio                                       Open the studio in the browser: library, image and video workbench, settings
  web-image-bridge config  [-P ${PROVIDER_CHOICES.join('|')}] [--video-provider ${videoChoices().join('|')}] [--polish on|off]
                                                                Show or change the saved defaults: platform for pictures and for videos, polishing
  web-image-bridge inspect -P ${DEFAULT_ORDER.filter((p) => p !== 'flow').join('|')} [--video] [--url URL]   Dump screenshot + simplified DOM + selector hits
  web-image-bridge inspect -P flow [--url PROJECT] [--watch]    Dump screenshot + simplified DOM + what is on the page of a Flow project (default
                                                                FLOW_PROJECT_URL). --watch keeps the window open and also saves every page and menu of Flow you open in it
  web-image-bridge stop                                         Close the shared browsers and the studio service now (interrupts running tasks)

Each platform has a browser of its own (started on demand, closed after BROWSER_IDLE_CLOSE_MS idle) with its own
sign-in: a Google account used for ChatGPT does not sign in to Gemini. All commands share these browsers, so several
"gen" commands can run at once: different providers run in parallel, the same provider queues.
Up to 0.9.0 all platforms shared the browser that is ChatGPT's now: sign in to Gemini and Muse once after the upgrade.

The browser runs headless (no window). BROWSER_VISIBILITY / CHATGPT_VISIBILITY / GEMINI_VISIBILITY / MUSE_VISIBILITY / FLOW_VISIBILITY =
headless|offscreen|minimized|visible change that; SHOW_BROWSER=1 shows it for debugging.

Env: PROMPT_POLISH, DEFAULT_IMAGE_PROVIDER_ORDER, DEFAULT_VIDEO_PROVIDER_ORDER, DISABLED_PROVIDERS, DISABLED_VIDEO_PROVIDERS, QUOTA_COOLDOWN_MINUTES,
     BROWSER_CDP_URL, BROWSER_PATH, BROWSER_CHANNEL, PROXY_SERVER, BROWSER_IDLE_CLOSE_MS, WEB_IMAGE_OUTPUT_DIR, WEB_VIDEO_OUTPUT_DIR,
     FLOW_PROJECT_URL (default: the project web-image-bridge), FLOW_MAX_CREDITS_PER_CALL (30), FLOW_ALLOW_VIDEO_SPEND (true), WIB_DEBUG, LOG_LEVEL
`;

function out(s: string): void {
  process.stdout.write(s + '\n');
}

function parseProviders(v: string | undefined, allowAll: boolean): ProviderName[] {
  if (!v || (allowAll && v === 'all')) return allowAll ? [...DEFAULT_ORDER] : fail(`--provider is required (${ANY})`);
  if (!isProviderName(v)) fail(`Unknown provider "${v}" (expected ${ANY}${allowAll ? '|all' : ''})`);
  return [v];
}

function fail(msg: string): never {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(2);
}

/** What has to be right on Flow's page before the bridge can work there. */
const FLOW_STEPS = `
在打开的窗口里依次完成：
  1. 点「使用 Google Flow 创建」并登录。只登录一个 Google 账号，就是以后用来生成的那个。
  2. 点右上角的头像，看一下剩余积分。
  3. 新建一个项目，命名为 web-image-bridge，以后一直用它。把地址栏里的项目地址复制下来：${PROJECT}
  4. 在项目的输入框里关掉 Agent，使用手动模式。`;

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
    if (provider === 'flow') out(FLOW_STEPS);
    const code = await exited;
    if (code !== 0 || Date.now() - started < 4000) return false;
    setConnection(provider, profileDir, url, true);
    return true;
  }, [key]));
}

async function cmdLogin(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { provider: { type: 'string', short: 'P' } }, allowPositionals: true });
  const names = [...(values.provider === undefined ? [] : [values.provider]), ...positionals];
  if (names.length > 1) fail('login takes one platform, or "all"');
  const asked = parseProviders(names[0], true);
  const program = resolveBrowser();
  if (program.cdpUrl) throw new Error('BROWSER_CDP_URL is set: sign in directly in that browser instead of using "login".');
  out(`Browser: ${program.label}`);
  const several = asked.length > 1;
  if (several) {
    out('Each platform has a window of its own: close one to go on to the next, at once if you do not need it.\n' +
      'Flow and Muse are optional: both make images and videos. Videos of Flow take credits of your Google account.');
  }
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
  // Perhaps another account than before.
  if (saved && asked.includes('flow')) await new FlowMemory().save({ projectUrl: undefined, credits: undefined });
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
  const env = routingEnv(saved);
  const info: Record<string, unknown> = {
    node: process.version,
    defaultBrowserProgId: readDefaultBrowserProgId() ?? null,
    browser: program.cdpUrl ? { ...program, cdpUrl: displayEndpoint(program.cdpUrl) } : program,
    profiles: program.cdpUrl ? null : each((p) => profileDirFor(idOf(p))),
    proxy: process.env.PROXY_SERVER ? displayEndpoint(process.env.PROXY_SERVER) : '(system)',
    sharedBrowser: await running(),
    visibility: each((p) => visibilityForProvider(p)),
    providerOrder: providerOrder(env),
    videoProviders: providerOrder(env, 'video'),
    flow: flowInfo(),
    promptPolish: polishSetting(process.env, saved) ?? false,
    promptRule: promptRule(polishSetting(process.env, saved)),
    quotaCooldown: quotaCooldowns(PROVIDERS),
    videoQuotaCooldown: quotaCooldowns(PROVIDERS, 'video'),
    runningTasks: heldLocks(),
    outputDir: defaultOutputDir(),
    appHome: APP_HOME,
  };
  if (values.check) {
    const login = await checkLogin(providers);
    info.login = login;
    const broken = Object.keys(login).filter((p) => login[p] === 'logged_out' || login[p] === 'captcha_required');
    // Images work without the additions.
    const fix = broken.filter((p) => providers.length === 1 || login[p] !== 'logged_out' || !OPTIONAL.includes(p as ProviderName));
    if (fix.length) info.fix = fix.map((p) => cliCommand(`login -P ${p}`)).join('  |  ');
    const forVideos = providers.length > 1 ? videoLogins(login, routeEnv(process.env, saved)) : [];
    if (forVideos.length) info.forVideos = forVideos.map((p) => cliCommand(`login -P ${p}`)).join('  |  ');
    // What the check has shown: who takes part, the project and the credits.
    const now = routingEnv(saved);
    Object.assign(info, { providerOrder: providerOrder(now), videoProviders: providerOrder(now, 'video'), flow: flowInfo(), sharedBrowser: await running() });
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
      ...FLOW_OPTIONS,
      ...FLOW_VIDEO_OPTIONS,
    },
  });
  const provider = (values.provider ?? 'auto').toLowerCase() as ProviderChoice;
  const flow = provider === 'flow';
  if (!PROVIDER_CHOICES.includes(provider)) fail(`Unknown provider "${values.provider}" (expected ${PROVIDER_CHOICES.join('|')})`);
  const prompt = values.prompt ?? positionals.join(' ');
  if (!prompt.trim()) fail('--prompt is required');
  if (values.polish) process.stderr.write('Note: --polish has no effect any more, the prompt is sent as written. An AI assistant expands it before calling this command.\n');
  // An option that does nothing here must not look as if it did: one of them limits what is spent.
  const given = (options: object) => (Object.keys(options) as (keyof typeof values)[]).filter((name) => values[name] !== undefined);
  const foreign = [...(flow ? [] : given(FLOW_OPTIONS)), ...(flow && kind === 'video' ? [] : given(FLOW_VIDEO_OPTIONS))];
  if (foreign.length) fail(`--${foreign[0]} is only for ${foreign[0] in FLOW_OPTIONS ? 'Flow (-P flow)' : 'videos of Flow (video -P flow)'}`);
  if (flow && kind === 'image' && values.mode) fail('Flow has no --mode for images: choose the model with --model');
  const number = (v: string | undefined) => (v === undefined ? undefined : Number(v));
  if (flow && kind === 'video') {
    checkSwitchedOn({ provider, kind });
    const { ref = [], 'ref-image': things = [] } = values;
    const request = flowRequest({
      kind,
      prompt,
      filename: values.filename,
      referenceImages: [...ref, ...things],
      aspectRatio: values.ar,
      durationSec: number(values.duration),
      timeoutMs: number(values.timeout),
      flowVideo: {
        model: values.model?.toLowerCase() as GenerateVideoOptions['model'],
        // A single --ref is the first picture of the clip, as for the other channels. What --ref-image names appears in it.
        mode: (values.mode?.toLowerCase() ?? (things.length ? 'ingredients' : undefined)) as GenerateVideoOptions['mode'],
        resolution: values.resolution?.toLowerCase() as GenerateVideoOptions['resolution'],
        firstFrame: values['first-frame'],
        lastFrame: values['last-frame'],
        count: number(values.count) as GenerateVideoOptions['count'],
        maxCredits: number(values['max-credits']),
        projectUrl: values['project-url'],
        idempotencyKey: values['idempotency-key'],
      },
    }, values.out);
    return cmdFlowVideo({ ...request, dryRun: values['dry-run'] }, { follow: !values['no-wait'], json: !!values.json });
  }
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
    model: values.model?.toLowerCase() as GenerateOptions['model'],
    resolution: values.resolution?.toLowerCase() as GenerateOptions['resolution'],
    count: number(values.count) as GenerateOptions['count'],
  };
  const result = await generate({ provider, allowFallback: values['no-fallback'] ? false : undefined }, opts, { onJob: (jobId) => say(`Job ${jobId}`) });
  if (values.json) return out(JSON.stringify(result, null, 2));
  const { estimatedCredits: credits } = result;
  out(`✔ ${result.actualProvider}: ${result.savedFiles.length} ${kind}(s) in ${(result.durationMs / 1000).toFixed(1)}s${credits === undefined ? '' : `, ${credits} credits`}`);
  result.savedFiles.forEach((f) => out(`  ${f}`));
  out(`  markdown: ${result.markdown.replaceAll('\n', '\n            ')}`);
  if (result.notes) out(`  note: ${result.notes}`);
  if (result.warning) out(`  warning: ${result.warning}`);
}

const FLOW_OPTIONS = { model: { type: 'string' }, resolution: { type: 'string' }, count: { type: 'string' } } as const;
const FLOW_VIDEO_OPTIONS = {
  'dry-run': { type: 'boolean' },
  'max-credits': { type: 'string' },
  'no-wait': { type: 'boolean' },
  'first-frame': { type: 'string' },
  'last-frame': { type: 'string' },
  'ref-image': { type: 'string', multiple: true },
  'project-url': { type: 'string' },
  'idempotency-key': { type: 'string' },
} as const;

const say = (message: string): void => void process.stderr.write(`${message}\n`);

/** A video that takes credits: a job, which is still there when this command has ended (jobs/manager.ts). */
async function cmdFlowVideo(request: GenerateVideoOptions, { follow, json }: { follow: boolean; json: boolean }): Promise<void> {
  const jobs = flowJobs();
  if (request.dryRun) {
    const quote = await jobs.quote(request, { onProgress: say });
    if (json) return out(JSON.stringify(quote, null, 2));
    out(`✔ flow: ${quote.estimatedCredits} credits, nothing was sent`);
    out(`  ${quote.notes}`);
    return out(`  project: ${quote.projectUrl}`);
  }
  const { jobId } = await jobs.start(request, { follow, onProgress: say });
  say(`Job ${jobId}`);
  await showJob(await jobs.wait(jobId, Infinity, { onProgress: say }), json);
}

/** What has become of a job. A failure is reported like that of any other command. */
async function showJob(job: VideoJob, json: boolean): Promise<void> {
  const { jobId, status, charged, estimatedCredits, projectUrl } = job;
  if (status === 'failed') throw errorOf(job);
  const result = status === 'done' ? await finishedVideo(job) : { jobId, charged, estimatedCredits, projectUrl };
  if (json) return out(JSON.stringify({ status, ...result }, null, 2));
  if ('savedFiles' in result) {
    out(`✔ flow: ${result.savedFiles.length} video(s) in ${(result.durationMs / 1000).toFixed(1)}s, ${result.estimatedCredits} credits`);
    result.savedFiles.forEach((f) => out(`  ${f}`));
    if (result.notes) out(`  note: ${result.notes}`);
  } else {
    out(`${status}: job ${jobId}${estimatedCredits === undefined ? '' : `, ${estimatedCredits} credits`} (charged: ${charged})`);
    if (isActive(job)) out(`  fetch it with: ${cliCommand(`video-status --job ${jobId}`)}`);
  }
  if (projectUrl) out(`  project: ${projectUrl}`);
}

async function cmdVideoStatus(argv: string[]): Promise<void> {
  const { values: { job: jobId, 'no-wait': noWait, json = false } } = parseArgs({ args: argv, options: { job: { type: 'string' }, 'no-wait': { type: 'boolean' }, json: { type: 'boolean' } } });
  if (!jobId) {
    const last = new JobStore().list().slice(0, 10);
    if (json) return out(JSON.stringify(last, null, 2));
    if (!last.length) return out('No video of Flow so far.');
    return last.forEach((j) => out(`${j.jobId}  ${j.createdAt}  ${j.status.padEnd(10)}  charged: ${j.charged.padEnd(5)}  ${j.prompt.replace(/\s+/g, ' ').slice(0, 60)}`));
  }
  const jobs = flowJobs();
  await showJob(noWait ? await jobs.get(jobId) : await followJob(jobId, Infinity, { onProgress: say }), json);
}

async function cmdVideoCancel(argv: string[]): Promise<void> {
  const { values: { job: jobId } } = parseArgs({ args: argv, options: { job: { type: 'string' } } });
  if (!jobId) return fail('--job is required, see: video-status');
  const job = await flowJobs().cancel(jobId);
  if (job.status !== 'canceled') return out(`Job ${jobId} has ended before: ${job.status}.`);
  out(`Job ${jobId} is canceled.`);
  out(afterCancel(job));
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
  const { values } = parseArgs({ args: argv, options: {
    provider: { type: 'string', short: 'P' }, video: { type: 'boolean' }, url: { type: 'string' }, watch: { type: 'boolean' },
  } });
  const [name] = parseProviders(values.provider, false);
  const flow = name === 'flow';
  if (values.video && flow) fail('Flow makes pictures and videos on the same page: leave out --video');
  if (values.watch && !flow) fail('--watch is for Flow only');
  if (values.video && !MAKES[name].includes('video')) fail(`${PROVIDER_LABEL[name]} makes no videos`);
  const cfg = configFor(selectorsFor(name), values.video ? 'video' : 'image');
  const url = flow ? (values.url ? assertOfficialFlowUrl(values.url).href : flowProjectOf()) : values.url;
  // Under the provider lock: never inspect while a task of the same provider is running.
  const key = lockKeyFor(values.video ? videosOf(name) : name);
  await runExclusive(key, () => inspectLocked(name, cfg, key, url, values.watch), (m) => out(m));
}

async function inspectLocked(name: ProviderName, cfg: ProviderConfig, key: string, url = cfg.url, watch = false): Promise<void> {
  const session = await openSession({ provider: name, visibility: 'visible', heldKeys: [key] });
  try {
    const page = await session.newPage();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(APP_HOME, 'debug', `${stamp}-inspect-${name}`);
    if (name === 'flow') {
      await survey(page, { url, navigationMs: cfg.timeouts.navigationMs, dir, watch, say: out });
      return out(`\nArtifacts: ${dir}\n里面有你的账号名、项目内容和截图，只在本机使用，不要公开。`);
    }
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(5000);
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
    case 'flow-resume':
      parseArgs({ args: rest, options: {} });
      return out(await flowPause.resume() ? '已允许提交新的 Flow 任务。旧任务不会重发。' : 'Flow 当前没有暂停提交。');
    case 'gen':
    case 'generate':
      return cmdGen(rest, 'image');
    case 'video':
      return cmdGen(rest, 'video');
    case 'video-status':
      return cmdVideoStatus(rest);
    case 'video-cancel':
      return cmdVideoCancel(rest);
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
  const provider = process.argv.find((a, i, all) => (/^(-P|--provider)$/.test(all[i - 1] ?? '') || (i === 3 && all[2] === 'login')) && isProviderName(a));
  process.stderr.write(`\n${formatErrorReport(describeError(e, provider))}\n`);
  process.exitCode = 1;
});
