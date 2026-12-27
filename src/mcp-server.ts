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
import { describeError, formatErrorReport, RESTART_CLIENT } from './errors.js';
import { PROJECT_ROOT } from './providers/config.js';
import { ASPECT_RATIO, MAX_REFERENCES, PROVIDERS, VIDEO_RATIOS, VIDEO_SECONDS, type ProviderName } from './providers/types.js';
import { PROVIDER_CHOICES, videoChoices } from './providers/router.js';
import { authReport, generate, makePreview, type GeneratedResult } from './runner.js';
import { callStudio, StudioError, studioImages } from './studio/client.js';
import { READ_OPS, WRITE_OPS, type OpName, type Ops } from './studio/types.js';
import { LongCalls } from './utils/long-calls.js';
import { defaultOutputDir, promptRule, SETTINGS_FILE } from './utils/settings.js';
import { replacedBy, VERSION } from './utils/version.js';

const log = createLogger('mcp');

/** One connection for all calls. This process lives as long as its client, also when an update replaces the program. */
const RUN = { shared: true, replacedBy };

const INSTRUCTIONS =
  'web-image-bridge 通过用户本机已登录的 ChatGPT / Gemini / Muse 网页账号生成图片，用 Muse 或 Gemini 生成视频，文件保存在本地。' +
  '用 generate_web_image 生成或修改图片（每次 30 秒～4 分钟，不要重复调用同一请求），返回本地绝对路径；' +
  '除非用户点名平台，否则省略 provider。按用户配置选择平台，默认先用 ChatGPT。未登录、额度耗尽或需要人机验证时自动切换。' +
  // Not the setting itself: a client reads this text once, but the tool descriptions again after a change.
  'prompt 怎么写，按 generate_web_image 说明里「提示词润色」的状态来。每次都按用户这次的话重新画，不要沿用以前的提示词或图片，用户要求时除外。' +
  '用户要视频时用 generate_web_video（登录 Muse 或 Gemini 中的一个就能用，除非用户点名，否则省略 provider）；结果的 status 是 running 时，用完全相同的参数再调用一次继续等。' +
  '客户端能显示本地图片时，把结果里的 markdown 原样放进回复，不要自己拼图片路径。' +
  '结果带 fallbackReason 时告诉用户已自动切换。用 check_web_image_auth 检查登录状态。' +
  '遇到 [ALL_QUOTAS_EXCEEDED] 时停止重试并转告各平台的额度状态；遇到 [AUTH_REQUIRED]、[ALL_AUTH_REQUIRED]、' +
  '[CAPTCHA_REQUIRED] 或 [ALL_PROVIDERS_UNAVAILABLE] 时停止重试，把错误中的 login 命令原样交给用户在终端执行，绝不索要密码。' +
  '遇到 [RESTART_REQUIRED] 时停止重试，请用户完全退出客户端再打开，不要让用户重新登录。' +
  // Claude Desktop only shows pages of its own in the sidebar: the studio's page there is a copy that Claude makes on request.
  '用户要把「生图工作室」放到 Claude 侧栏或更新它时：用 artifact 工具把文件 ' + path.join(PROJECT_ROOT, 'dist', 'ui', 'claude.html') +
  ' 原样做成用户的私有页面「生图工作室」（已有就更新），声明 mcp 能力 {"servers":[{"server":"host:web-image-bridge","tools":["query_web_image_studio","update_web_image_studio"]}]}，再固定到侧栏。';

const server = new McpServer({ name: 'web-image-bridge', version: VERSION }, { instructions: INSTRUCTIONS });

const absPath = (what: string) =>
  z.string().min(1).refine((p) => path.isAbsolute(p), { message: `${what} 必须是绝对路径 / must be an absolute path` });

// ---------------------------------------------------------------------------
// check_web_image_auth
// ---------------------------------------------------------------------------

server.registerTool(
  'check_web_image_auth',
  {
    title: '检查 ChatGPT / Gemini / Muse 网页登录状态 (check web login)',
    description:
      '检查本机浏览器 Profile 中 ChatGPT、Gemini 与 Muse 网页版的登录状态，返回自动检测到的浏览器（Edge / Chrome / Brave）、Profile 路径、' +
      '各平台状态（logged_in / logged_out / captcha_required / unknown），以及未登录时可直接在终端执行的修复命令。每个平台使用自己的浏览器 Profile，登录互不影响：登录过 ChatGPT 的 Google 账号不会用于 Gemini。' +
      'Muse 是可选的：没有登录时不列出它的状态，也不需要修复。生成视频要登录 Muse 或 Gemini 中的一个：都没有登录时命令在 videoLogin 里，用户要视频时才需要。约 5–15 秒。\n' +
      'Check login state of the ChatGPT, Gemini and Muse web apps in their local browser profiles. Returns the detected browser, profile paths, ' +
      'per-provider status and, when needed, a ready-to-run terminal command to fix it.',
    inputSchema: {
      provider: z.enum([...PROVIDERS, 'all'] as const).optional().describe('要检查的平台，默认 "all" / provider to check, default "all"'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ provider }) => {
    try {
      const list: ProviderName[] = !provider || provider === 'all' ? [...PROVIDERS] : [provider];
      const report = await authReport(list, RUN);
      return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
    } catch (e) {
      log.error('check_web_image_auth failed', e);
      return { isError: true, content: [{ type: 'text', text: formatErrorReport(describeError(e, provider === 'all' ? undefined : provider)) }] };
    }
  },
);

// ---------------------------------------------------------------------------
// generate_web_image
// ---------------------------------------------------------------------------

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** Progress of a long call, for clients that ask for it. */
function progressTo(extra: RequestHandlerExtra<ServerRequest, ServerNotification>): (message: string) => void {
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

const generateDescription = () =>
  '用用户登录的 ChatGPT（chatgpt.com/images）、Gemini（gemini.google.com/image）或 Muse（muse.ai）网页版生成或修改图片，原图保存到本地。' +
  '省略 provider 或传 "auto" 时，按配置选择平台，默认先用 ChatGPT。当前平台额度用完、未登录或出现人机验证时，' +
  '自动切换到下一个平台。只有用户明确点名平台时才传 provider。用户在工作室里停用的渠道，点名也不能用。默认后台运行。要视频时用 generate_web_video。' +
  promptRule() +
  '返回 JSON：markdown（要在回复里显示图片时原样粘贴，不要改动里面的路径）、provider / actualProvider（实际出图平台）、attemptedProviders、fallbackReason（发生切换时的原因）、savedFiles（绝对路径）、' +
  'durationMs、notes、images（宽高与字节数）。耗时 30 秒～4 分钟，不要重复调用。' +
  '修改已有图片时把本地绝对路径放进 reference_images。同一平台的请求自动排队，不同平台可并行。默认不返回图片数据，' +
  'return_preview=true 时附带一张 ≤512px 的 JPEG 缩略图。\n' +
  "Generate or edit images with the user's own ChatGPT / Gemini / Muse web account in their logged-in local browser. Omit provider: " +
  'auto routing follows the configured order (ChatGPT first by default) and switches when quota runs out, login or verification is needed. Saves images ' +
  'to disk and returns JSON with absolute paths and ready-made markdown. Takes 30 s – 4 min. Pass reference_images (absolute paths) to edit or use references.';

const generateTool = server.registerTool(
  'generate_web_image',
  {
    title: '网页生图 ChatGPT / Gemini / Muse (generate image via web app)',
    description: generateDescription(),
    inputSchema: {
      provider: z
        .enum(PROVIDER_CHOICES)
        .default('auto')
        .describe('生图平台，默认 "auto"（自动选择与切换）；仅当用户点名时传 "chatgpt"、"gemini" 或 "muse" / platform, default "auto"'),
      allow_fallback: z
        .boolean()
        .optional()
        .describe('首选平台未登录 / 额度用完 / 需要人机验证时，是否自动换其他平台；省略则按用户设置（默认允许），用户要求只用某平台时传 false / allow switching platform'),
      prompt: z.string().trim().min(1).max(8000).describe('生图或改图提示词（任意语言），会原样发给网页。润色开启时填你扩写好的画面描述；关闭时填用户这次的原话，一字不改 / sent as it is: your expanded description while polishing is on, the user\'s exact words while it is off'),
      output_dir: absPath('output_dir').optional().describe(`保存目录（绝对路径），默认 ${defaultOutputDir()} / absolute output directory`),
      filename: filename.describe('文件名（不含后缀；带 .png/.jpg 也会自动按实际格式替换），多图自动加 _2、_3 / base file name'),
      reference_images: z
        .array(absPath('reference_images 中的路径'))
        .max(MAX_REFERENCES)
        .optional()
        .describe('参考图本地绝对路径数组（改图 / 图生图）。只在用户要求改图或参考某张图时才传，不要自己拿以前的结果当参考 / absolute paths of local reference images, only when the user asks for it'),
      aspect_ratio: z
        .string()
        .regex(ASPECT_RATIO, { message: 'aspect_ratio 宽高应为 1 到 99 的整数，例如 "16:9"' })
        .optional()
        .describe('画面比例，如 "1:1"、"16:9"、"9:16"、"4:3" / aspect ratio'),
      mode: z
        .string()
        .max(40)
        .optional()
        .describe('ChatGPT 或 Gemini 网页菜单里的模型名称。ChatGPT 也接受 "instant" 和 "thinking"。Muse 没有可选模型 / web model label'),
      timeout_ms: z.number().int().min(30_000).max(900_000).optional().describe('每个平台提交后等待图片的毫秒数，省略则按用户设置（默认 240000）/ wait per provider after submission'),
      return_preview: z.boolean().optional().describe('附带第一张图的 ≤512px JPEG 缩略图，默认 false / include a small preview image'),
    },
    outputSchema: {
      provider: z.enum(PROVIDERS),
      actualProvider: z.enum(PROVIDERS),
      attemptedProviders: z.array(z.enum(PROVIDERS)),
      fallbackReason: z.string().optional(),
      savedFiles: z.array(z.string()),
      markdown: z.string(),
      durationMs: z.number(),
      notes: z.string().optional(),
      images: z.array(z.object({ path: z.string(), width: z.number().nullable(), height: z.number().nullable(), bytes: z.number() })),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args, extra) => {
    extra.signal.addEventListener('abort', () =>
      log.warn('client cancelled generate_web_image; the generation continues and still saves its files'),
    );

    try {
      const opts = {
        prompt: args.prompt,
        outputDir: args.output_dir,
        filename: args.filename,
        referenceImages: args.reference_images,
        aspectRatio: args.aspect_ratio,
        mode: args.mode,
        timeoutMs: args.timeout_ms,
      };
      const result = await generate({ provider: args.provider, allowFallback: args.allow_fallback }, opts, { onProgress: progressTo(extra) }, RUN);
      const payload = { ...result };
      const content: Content[] = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
      if (args.return_preview) content.push(...await preview(result.savedFiles[0]));
      return { content, structuredContent: payload };
    } catch (e) {
      return failed('generate_web_image', e, args.provider === 'auto' ? undefined : args.provider);
    }
  },
);

// ---------------------------------------------------------------------------
// generate_web_video
// ---------------------------------------------------------------------------

/** Claude Desktop ends a call after about four minutes. A longer video goes on, and the same call fetches it. */
const VIDEO_CALL_MS = 210_000;
const videos = new LongCalls<GeneratedResult>(VIDEO_CALL_MS);

const videoDescription = () =>
  '用用户登录的 Muse（muse.ai）或 Gemini（gemini.google.com/videos）网页版生成视频，也能让图片动起来、续写或修改一段视频，MP4（720p，带声音）保存到本地。只在用户要视频时使用。' +
  '省略 provider 或传 "auto" 时，使用用户设置的视频默认渠道；没有设置时，登录过 Muse 就用 Muse，否则用 Gemini。只有用户明确点名时才传 provider。' +
  promptRule(undefined, 'video') +
  '返回 JSON：status、provider（实际使用的渠道）、savedFiles（绝对路径）、markdown（文件链接，原样放进回复；聊天里一般不能直接播放）、videos（宽高、时长、字节数）、durationMs、notes（没有照办的要求，需要转告用户）。' +
  'status 为 "running" 表示还没做完：立刻用完全相同的参数再调用一次继续等待，不会重复生成；不要改参数，也不要让用户自己去等。' +
  '一般要 1–5 分钟。视频不会自动换渠道：失败时停止，把原因告诉用户，由用户决定要不要换另一个渠道重做；未登录时把错误里的 login 命令交给用户；提示渠道已停用时，请用户自己到工作室的设置里启用。\n' +
  "Generate a video with the user's own Muse (muse.ai) or Gemini web account, animate a picture, or continue / edit a clip. Saves an MP4 to disk. " +
  'When status is "running", call again with exactly the same arguments: it goes on waiting for the same video.';

const videoTool = server.registerTool(
  'generate_web_video',
  {
    title: '网页生成视频 Muse / Gemini (generate video via web app)',
    description: videoDescription(),
    inputSchema: {
      // With a default: a call without it and one with "auto" are the same request, and fetch the same video.
      provider: z.enum(videoChoices()).default('auto').describe('视频渠道，默认 "auto"；仅当用户点名时传 "muse" 或 "gemini" / channel, default "auto"'),
      prompt: z.string().trim().min(1).max(8000).describe('视频提示词（任意语言），会原样发给网页。润色开启时填你扩写好的描述；关闭时填用户这次的原话，一字不改 / sent as it is: your expanded description while polishing is on, the user\'s exact words while it is off'),
      reference_files: z
        .array(absPath('reference_files 中的路径'))
        .max(MAX_REFERENCES)
        .optional()
        .describe('参考图片或 MP4 / MOV 视频的本地绝对路径（图片会动起来，视频会被续写或修改）。Gemini 最多用 5 张图和 1 段视频。只在用户要求时才传 / absolute paths of pictures or clips to animate, continue or edit'),
      aspect_ratio: z.enum(VIDEO_RATIOS).optional().describe('画面比例，默认 16:9。Gemini 只有 16:9 和 9:16，有参考视频时跟随它 / aspect ratio (Gemini: 16:9 or 9:16)'),
      duration_seconds: z.number().int().min(VIDEO_SECONDS.min).max(VIDEO_SECONDS.max).optional().describe(`时长（秒），${VIDEO_SECONDS.min}–${VIDEO_SECONDS.max}，省略则由渠道决定。只有 Muse 能指定时长 / length in seconds, Muse only`),
      output_dir: absPath('output_dir').optional().describe('保存目录（绝对路径），默认与图片相同 / absolute output directory'),
      filename: filename.describe('文件名（不含后缀）/ base file name'),
      timeout_ms: z.number().int().min(60_000).max(1_800_000).optional().describe('提交后等待视频的毫秒数，默认 Muse 900000、Gemini 1200000 / time to wait for the video after submission'),
      return_preview: z.boolean().optional().describe('附带一张 ≤512px 的视频截图，默认 false / include a small still'),
    },
    outputSchema: {
      status: z.enum(['done', 'running']),
      provider: z.enum(PROVIDERS).optional(),
      message: z.string().optional(),
      savedFiles: z.array(z.string()),
      markdown: z.string(),
      durationMs: z.number(),
      notes: z.string().optional(),
      videos: z.array(z.object({ path: z.string(), width: z.number().nullable(), height: z.number().nullable(), durationSec: z.number().nullable(), bytes: z.number() })),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ return_preview, ...args }, extra) => {
    try {
      const deadline = Date.now() + VIDEO_CALL_MS;
      const call = await videos.call(JSON.stringify(args), (onProgress) => generate({ provider: args.provider }, {
        kind: 'video',
        prompt: args.prompt,
        outputDir: args.output_dir,
        filename: args.filename,
        referenceImages: args.reference_files,
        aspectRatio: args.aspect_ratio,
        durationSec: args.duration_seconds,
        timeoutMs: args.timeout_ms,
      }, { onProgress }, RUN), progressTo(extra), extra.signal);
      if (!call.done) {
        const waited = call.seconds < 90 ? `${call.seconds} 秒` : `${Math.round(call.seconds / 60)} 分钟`;
        const payload = {
          status: 'running' as const, savedFiles: [], markdown: '', videos: [], durationMs: call.seconds * 1000,
          message: `视频还在生成，已经等了 ${waited}。用完全相同的参数再调用一次 generate_web_video 继续等待，不会重复生成。`,
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], structuredContent: payload };
      }
      const { actualProvider, savedFiles, markdown, durationMs, notes, videos: made = [] } = call.result;
      const payload = { status: 'done' as const, provider: actualProvider, savedFiles, markdown, durationMs, ...(notes ? { notes } : {}), videos: made };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }, ...(return_preview ? await preview(savedFiles[0], deadline) : [])],
        structuredContent: payload,
      };
    } catch (e) {
      return failed('generate_web_video', e, args.provider === 'auto' ? undefined : args.provider);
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
      'op="images" 返回图片本身（视频为一张截图）：params {ids, size?: "thumb"|"view"}，只在需要看图时用。op="state" 返回任务、渠道、设置和收藏的提示词；op="check_login" 在后台重新检查登录状态。' +
      'op="list_models" 接受 params {provider: "chatgpt"|"gemini"}，读取该账号网页生图菜单中的模型（Muse 没有）。op="check_update" 到 GitHub 查看本程序有没有新版本。\n' +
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
      '工作台的 generate 接受 count (1–4)、mode (网页模型名称)、reasoning (low/medium/high，ChatGPT 另有 instant/max)；kind="video" 时生成视频，provider 可选 "auto"|"muse"|"gemini"，可加 durationSec (4–30，只有 Muse 能指定)。' +
      '仅在用户明确要求退出指定渠道时，使用 op="logout" 和 params {provider: "chatgpt"|"gemini"|"muse"} 退出该渠道专用浏览器中的账号，其他渠道不受影响。' +
      '常用：op="update_images" params {ids, favorite?, addTags?, tags?, name?}；op="delete_images" params {ids, keepFiles?}（文件移到回收站，先征得用户同意）；' +
      'op="save_prompt" params {text, title?, kind?: "video"}；op="save_settings" params {preferredProvider?, preferredVideoProvider?, imageModels?, allowFallback?, promptPolish?, outputDir?}（前两项是图片和视频的默认渠道，"auto" 恢复自动。imageModels 按渠道设置生图模型，如 {gemini: "Neon"}，值为 null 时跟随网页）；op="open" params {target: "studio"|"folder"|"image"|"player", id?}；op="update" 把本程序更新到新版本（只在用户要求更新时使用，完成后提醒用户重启客户端）。\n' +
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
 * (Otherwise the keeper closes it after BROWSER_IDLE_MS.) Bounded so the client never waits long.
 */
async function shutdown(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down: ${reason}`);
  const work = closeSharedSessions().then(() => Promise.all(browsersUsedHere().map(async (id) => {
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
