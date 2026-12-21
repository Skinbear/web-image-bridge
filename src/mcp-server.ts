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
import { z } from 'zod';
import { stopSharedBrowser } from './browser/broker.js';
import { closeSharedSession, resolveBrowser, sharedBrowserUsedHere } from './browser/session.js';
import { describeError, formatErrorReport } from './errors.js';
import { PROJECT_ROOT } from './providers/config.js';
import { PROVIDERS, type ProviderName } from './providers/types.js';
import { readJson } from './utils/json.js';
import { PROVIDER_CHOICES } from './providers/router.js';
import { authReport, generate, makePreview } from './runner.js';
import { callStudio, StudioError, studioImage } from './studio/client.js';
import { READ_OPS, WRITE_OPS, type OpName, type Ops } from './studio/types.js';
import { ASPECT_RATIO } from './utils/input.js';
import { defaultOutputDir, promptRule, SETTINGS_FILE } from './utils/settings.js';

const log = createLogger('mcp');

function readVersion(): string {
  try {
    return (readJson(path.join(PROJECT_ROOT, 'package.json')) as { version: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const VERSION = readVersion();

const INSTRUCTIONS =
  'web-image-bridge 通过用户本机已登录的 Gemini / ChatGPT 网页订阅生图，图片保存在本地。' +
  '用 generate_web_image 生成或修改图片（每次 30 秒～4 分钟，不要重复调用同一请求），返回本地绝对路径；' +
  '除非用户点名平台，否则省略 provider。按用户配置选择平台，默认先用 ChatGPT。未登录、额度耗尽或需要人机验证时自动切换。' +
  // Not the setting itself: a client reads this text once, but the tool descriptions again after a change.
  'prompt 怎么写，按 generate_web_image 说明里「提示词润色」的状态来。每次都按用户这次的话重新画，不要沿用以前的提示词或图片，用户要求时除外。' +
  '客户端能显示本地图片时，把结果里的 markdown 原样放进回复，不要自己拼图片路径。' +
  '结果带 fallbackReason 时告诉用户已自动切换。用 check_web_image_auth 检查登录状态。' +
  '遇到 [ALL_QUOTAS_EXCEEDED] 时停止重试并转告两个平台的额度状态；遇到 [AUTH_REQUIRED]、[ALL_AUTH_REQUIRED]、' +
  '[CAPTCHA_REQUIRED] 或 [ALL_PROVIDERS_UNAVAILABLE] 时停止重试，把错误中的 login 命令原样交给用户在终端执行，绝不索要密码。' +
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
    title: '检查 Gemini / ChatGPT 网页登录状态 (check web login)',
    description:
      '检查本机浏览器 Profile 中 Gemini 与 ChatGPT 网页版的登录状态，返回自动检测到的浏览器（Edge / Chrome / Brave）、Profile 路径、' +
      '各平台状态（logged_in / logged_out / captcha_required / unknown），以及未登录时可直接在终端执行的修复命令。专用浏览器尚未连接 Gemini 时返回 logged_out，不会沿用 ChatGPT 的 Google 登录。约 5–15 秒。\n' +
      'Check login state of the Gemini and ChatGPT web apps in the local browser profile. Returns the detected browser, profile path, ' +
      'per-provider status and, when needed, a ready-to-run terminal command to fix it.',
    inputSchema: {
      provider: z.enum([...PROVIDERS, 'all'] as const).optional().describe('要检查的平台，默认 "all" / provider to check, default "all"'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ provider }) => {
    try {
      const list: ProviderName[] = !provider || provider === 'all' ? [...PROVIDERS] : [provider];
      const report = await authReport(list, { shared: true });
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

const generateDescription = () =>
  '用用户已订阅并登录的 Gemini（gemini.google.com/image）或 ChatGPT（chatgpt.com/images）网页版生成或修改图片，原图保存到本地。' +
  '省略 provider 或传 "auto" 时，按配置选择平台，默认先用 ChatGPT。当前平台额度用完、未登录或出现人机验证时，' +
  '自动切换到另一个平台。只有用户明确点名平台时才传 provider。默认后台运行。' +
  promptRule() +
  '返回 JSON：markdown（要在回复里显示图片时原样粘贴，不要改动里面的路径）、provider / actualProvider（实际出图平台）、attemptedProviders、fallbackReason（发生切换时的原因）、savedFiles（绝对路径）、' +
  'durationMs、notes、images（宽高与字节数）。耗时 30 秒～4 分钟，不要重复调用。' +
  '修改已有图片时把本地绝对路径放进 reference_images。同一平台的请求自动排队，不同平台可并行。默认不返回图片数据，' +
  'return_preview=true 时附带一张 ≤512px 的 JPEG 缩略图。\n' +
  "Generate or edit images with the user's subscribed Gemini / ChatGPT web app in their logged-in local browser. Omit provider: " +
  'auto routing follows the configured order (ChatGPT first by default) and switches when quota runs out, login or verification is needed. Saves images ' +
  'to disk and returns JSON with absolute paths and ready-made markdown. Takes 30 s – 4 min. Pass reference_images (absolute paths) to edit or use references.';

const generateTool = server.registerTool(
  'generate_web_image',
  {
    title: '网页生图 Gemini / ChatGPT (generate image via web app)',
    description: generateDescription(),
    inputSchema: {
      provider: z
        .enum(PROVIDER_CHOICES)
        .default('auto')
        .describe('生图平台，默认 "auto"（自动选择与切换）；仅当用户点名时传 "chatgpt" 或 "gemini" / platform, default "auto"'),
      allow_fallback: z
        .boolean()
        .optional()
        .describe('首选平台未登录 / 额度用完 / 需要人机验证时，是否自动换另一个平台；省略则按用户设置（默认允许），用户要求只用某平台时传 false / allow switching platform'),
      prompt: z.string().trim().min(1).max(8000).describe('生图或改图提示词（任意语言），会原样发给网页。润色开启时填你扩写好的画面描述；关闭时填用户这次的原话，一字不改 / sent as it is: your expanded description while polishing is on, the user\'s exact words while it is off'),
      output_dir: absPath('output_dir').optional().describe(`保存目录（绝对路径），默认 ${defaultOutputDir()} / absolute output directory`),
      filename: z
        .string()
        .min(1)
        .max(120)
        .refine((s) => !/[\\/]/.test(s), { message: 'filename 不能包含路径分隔符 / no path separators' })
        .optional()
        .describe('文件名（不含后缀；带 .png/.jpg 也会自动按实际格式替换），多图自动加 _2、_3 / base file name'),
      reference_images: z
        .array(absPath('reference_images 中的路径'))
        .max(10)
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
        .describe('模式：ChatGPT 为 "instant" | "thinking"；Gemini 为模型菜单里的选项文字 / model mode'),
      timeout_ms: z.number().int().min(30_000).max(900_000).optional().describe('超时毫秒数，省略则按用户设置（默认 240000）/ timeout in ms, default 240000'),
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
    const progressToken = extra._meta?.progressToken;
    let step = 0;
    const onProgress = (message: string) => {
      if (progressToken === undefined) return;
      extra
        .sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++step, message } })
        .catch(() => undefined);
    };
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
      const result = await generate({ provider: args.provider, allowFallback: args.allow_fallback }, opts, { onProgress }, { shared: true });
      const payload = { ...result };
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: JSON.stringify(payload, null, 2) },
      ];
      if (args.return_preview && result.savedFiles[0]) {
        const preview = await makePreview(result.savedFiles[0], 512, { shared: true }).catch((e) => {
          log.warn('preview failed', e);
          return null;
        });
        if (preview) content.push({ type: 'image', ...preview });
      }
      return { content, structuredContent: payload };
    } catch (e) {
      const report = describeError(e, args.provider === 'auto' ? undefined : args.provider);
      if (report.code !== 'INVALID_INPUT') log.error('generate_web_image failed', e);
      return { isError: true, content: [{ type: 'text' as const, text: formatErrorReport(report) }] };
    }
  },
);

// The user may change the setting at any time, in the studio too: clients then fetch the description again.
fs.watchFile(SETTINGS_FILE, { interval: 2000, persistent: false }, () => {
  const description = generateDescription();
  if (description !== generateTool.description) generateTool.update({ description });
});

// ---------------------------------------------------------------------------
// studio: image library, jobs, channels and settings. The studio page in Claude works through
// these two tools (a page gets only tools the model can see, too).
// ---------------------------------------------------------------------------

const params = z.record(z.string(), z.unknown()).optional();

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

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
      '读取用户本机的「生图工作室」，主要供工作室页面使用。对话中可用 op="list_images" 在素材库里找图：params {query?, filter?: "all"|"generated"|"imported"|"favorite", ' +
      'provider?, tag?, sort?: "newest"|"oldest", offset?, limit?}，返回的 path 可直接用作 generate_web_image 的 reference_images。' +
      'op="images" 返回图片本身：params {ids, size?: "thumb"|"view"}，只在需要看图时用。op="state" 返回任务、渠道、设置和收藏的提示词；op="check_login" 在后台重新检查登录状态。' +
      'op="list_models" 接受 params {provider: "chatgpt"|"gemini"}，读取该账号网页生图菜单中的模型。op="check_update" 到 GitHub 查看本程序有没有新版本。\n' +
      "Read the user's local image studio (library, jobs, channels, settings). In chat, use list_images to find images by keyword.",
    inputSchema: { op: z.enum([...READ_OPS, 'images']), params },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ op, params = {} }) => {
    if (op !== 'images') return studioReply(op, () => callStudio(op, params as Ops[typeof op][0]));
    const { ids, size, encoding } = IMAGES.parse(params);
    const images = await Promise.all(ids.map((id) => studioImage(id, size)));
    if (encoding === 'base64') {
      return studioReply(op, async () => Object.fromEntries(ids.map((id, i) => [id, images[i] && `data:${images[i].mimeType};base64,${images[i].data}`])));
    }
    const { content } = await studioReply(op, async () => ({ ids: ids.filter((_, i) => images[i]) }));
    return { content: [...content, ...images.filter((i) => i !== null).map((i) => ({ type: 'image' as const, ...i }))] };
  },
);

server.registerTool(
  'update_web_image_studio',
  {
    title: '操作生图工作室 (change the image studio)',
    description:
      '在用户本机的「生图工作室」里执行操作，主要供工作室页面使用。对话中生图请用 generate_web_image。' +
      '工作台的 generate 接受 count (1–4)、mode (网页模型名称)、reasoning (low/medium/high，ChatGPT 另有 instant/max)。' +
      '仅在用户明确要求退出指定渠道时，使用 op="logout" 和 params {provider: "chatgpt"|"gemini"} 退出专用浏览器中的对应账号。退出 Gemini 会退出该专用浏览器里的 Google 账号。' +
      '常用：op="update_images" params {ids, favorite?, addTags?, tags?, name?}；op="delete_images" params {ids, keepFiles?}（文件移到回收站，先征得用户同意）；' +
      'op="save_prompt" params {text, title?}；op="save_settings" params {preferredProvider?, allowFallback?, promptPolish?, outputDir?}；op="open" params {target: "studio"|"folder"|"image", id?}；op="update" 把本程序更新到新版本（只在用户要求更新时使用，完成后提醒用户重启客户端）。\n' +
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
 * Close our tabs and disconnect. If this server used the shared browser and no other process
 * is running a task, close the browser too, so a restarted client finds no leftover Edge.
 * (Otherwise the keeper closes it after BROWSER_IDLE_MS.) Bounded so the client never waits long.
 */
async function shutdown(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down: ${reason}`);
  const work = (async () => {
    await closeSharedSession().catch(() => undefined);
    if (!sharedBrowserUsedHere()) return;
    const target = resolveBrowser();
    // The broker rechecks other processes under its launch lock.
    if (!target.cdpUrl && await stopSharedBrowser(target.id)) log.info('shared browser closed');
  })().catch((e) => log.warn('leaving browser shutdown to the keeper', e));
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
