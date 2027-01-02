#!/usr/bin/env node
/**
 * Standard MCP server over stdio (Claude Desktop, DeepSeek Harness, any MCP client).
 *
 * stdout carries JSON-RPC only: guardStdout() sends console.* and every stray
 * process.stdout.write to stderr; only `rpcOut` (handed to the transport) reaches fd 1.
 * Must stay the first statement, before any other module can print.
 */
import { createLogger, guardStdout } from './utils/logger.js';
const rpcOut = guardStdout();

import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { stopSharedBrowser } from './browser/broker.js';
import { browsersUsedHere, closeSharedSessions } from './browser/session.js';
import { afterCancel, describeError, formatErrorReport, RESTART_CLIENT } from './errors.js';
import { isOpen, JobStore, type VideoJob } from './jobs/store.js';
import { PROJECT_ROOT } from './providers/config.js';
import { flowProjectUrl } from './providers/flow-rules.js';
import {
  ASPECT_RATIO, FLOW_IMAGE_MODELS, FLOW_IMAGE_REFERENCES, FLOW_PAUSE_MINUTES, FLOW_VIDEO_MODELS, IMAGE_RESOLUTIONS, MAX_REFERENCES, PROVIDERS, VIDEO_MODES, VIDEO_RATIOS, VIDEO_RESOLUTIONS,
  VIDEO_SECONDS, type GenerateOptions, type GenerateVideoResult, type ProviderName,
} from './providers/types.js';
import { PROVIDER_CHOICES, videoChoices } from './providers/router.js';
import { authReport, channelRule, closeJobs, finishedVideo, flowJobs, followJob, generate, makePreview, quoteVideo, type GeneratedResult } from './runner.js';
import { callStudio, StudioError, studioImages } from './studio/client.js';
import { newId } from './studio/library.js';
import { READ_OPS, WRITE_OPS, type OpName, type Ops } from './studio/types.js';
import { CancelledError } from './utils/cancel.js';
import { InvalidInputError } from './utils/input.js';
import { LongCalls, type LongResult, type Task } from './utils/long-calls.js';
import { defaultOutputDir, defaultVideoDir, promptRule, SETTINGS_FILE } from './utils/settings.js';
import { replacedBy, VERSION } from './utils/version.js';

const log = createLogger('mcp');

/** One connection for all calls. This process lives as long as its client, also when an update replaces the program. */
const RUN = { shared: true, replacedBy };

const INSTRUCTIONS =
  'web-image-bridge 通过用户本机已登录的 ChatGPT / Gemini / Flow / Muse 网页账号生成图片，用 Flow、Muse 或 Gemini 生成视频，文件保存在本地。' +
  '用 generate_web_image 生成或修改图片（每次 30 秒～4 分钟，不要重复调用，客户端自己等到超时的情况见它的说明），返回本地绝对路径；' +
  '用哪个渠道由用户决定，默认渠道写在各工具的说明里：除非用户自己点名，否则省略 provider，也不要因为某个渠道慢、超时或出错就自己换一个。未登录、额度耗尽或需要人机验证时程序会自动切换。图片都不用积分。' +
  // Not the setting itself: a client reads this text once, but the tool descriptions again after a change.
  'prompt 怎么写，按 generate_web_image 说明里「提示词润色」的状态来。每次都按用户这次的话重新画，不要沿用以前的提示词或图片，用户要求时除外。' +
  '用户要视频时用 generate_web_video（Flow、Muse、Gemini 登录一个就能用，除非用户点名，否则省略 provider）。Flow 的视频会用掉 Google 账号的积分，先读那个工具说明里的用法。' +
  '结果的 status 是 running 时，用 get_media_task（job_id 原样填）继续等，不要重新提交。charged 是 yes 或 maybe 的视频绝对不要再提交一次，也不要换渠道重做，只能用 get_media_task 取回。' +
  '客户端能显示本地图片时，把结果里的 markdown 原样放进回复，不要自己拼图片路径。' +
  '结果带 fallbackReason 时告诉用户已自动切换。用 check_web_image_auth 检查登录状态。' +
  '遇到 [ALL_QUOTAS_EXCEEDED] 时停止重试并转告各平台的额度状态；遇到 [AUTH_REQUIRED]、[ALL_AUTH_REQUIRED]、' +
  '[CAPTCHA_REQUIRED] 或 [ALL_PROVIDERS_UNAVAILABLE] 时停止重试，把错误中的 login 命令原样交给用户在终端执行，绝不索要密码。' +
  `遇到 [RECAPTCHA_UNUSUAL_ACTIVITY] 或 [FLOW_PAUSED] 时立即停止提交图片和视频，告诉用户本机 ${FLOW_PAUSE_MINUTES} 分钟后自动恢复，不用操作。不要重试、擅自提前恢复或把参考文件转交其他渠道。恢复后由用户决定是否重新发起，不要自己定时重试。已提交的视频仍可用 get_media_task 取回。` +
  '遇到 [CREDIT_CAP_EXCEEDED]、[INSUFFICIENT_CREDITS] 或 [SELECTOR_DRIFT] 时也不要重试，把原因告诉用户。' +
  '遇到 [RESTART_REQUIRED] 时停止重试，请用户完全退出客户端再打开，不要让用户重新登录。' +
  // Claude Desktop only shows pages of its own in the sidebar: the studio's page there is a copy that Claude makes on request.
  '用户要把「生图工作室」放到 Claude 侧栏或更新它时：用 artifact 工具把文件 ' + path.join(PROJECT_ROOT, 'dist', 'ui', 'claude.html') +
  ' 原样做成用户的私有页面「生图工作室」（已有就更新），声明 mcp 能力 {"servers":[{"server":"host:web-image-bridge","tools":["query_web_image_studio","update_web_image_studio"]}]}，再固定到侧栏。';

const server = new McpServer({ name: 'web-image-bridge', version: VERSION }, { instructions: INSTRUCTIONS });

const PLATFORMS = [...PROVIDERS];

const absPath = (what: string) =>
  z.string().min(1).refine((p) => path.isAbsolute(p), { message: `${what} 必须是绝对路径 / must be an absolute path` });

// ---------------------------------------------------------------------------
// check_web_image_auth
// ---------------------------------------------------------------------------

const authTool = {
  title: '检查 ChatGPT / Gemini / Flow / Muse 网页登录状态 (check web login)',
  description:
    '检查本机浏览器 Profile 中 ChatGPT、Gemini、Flow 与 Muse 网页版的登录状态，返回自动检测到的浏览器（Edge / Chrome / Brave）、Profile 路径、' +
    '各平台状态（logged_in / logged_out / captcha_required / unknown），以及未登录时可直接在终端执行的修复命令。每个平台使用自己的浏览器 Profile，登录互不影响：登录过 ChatGPT 的 Google 账号不会用于 Gemini 和 Flow。' +
    'Flow 和 Muse 是可选的：没有登录时不列出它们的状态，也不需要修复。登录了 Flow 时，flow 里有常驻项目、剩余积分（credits）和单次积分上限。' +
    '生成视频要登录 Flow、Muse 或 Gemini 中的一个：都没有登录时命令在 videoLogin 里，用户要视频时才需要。约 5–15 秒。\n' +
    'Check login state of the ChatGPT, Gemini, Flow and Muse web apps in their local browser profiles. Returns the detected browser, profile paths, ' +
    'per-provider status, the credits left in Flow and, when needed, a ready-to-run terminal command to fix a login.',
  inputSchema: {
    provider: z.enum([...PLATFORMS, 'all']).optional().describe('要检查的平台，默认 "all" / provider to check, default "all"'),
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};

async function checkAuth({ provider }: { provider?: ProviderName | 'all' }) {
  try {
    const list: ProviderName[] = !provider || provider === 'all' ? PLATFORMS : [provider];
    const report = await authReport(list, RUN);
    return { content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }] };
  } catch (e) {
    log.error('check_web_image_auth failed', e);
    return { isError: true, content: [{ type: 'text' as const, text: formatErrorReport(describeError(e, provider === 'all' ? undefined : provider)) }] };
  }
}

server.registerTool('check_web_image_auth', authTool, checkAuth);
server.registerTool('check_media_auth', { ...authTool, description: '与 check_web_image_auth 完全相同，用其中一个就行。Another name of check_web_image_auth.' }, checkAuth);

// ---------------------------------------------------------------------------
// generate_web_image
// ---------------------------------------------------------------------------

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Progress of a long call, for clients that ask for it. */
function progressTo(extra: Extra): (message: string) => void {
  const progressToken = extra._meta?.progressToken;
  let step = 0;
  return (message) => {
    if (progressToken === undefined) return;
    extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++step, message } }).catch(() => undefined);
  };
}

async function preview(file: string | undefined, deadline?: number): Promise<Content[]> {
  if (!file || (deadline && Date.now() >= deadline)) return [];
  const pending = makePreview(file, 512, { shared: true }).catch((e) => {
    log.warn('preview failed', e);
    return null;
  });
  // An optional preview must not keep a finished video past the client's call deadline.
  let timer: NodeJS.Timeout | undefined;
  try {
    const small = await (deadline ? Promise.race([pending, new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), deadline - Date.now());
    })]) : pending);
    return small ? [{ type: 'image', ...small }] : [];
  } finally {
    clearTimeout(timer);
  }
}

function failed(tool: string, e: unknown, provider?: ProviderName) {
  const report = describeError(e, provider);
  if (report.code !== 'INVALID_INPUT') log.error(`${tool} failed`, e);
  // What failed here may be what the update has repaired.
  const version = replacedBy();
  if (version && !report.recovery.some((s) => s.includes(RESTART_CLIENT))) {
    report.recovery.push(`生图工具已更新到 ${version}，但这个客户端还在运行旧版本 ${VERSION}：${RESTART_CLIENT}后才会用上新版本。`);
  }
  return { isError: true, content: [{ type: 'text' as const, text: formatErrorReport(report) }] };
}

const filename = z
  .string()
  .min(1)
  .max(120)
  .refine((s) => !/[\\/]/.test(s), { message: 'filename 不能包含路径分隔符 / no path separators' })
  .optional();
/** Whatever is made again costs time, and with Flow credits: more than one only when the user says so. */
const count = z.number().int().min(1).max(4).optional();

/** Waited for to the end (a timer can count 24 days). A client that gives up earlier gets its picture with the same call, for ten minutes. */
const pictures = new LongCalls<GeneratedResult>(2 ** 31 - 1, newId, 10 * 60_000);

const generateDescription = () =>
  '用用户登录的 ChatGPT（chatgpt.com/images）、Gemini（gemini.google.com/image）、Flow（flow.google.com）或 Muse（muse.ai）网页版生成或修改图片，原图保存到本地。' +
  channelRule() + '当前平台额度用完、未登录或出现人机验证时，程序会自动切换到下一个平台。只有用户明确点名平台时才传 provider。' +
  '唯一的例外：用户自己明确要求 2K 原图、一次多张、10 张以上的参考图，或 4:1、8:1 这类特殊比例时，传 "flow"（只有它能做，同样不用积分）。不要自己决定要这些。' +
  '遇到慢、超时或其他错误时，不要自己换渠道，把情况告诉用户，先问用户。' +
  '用户在工作室里停用的渠道，点名也不能用。默认后台运行。要视频时用 generate_web_video。' +
  promptRule() +
  '返回 JSON：markdown（要在回复里显示图片时原样粘贴，不要改动里面的路径）、provider / actualProvider（实际出图平台）、attemptedProviders、fallbackReason（发生切换时的原因）、savedFiles（绝对路径）、' +
  'durationMs、notes、images（宽高与字节数）、warning（没能存下原图时才有，要转告用户）。耗时 30 秒～4 分钟，不要重复调用。' +
  '唯一的例外：客户端自己等到超时，没有收到本工具的任何结果。这时图片还在画，用完全相同的参数再调用一次，一般会接着等那一张，不会多画；收到 [TIMEOUT] 等错误时不算。' +
  '修改已有图片时把本地绝对路径放进 reference_images。同一平台的请求自动排队，不同平台可并行。默认不返回图片数据，' +
  'return_preview=true 时附带一张 ≤512px 的 JPEG 缩略图。\n' +
  "Generate or edit images with the user's own ChatGPT / Gemini / Flow / Muse web account in their logged-in local browser. Omit provider: " +
  'the user has chosen the channel in the settings. It switches by itself when quota runs out, login or verification is needed; never switch on your own after a slow or failed attempt, ask the user. Saves images ' +
  'to disk and returns JSON with absolute paths and ready-made markdown. Takes 30 s – 4 min. Only if your client gave up waiting and you got no reply at all: call again with exactly the same arguments, which usually goes on waiting for the same picture. Pass reference_images (absolute paths) to edit or use references.';

const generateTool = server.registerTool(
  'generate_web_image',
  {
    title: '网页生图 ChatGPT / Gemini / Flow / Muse (generate image via web app)',
    description: generateDescription(),
    inputSchema: {
      provider: z
        .enum(PROVIDER_CHOICES)
        .default('auto')
        .describe('生图平台，默认 "auto"（自动选择与切换）；仅当用户点名，或用户明确要求只有 Flow 才能做的事时才传 / platform, default "auto": only when the user names one'),
      allow_fallback: z
        .boolean()
        .optional()
        .describe('首选平台未登录 / 额度用完 / 需要人机验证时，是否自动换其他平台；省略则按用户设置（默认允许），用户要求只用某平台时传 false / allow switching platform'),
      prompt: z.string().trim().min(1).max(8000).describe('生图或改图提示词（任意语言），会原样发给网页。润色开启时填你扩写好的画面描述；关闭时填用户这次的原话，一字不改 / sent as it is: your expanded description while polishing is on, the user\'s exact words while it is off'),
      output_dir: absPath('output_dir').optional().describe(`保存目录（绝对路径），默认 ${defaultOutputDir()} / absolute output directory`),
      filename: filename.describe('文件名（不含后缀；带 .png/.jpg 也会自动按实际格式替换），多图自动加 _2、_3 / base file name'),
      reference_images: z
        .array(absPath('reference_images 中的路径'))
        .max(FLOW_IMAGE_REFERENCES)
        .optional()
        .describe(`参考图本地绝对路径数组（改图 / 图生图），最多 ${MAX_REFERENCES} 张，只有 Flow 能用到 ${FLOW_IMAGE_REFERENCES} 张。只在用户要求改图或参考某张图时才传，不要自己拿以前的结果当参考 / absolute paths of local reference images, only when the user asks for it`),
      aspect_ratio: z
        .string()
        .regex(ASPECT_RATIO, { message: 'aspect_ratio 宽高应为 1 到 99 的整数，例如 "16:9"' })
        .optional()
        .describe('画面比例，如 "1:1"、"16:9"、"9:16"、"4:3"；Flow 另有 21:9、3:2、2:3、4:5、5:4、4:1、1:4、8:1、1:8 / aspect ratio'),
      mode: z
        .string()
        .max(40)
        .optional()
        .describe('ChatGPT 或 Gemini 网页菜单里的模型名称。ChatGPT 也接受 "instant" 和 "thinking"。Muse 没有可选模型，Flow 用 model / web model label'),
      model: z.enum(FLOW_IMAGE_MODELS).optional().describe('仅 Flow 支持。省略时使用该渠道的默认图片模型，初始为 Nano Banana 3。账号没有所选模型时会报错 / Flow only: image model'),
      resolution: z.enum(IMAGE_RESOLUTIONS).optional().describe('只有 Flow：清晰度，默认 "1k"，用户明确要求时才传。"2k" 不用积分；"4k" 和 "8k" 没有免费档时，保存现有最大的并在 notes 里说明 / Flow only'),
      count: count.describe('只有 Flow：一次生成几张，默认 1。用户明确要多张时才传 / Flow only: number of images, only when the user asks for several'),
      timeout_ms: z.number().int().min(30_000).max(900_000).optional().describe('每个平台提交后等待图片的毫秒数，省略则按用户设置（默认 240000）/ wait per provider after submission'),
      return_preview: z.boolean().optional().describe('附带第一张图的 ≤512px JPEG 缩略图，默认 false / include a small preview image'),
    },
    outputSchema: {
      provider: z.enum(PLATFORMS),
      actualProvider: z.enum(PLATFORMS),
      attemptedProviders: z.array(z.enum(PLATFORMS)),
      fallbackReason: z.string().optional(),
      savedFiles: z.array(z.string()),
      markdown: z.string(),
      durationMs: z.number(),
      notes: z.string().optional(),
      warning: z.string().optional(),
      images: z.array(z.object({ path: z.string(), width: z.number().nullable(), height: z.number().nullable(), bytes: z.number() })),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ return_preview, timeout_ms, ...args }, extra) => {
    extra.signal.addEventListener('abort', () =>
      log.warn('client cancelled generate_web_image; the generation continues and still saves its files. The same call goes on with it'),
    );

    try {
      const opts = {
        prompt: args.prompt,
        outputDir: args.output_dir,
        filename: args.filename,
        referenceImages: args.reference_images,
        aspectRatio: args.aspect_ratio,
        mode: args.mode,
        model: args.model,
        resolution: args.resolution,
        count: args.count as GenerateOptions['count'],
        timeoutMs: timeout_ms,
      };
      const draw = (onProgress: (message: string) => void) => generate({ provider: args.provider, allowFallback: args.allow_fallback }, opts, { onProgress }, RUN).catch((e) => {
        if (extra.signal.aborted) log.error('generate_web_image failed after its client gave up', e); // Perhaps nobody gets to hear it.
        throw e;
      });
      const call = await pictures.call(JSON.stringify(args), draw, progressTo(extra), extra.signal);
      if (!call.done) return { isError: true, content: [] }; // Nobody reads it: the client has given up.
      const payload = { ...call.result };
      const content: Content[] = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
      if (return_preview) content.push(...await preview(payload.savedFiles[0]));
      return { content, structuredContent: payload };
    } catch (e) {
      return failed('generate_web_image', e, args.provider === 'auto' ? undefined : args.provider);
    }
  },
);

// ---------------------------------------------------------------------------
// generate_web_video, get_media_task, cancel_media_task
// ---------------------------------------------------------------------------

/** Seconds that a call waits for a video. Clients give up after one to four minutes, but the video goes on: get_media_task. */
const WAIT = { usual: 35, most: 45 };
/** On top of it for a still of a video that is just done. */
const PREVIEW_MS = 8000;

const videoReply = {
  status: z.enum(['done', 'running', 'dry_run', 'canceled']),
  provider: z.enum(PLATFORMS).optional(),
  job_id: z.string().optional(),
  charged: z.enum(['no', 'yes', 'maybe']),
  estimatedCredits: z.number().optional(),
  project_url: z.string().optional(),
  message: z.string().optional(),
  fallbackReason: z.string().optional(),
  savedFiles: z.array(z.string()),
  markdown: z.string(),
  durationMs: z.number(),
  notes: z.string().optional(),
  videos: z.array(z.object({ path: z.string(), width: z.number().nullable(), height: z.number().nullable(), durationSec: z.number().nullable(), bytes: z.number() })),
  mediaMeta: z.object({
    durationSec: z.number().optional(), width: z.number().optional(), height: z.number().optional(), fps: z.number().optional(), hasAudio: z.boolean().optional(), bytes: z.number(),
  }).optional(),
};
type VideoReply = z.infer<z.ZodObject<typeof videoReply>>;

const videos = new LongCalls<VideoReply>(WAIT.usual * 1000, newId);
const waitSeconds = z.number().int().min(1).max(WAIT.most).default(WAIT.usual)
  .describe(`这次调用最多等几秒，默认 ${WAIT.usual}，上限 ${WAIT.most}。到时没做完就返回 running，视频会继续生成 / seconds to wait in this call`);
const still = z.boolean().optional().describe('做完时附带一张 ≤512px 的视频截图，默认 false / include a small still');

const NOTHING = { savedFiles: [], markdown: '', videos: [], durationMs: 0 };

function doneReply({ actualProvider, jobId, charged = 'no', estimatedCredits, projectUrl, fallbackReason, savedFiles, markdown, durationMs, notes, videos: made = [], mediaMeta }: GeneratedResult): VideoReply {
  return {
    status: 'done', provider: actualProvider, job_id: jobId, charged, estimatedCredits, project_url: projectUrl, fallbackReason, savedFiles, markdown, durationMs, notes, videos: made, mediaMeta,
  };
}

const priceReply = ({ provider, estimatedCredits, charged, projectUrl, durationMs, notes }: GenerateVideoResult): VideoReply => ({
  ...NOTHING, status: 'dry_run', provider, charged, estimatedCredits, project_url: projectUrl, durationMs, notes,
  message: `${estimatedCredits ? `这个视频要用 ${estimatedCredits} 积分` : '这个视频不用积分'}。只查了报价，没有提交。`,
});

/** Only a video that takes credits has a record. */
function runningReply(id: string, seconds: number, job?: VideoJob): VideoReply {
  const { provider, charged = 'no', estimatedCredits, projectUrl } = job ?? {};
  const waited = seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
  return {
    ...NOTHING, status: 'running', provider, job_id: id, charged, estimatedCredits, project_url: projectUrl, durationMs: seconds * 1000,
    message: `视频还没做完，已经等了 ${waited}。马上用 get_media_task（job_id 填 ${id}）继续等，不会重复生成，也不会再扣积分。不要重新提交。`,
  };
}

function canceledReply(id: string, job?: VideoJob): VideoReply {
  const message = job ? afterCancel(job) : '已经停止等待，并关闭了它的标签页。这个渠道不用积分，网页上可能还会继续生成。';
  return { ...NOTHING, status: 'canceled', provider: job?.provider, job_id: id, charged: job?.charged ?? 'no', estimatedCredits: job?.estimatedCredits, project_url: job?.projectUrl, message };
}

async function reply(payload: VideoReply, still = false, deadline?: number) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }, ...(still ? await preview(payload.savedFiles[0], deadline) : [])], structuredContent: payload };
}

const recordOf = (id: string): VideoJob | undefined => new JobStore().read(id);
const afterWait = (call: LongResult<VideoReply>): VideoReply => (call.done ? call.result : runningReply(call.id, call.seconds, recordOf(call.id)));

const videoDescription = () =>
  '用用户登录的 Flow（flow.google.com）、Muse（muse.ai）或 Gemini（gemini.google.com/videos）网页版生成视频，也能让图片动起来，MP4（带声音）保存到本地。只在用户要视频时使用。' +
  channelRule('video') + '没有指定时，按 Flow、Muse、Gemini 的顺序用第一个登录过的。只有用户明确点名时才传 provider。续写或修改一段视频时用 Muse 或 Gemini。' +
  promptRule(undefined, 'video') +
  '积分：只有 Flow 的视频会用掉 Google 账号的积分。omni-flash-1.2 的 360p 每秒 1 积分、720p 每秒 3 积分，veo-3.1-lite 的 720p 一段 10 积分；省略 model 时会按清晰度和时长选合适的。' +
  '先看效果的草稿用 resolution="360p"；直接要 720p 成片时用默认设置。不要自己把 count 调到 1 以上，也不要自己选 11 秒以上的时长。' +
  '要连续做多个镜头，或积分可能超过上限（默认每次 30）时，先传 dry_run=true 查网页上的实时报价（不提交、不扣积分），把积分告诉用户，用户同意后再提交。' +
  '返回 JSON：status、provider（实际使用的渠道）、job_id、charged（积分扣了没有：no / yes / maybe）、estimatedCredits、project_url、savedFiles（绝对路径）、markdown（文件链接，原样放进回复；聊天里一般不能直接播放）、videos、mediaMeta、durationMs、notes（没有照办的要求，需要转告用户）。' +
  '一般要 1–5 分钟，一次调用只等几十秒：status 为 "running" 时立刻用 get_media_task（job_id 原样填）继续等，直到 done，不要重新提交，也不要让用户自己去等。' +
  'charged 是 yes 或 maybe 时，绝对不要再提交一次，也不要换渠道重做，只能用 get_media_task 取回。' +
  '只有 Flow 明确没有扣积分的登录、额度、人机验证等问题才会自动换到其他渠道。其他失败都停下来，把原因告诉用户，由用户决定；未登录时把错误里的 login 命令交给用户；提示渠道已停用时，请用户自己到工作室的设置里启用。\n' +
  "Generate a video with the user's own Flow, Muse or Gemini web account, or animate a picture. Saves an MP4 to disk. Only Flow takes credits: use dry_run to read the price first. " +
  'When status is "running", call get_media_task with the job_id: never submit the same video again.';

const videoTool = server.registerTool(
  'generate_web_video',
  {
    title: '网页生成视频 Flow / Muse / Gemini (generate video via web app)',
    description: videoDescription(),
    inputSchema: {
      // With a default: a call without it and one with "auto" are the same request, and fetch the same video.
      provider: z.enum(videoChoices()).default('auto').describe('视频渠道，默认 "auto"；仅当用户点名时才传 / channel, default "auto"'),
      prompt: z.string().trim().min(1).max(8000).describe('视频提示词（任意语言），会原样发给网页。润色开启时填你扩写好的描述；关闭时填用户这次的原话，一字不改 / sent as it is: your expanded description while polishing is on, the user\'s exact words while it is off'),
      reference_files: z
        .array(absPath('reference_files 中的路径'))
        .max(MAX_REFERENCES)
        .optional()
        .describe('参考图片或 MP4 / MOV 视频的本地绝对路径（图片会动起来，视频会被续写或修改）。Gemini 最多用 5 张图和 1 段视频；Flow 只能用图片，一张当作首帧，多张是要出现在画面里的人和物（一张图也想这样用时加 mode="ingredients"）。只在用户要求时才传 / absolute paths of pictures or clips'),
      first_frame: absPath('first_frame').optional().describe('只有 Flow：首帧图片的绝对路径 / Flow only: first frame'),
      last_frame: absPath('last_frame').optional().describe('只有 Flow：尾帧图片的绝对路径，要和 first_frame 一起用 / Flow only: last frame'),
      aspect_ratio: z.enum(VIDEO_RATIOS).optional().describe('画面比例，默认 16:9。Flow 和 Gemini 只有 16:9 和 9:16，Gemini 有参考视频时跟随它 / aspect ratio (Flow, Gemini: 16:9 or 9:16)'),
      duration_seconds: z.number().int().min(VIDEO_SECONDS.min).max(VIDEO_SECONDS.max).optional().describe('时长（秒）。Flow 3–15，默认 8（veo-3.1-lite 只有 4、6、8）；Muse 4–30，省略则由它决定；Gemini 不能指定 / length in seconds'),
      resolution: z.enum(VIDEO_RESOLUTIONS).optional().describe('只有 Flow：清晰度，默认 "720p"。"360p" 最省积分；"1080p" 由 720p 免费放大；"4k" 要 Google AI Ultra，并且另外扣积分，用户明确要求时才用 / Flow only'),
      model: z.enum(FLOW_VIDEO_MODELS).optional().describe('只有 Flow：视频模型，省略则自动选择 / Flow only: video model'),
      mode: z.enum(VIDEO_MODES).optional().describe('只有 Flow：t2v 只用文字，frames 首尾帧（i2v 只有首帧），ingredients / reference 参考图里的人和物。省略则按图片自动选择。edit 和 extend 还不能用 / Flow only'),
      count: count.describe('只有 Flow：一次生成几个，默认 1。每个都要扣积分，用户明确要多个时才传 / Flow only: number of videos, each takes credits'),
      dry_run: z.boolean().optional().describe('只查要用多少积分，不提交 / only read the price, nothing is sent'),
      max_credits: z.number().int().min(0).optional().describe('这次最多用多少积分，超过就不提交。只能比用户设的上限（默认 30）更低 / credit limit of this call, can only lower the limit of the user'),
      idempotency_key: z.string().trim().min(1).max(120).optional().describe('同一个值绝不会生成第二个视频，重复调用只会取回原来的。生成新视频时要换一个。Muse 和 Gemini 只在客户端重启前记得它 / the same key never makes a second video'),
      project_url: z.string().max(300).optional().describe('只有 Flow：放进哪个项目，省略则用常驻项目 / Flow only: project to work in'),
      wait_seconds: waitSeconds,
      output_dir: absPath('output_dir').optional().describe(`保存目录（绝对路径），默认 Flow 是 ${defaultVideoDir('flow')}，其他渠道是 ${defaultVideoDir()} / absolute output directory`),
      filename: filename.describe('文件名（不含后缀）/ base file name'),
      timeout_ms: z.number().int().min(60_000).max(1_800_000).optional().describe('提交后最多等多少毫秒，默认 900000，Gemini 1200000 / time to wait for the video after submission, over all calls'),
      return_preview: still,
    },
    outputSchema: videoReply,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ return_preview, wait_seconds, ...args }, extra) => {
    const make = async (onProgress: (message: string) => void, task: Task): Promise<VideoReply> => {
      const route = { provider: args.provider };
      const input = {
        kind: 'video' as const,
        prompt: args.prompt,
        outputDir: args.output_dir,
        filename: args.filename,
        referenceImages: args.reference_files,
        aspectRatio: args.aspect_ratio,
        durationSec: args.duration_seconds,
        timeoutMs: args.timeout_ms,
        flowVideo: {
          model: args.model,
          mode: args.mode,
          resolution: args.resolution,
          firstFrame: args.first_frame,
          lastFrame: args.last_frame,
          count: args.count as GenerateOptions['count'],
          maxCredits: args.max_credits,
          projectUrl: args.project_url,
          idempotencyKey: args.idempotency_key,
        },
      };
      // A video that takes credits has an id that is still valid after a restart. The next channel has none.
      const hooks = { onProgress, signal: task.signal, onProvider: () => task.alias(), onJob: (jobId: string) => task.alias(jobId) };
      return args.dry_run ? priceReply(await quoteVideo(route, input, hooks, RUN)) : doneReply(await generate(route, input, hooks, RUN));
    };
    const waitMs = wait_seconds * 1000;
    const deadline = Date.now() + waitMs + PREVIEW_MS;
    try {
      const call = await videos.call(JSON.stringify(args), make, progressTo(extra), extra.signal, { waitMs, once: args.dry_run ? undefined : args.idempotency_key });
      return await reply(afterWait(call), return_preview, deadline);
    } catch (e) {
      if (e instanceof CancelledError) return reply({ ...NOTHING, status: 'canceled', charged: 'no', message: '这个视频已经被取消，见 cancel_media_task 的结果。' });
      return failed('generate_web_video', e, args.provider === 'auto' ? undefined : args.provider);
    }
  },
);

const jobId = z.string().trim().min(1).max(60);

/** The newest video in a project that may still come, else the newest one. */
function newestIn(projectUrl: string): string {
  const idOf = (url: string) => url.split('/project/')[1];
  const wanted = idOf(flowProjectUrl(projectUrl));
  const jobs = new JobStore().list().filter((j) => j.projectUrl && idOf(j.projectUrl) === wanted);
  const job = jobs.find(isOpen) ?? jobs[0];
  if (!job) throw new InvalidInputError('这个项目里没有找到用本工具提交的视频。', ['检查项目地址，或者不带参数调用 get_media_task，看看最近有哪些任务。']);
  return job.jobId;
}

server.registerTool(
  'get_media_task',
  {
    title: '取回视频任务 (get a video task)',
    description:
      '继续等待或取回 generate_web_video 提交的视频，绝不会重新提交，也不会再扣积分。status 为 "running" 时立刻再调用一次，直到 done。返回的 JSON 和 generate_web_video 一样。' +
      'Flow 的任务在客户端重启后也能取回：没有 job_id 时，用 project_url 找这个项目里最新的一个；超时或下载失败（charged 为 yes 或 maybe）的视频也用它再取一次。Muse 和 Gemini 的任务只在客户端重启前有效。' +
      '两个参数都不传时，返回 tasks：最近 10 个 Flow 视频任务。\n' +
      'Go on waiting for a video, or fetch it later. Never submits anything again. Without arguments it lists the latest Flow tasks.',
    inputSchema: {
      job_id: jobId.optional().describe('generate_web_video 返回的 job_id / id of the task'),
      project_url: z.string().max(300).optional().describe('没有 job_id 时：Flow 项目的地址 / address of the Flow project, when there is no job_id'),
      wait_seconds: waitSeconds,
      return_preview: still,
    },
    outputSchema: {
      ...z.object(videoReply).partial().shape,
      tasks: z.array(z.object({
        job_id: z.string(), status: z.string(), prompt: z.string(), createdAt: z.string(), charged: videoReply.charged, estimatedCredits: z.number().optional(), project_url: z.string().optional(),
        savedFiles: z.array(z.string()),
      })).optional(),
    },
    // It saves a finished video and adds it to the library, but it never sends anything.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ job_id, project_url, wait_seconds, return_preview }, extra) => {
    const waitMs = wait_seconds * 1000;
    const deadline = Date.now() + waitMs + PREVIEW_MS;
    let id = job_id;
    try {
      if (!id && !project_url) {
        const tasks = new JobStore().list().slice(0, 10).map((j) => ({
          job_id: j.jobId, status: j.status, prompt: j.prompt.slice(0, 100), createdAt: j.createdAt, charged: j.charged, estimatedCredits: j.estimatedCredits, project_url: j.projectUrl, savedFiles: j.savedFiles,
        }));
        return { content: [{ type: 'text', text: JSON.stringify({ tasks }, null, 2) }], structuredContent: { tasks } };
      }
      id ??= newestIn(project_url!);
      const onProgress = progressTo(extra);
      const mine = await videos.join(id, onProgress, extra.signal, waitMs);
      if (mine) return await reply(afterWait(mine), return_preview, deadline);
      const job = await followJob(id, waitMs, { onProgress, signal: extra.signal }, RUN);
      const seconds = Math.round((Date.now() - Date.parse(job.createdAt)) / 1000);
      const now = job.status === 'done' ? doneReply(await finishedVideo(job)) : job.status === 'canceled' ? canceledReply(id, job) : runningReply(id, seconds, job);
      return await reply(now, return_preview, deadline);
    } catch (e) {
      if (e instanceof CancelledError && id) return reply(canceledReply(id, recordOf(id)));
      return failed('get_media_task', e);
    }
  },
);

server.registerTool(
  'cancel_media_task',
  {
    title: '取消视频任务 (cancel a video task)',
    description:
      '停止等待一个还没做完的视频，并关闭它的标签页。只在用户要求取消时使用。还没提交的不会再提交，也没有扣积分（charged 为 no）；' +
      '已经提交的 Flow 视频会在云端继续生成，用掉的积分不会因为取消而退回（charged 为 yes 或 maybe），做好后可以在 project_url 的项目里查看，要把这一点告诉用户。\n' +
      'Stop waiting for a video and close its tab, only when the user asks for it. Credits of a video that was already submitted are not refunded.',
    inputSchema: { job_id: jobId.describe('generate_web_video 返回的 job_id / id of the task') },
    outputSchema: videoReply,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  async ({ job_id }) => {
    try {
      const mine = await videos.cancel(job_id);
      const late = '它在取消之前就已经做完了。';
      if (mine?.result) return await reply({ ...mine.result, message: late });
      const id = mine?.id ?? job_id;
      if (mine && !recordOf(id)) return await reply(canceledReply(id));
      const job = await flowJobs(RUN).cancel(id);
      if (job.status === 'done') return await reply({ ...doneReply(await finishedVideo(job)), message: late });
      if (job.status === 'failed') throw new InvalidInputError('这个任务已经结束，没有可以取消的内容。', ['想知道它的结果时，用 get_media_task 查看。']);
      return await reply(canceledReply(id, job));
    } catch (e) {
      return failed('cancel_media_task', e);
    }
  },
);

// The user may change the setting at any time, in the studio too: clients then fetch the description again.
fs.watchFile(SETTINGS_FILE, { interval: 2000, persistent: false }, () => {
  for (const [tool, description] of [[generateTool, generateDescription()], [videoTool, videoDescription()]] as const) {
    if (description !== tool.description) tool.update({ description });
  }
});

// ---------------------------------------------------------------------------
// studio: image library, jobs, channels and settings. The studio page in Claude works through
// these two tools (a page gets only tools the model can see, too).
// ---------------------------------------------------------------------------

const params = z.record(z.string(), z.unknown()).optional();

async function studioReply(op: string, run: () => Promise<unknown>): Promise<{ content: Content[]; isError?: boolean }> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await run()) }] };
  } catch (e) {
    const report = e instanceof StudioError ? e.report : describeError(e);
    if (report.code !== 'INVALID_INPUT') log.error(`studio ${op} failed`, e);
    return { isError: true, content: [{ type: 'text', text: formatErrorReport(report) }] };
  }
}

const IMAGES = z.object({
  ids: z.array(z.string().max(40)).min(1).max(24),
  size: z.enum(['thumb', 'view']).default('thumb'),
  /** "base64" is for the page, which reads JSON. A model should get real images. */
  encoding: z.enum(['image', 'base64']).default('image'),
});

server.registerTool(
  'query_web_image_studio',
  {
    title: '查看生图工作室 (read the image studio)',
    description:
      '读取用户本机的「生图工作室」，主要供工作室页面使用。对话中可用 op="list_images" 在素材库里找图片和视频：params {query?, filter?: "all"|"generated"|"imported"|"favorite"|"picture"|"video", ' +
      'provider?, tag?, sort?: "newest"|"oldest", offset?, limit?}，返回的 path 可直接用作 generate_web_image 的 reference_images 或 generate_web_video 的 reference_files。' +
      'op="images" 返回图片本身（视频为一张截图）：params {ids, size?: "thumb"|"view"}，只在需要看图时用。op="state" 返回任务、渠道、设置和收藏的提示词，params 要传 {muse: true, flow: true}，否则不列出这两个渠道；op="check_login" 在后台重新检查登录状态。' +
      'op="list_models" 返回生图模型。指定 provider 为 chatgpt 或 gemini 时读取网页菜单，flow 返回支持的模型 ID，muse 返回空列表。op="check_update" 到 GitHub 查看本程序有没有新版本。\n' +
      "Read the user's local image studio (library, jobs, channels, settings). In chat, use list_images to find images by keyword.",
    inputSchema: { op: z.enum([...READ_OPS, 'images']), params },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ op, params = {} }) => {
    if (op !== 'images') return studioReply(op, () => callStudio(op, params as Ops[typeof op][0]));
    const attachments: Content[] = [];
    const reply = await studioReply(op, async () => {
      const { ids, size, encoding } = IMAGES.parse(params);
      const images = await studioImages(ids, size);
      if (encoding === 'base64') {
        return Object.fromEntries(ids.map((id, i) => [id, images[i] && `data:${images[i].mimeType};base64,${images[i].data}`]));
      }
      for (const image of images) if (image) attachments.push({ type: 'image', ...image });
      return { ids: ids.filter((_, i) => images[i]) };
    });
    reply.content.push(...attachments);
    return reply;
  },
);

server.registerTool(
  'update_web_image_studio',
  {
    title: '操作生图工作室 (change the image studio)',
    description:
      '在用户本机的「生图工作室」里执行操作，主要供工作室页面使用。对话中请用 generate_web_image 和 generate_web_video。' +
      '工作台的 generate 接受 count (1–4)、mode (网页模型名称)、reasoning (low/medium/high，ChatGPT 另有 instant/max)；kind="video" 时生成视频，provider 可选 "auto"|"flow"|"muse"|"gemini"，可加 durationSec (Flow 3–15，Muse 4–30，Gemini 不能指定)。' +
      '指定 provider="flow" 时可传 model 选择对应的图片或视频模型。Flow 视频会消耗积分，只有指定 provider="flow" 或加上 paid: true 时才会用它。op="resume_job" params {id} 取回已经用过积分、但还没收到的视频，不会重新提交。' +
      'Flow 因异常活动暂停提交后会自动恢复。op="resume_flow" params {pausedAt} 提前解除这个暂停，仅在用户手动确认网页正常并明确要求时使用，pausedAt 取自 state({muse:true, flow:true}) 中 Flow 渠道。不要重发旧任务。' +
      '仅在用户明确要求退出指定渠道时，使用 op="logout" 和 params {provider: "chatgpt"|"gemini"|"flow"|"muse"} 退出该渠道专用浏览器中的账号，其他渠道不受影响。' +
      '常用：op="update_images" params {ids, favorite?, addTags?, tags?, name?}；op="delete_images" params {ids, keepFiles?}（文件移到回收站，先征得用户同意）；' +
      'op="save_prompt" params {text, title?, kind?: "video"}；op="save_settings" params {preferredProvider?, preferredVideoProvider?, imageModels?, allowFallback?, promptPolish?, outputDir?}（前两项是图片和视频的默认渠道，"auto" 恢复自动。imageModels 按渠道设置生图模型，如 {gemini: "Neon"}，值为 null 时跟随网页）；op="open" params {target: "studio"|"folder"|"image"|"player", id?, videosOf?: 视频渠道}（videosOf 和 folder 一起用，打开该渠道视频的保存文件夹）；op="update" 把本程序更新到新版本（只在用户要求更新时使用，完成后提醒用户重启客户端）。\n' +
      "Change the user's local image studio. Use generate_web_image to draw in chat. Only sign out of a channel on explicit request.",
    inputSchema: { op: z.enum(WRITE_OPS), params },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async ({ op, params = {} }) => studioReply(op, () => callStudio(op as OpName, params as Ops[OpName][0])),
);

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport(process.stdin, rpcOut);
  await server.connect(transport);
  log.info(`web-image-bridge MCP server v${VERSION} ready (stdio, pid ${process.pid})`);
}

let shuttingDown = false;
/**
 * Close our tabs and disconnect. If this server used a shared browser and no other process
 * is running a task in it, close it too, so a restarted client finds no leftover Edge.
 * (Otherwise the keeper closes it when it has been idle.) Bounded so the client never waits long.
 */
async function shutdown(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down: ${reason}`);
  // Videos that were sent stay on the disk for the next process. Its browser is closed only after that.
  const work = closeJobs().then(closeSharedSessions).then(() => Promise.all(browsersUsedHere().map(async (id) => {
    // The broker rechecks other processes under its launch lock.
    if (await stopSharedBrowser(id).catch((e) => log.warn(`leaving the shutdown of ${id} to its keeper`, e))) log.info(`shared browser ${id} closed`);
  })));
  await Promise.race([work, new Promise((r) => setTimeout(r, 8000))]);
  process.exit(code);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGHUP', () => void shutdown('SIGHUP'));
process.stdin.on('end', () => void shutdown('stdin end'));
process.stdin.on('close', () => void shutdown('stdin closed'));

main().catch((e) => {
  log.error('fatal', e);
  void shutdown('fatal error', 1);
});
