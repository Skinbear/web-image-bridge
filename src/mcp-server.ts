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
import { heldLocks } from './browser/queue.js';
import { closeSharedSession, resolveBrowser, sharedBrowserUsedHere } from './browser/session.js';
import { describeError, formatErrorReport } from './errors.js';
import { PROJECT_ROOT, type ProviderName } from './providers/base.js';
import { PROVIDERS } from './providers/index.js';
import { PROVIDER_CHOICES } from './providers/router.js';
import { authReport, generate, makePreview, normalizeOptions } from './runner.js';
import { defaultOutputDir, imageSize } from './utils/image.js';
import { polishSetting } from './utils/settings.js';

const log = createLogger('mcp');

function readVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf-8').replace(/^\uFEFF/, '')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const VERSION = readVersion();

// The user's choice in the setup menu; read once, so a change applies after the client restarts.
const POLISH = polishSetting();
const POLISH_NOTE =
  POLISH === undefined
    ? ''
    : POLISH
      ? '用户已开启提示词润色：简短的提示词会先由网页模型扩写再出图；如果你已经自己扩写过，传 polish_prompt=false。'
      : '用户已关闭提示词润色：把用户的原话作为 prompt，不要改写（用户当面要求润色时除外）。';

const INSTRUCTIONS =
  'web-image-bridge 通过用户本机已登录的 Gemini / ChatGPT 网页订阅生图，图片保存在本地。' +
  '用 generate_web_image 生成或修改图片（每次 30 秒～4 分钟，不要重复调用同一请求），返回本地绝对路径；' +
  '默认自动路由：不要传 provider，除非用户点名平台（优先 ChatGPT，未登录或额度用完时自动切换到另一个平台）。' +
  POLISH_NOTE +
  '结果带 fallbackReason 时告诉用户已自动切换。用 check_web_image_auth 检查登录状态。' +
  '遇到 [ALL_QUOTAS_EXCEEDED] 时停止重试并转告两个平台的额度状态；遇到 [AUTH_REQUIRED]、[ALL_AUTH_REQUIRED]、' +
  '[CAPTCHA_REQUIRED] 或 [ALL_PROVIDERS_UNAVAILABLE] 时停止重试，把错误中的 login 命令原样交给用户在终端执行，绝不索要密码。';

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
      '各平台状态（logged_in / logged_out / captcha_required / unknown），以及未登录时可直接在终端执行的修复命令。约 5–15 秒。\n' +
      'Check login state of the Gemini and ChatGPT web apps in the local browser profile. Returns the detected browser, profile path, ' +
      'per-provider status and, when needed, a ready-to-run terminal command to fix it.',
    inputSchema: {
      provider: z.enum(['gemini', 'chatgpt', 'all']).optional().describe('要检查的平台，默认 "all" / provider to check, default "all"'),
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

server.registerTool(
  'generate_web_image',
  {
    title: '网页生图 Gemini / ChatGPT (generate image via web app)',
    description:
      '用用户已订阅并登录的 Gemini（gemini.google.com/image）或 ChatGPT（chatgpt.com/images）网页版生成或修改图片，原图保存到本地。' +
      '默认自动路由（provider 省略或 "auto"）：优先 ChatGPT；只登录了一个账号时自动用那个账号；当前平台额度用完、未登录或出现人机验证时，' +
      '自动切换到另一个平台重新生成。只有用户明确点名平台时才传 provider。全程后台运行，不弹出窗口。' +
      POLISH_NOTE +
      '返回 JSON：provider / actualProvider（实际出图平台）、attemptedProviders、fallbackReason（发生切换时的原因）、savedFiles（绝对路径）、' +
      'durationMs、notes、images（宽高与字节数）。耗时 30 秒～4 分钟，不要重复调用。' +
      '修改已有图片时把本地绝对路径放进 reference_images。同一平台的请求自动排队，不同平台可并行。默认不返回图片数据，' +
      'return_preview=true 时附带一张 ≤512px 的 JPEG 缩略图。\n' +
      "Generate or edit images with the user's subscribed Gemini / ChatGPT web app in their logged-in local browser. Omit provider: " +
      'auto routing prefers ChatGPT, uses whichever account is signed in, and switches platform when quota runs out. Saves originals ' +
      'to disk and returns JSON with absolute paths. Takes 30 s – 4 min. Pass reference_images (absolute paths) to edit or use references.',
    inputSchema: {
      provider: z
        .enum(PROVIDER_CHOICES)
        .default('auto')
        .describe('生图平台，默认 "auto"（自动选择与切换）；仅当用户点名时传 "chatgpt" 或 "gemini" / platform, default "auto"'),
      allow_fallback: z
        .boolean()
        .default(true)
        .describe('首选平台未登录 / 额度用完 / 需要人机验证时，是否自动换另一个平台，默认 true；用户要求只用某平台时传 false / allow switching platform'),
      prompt: z.string().min(1).max(8000).describe('生图或改图提示词（任意语言）/ image description or edit instruction'),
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
        .describe('参考图本地绝对路径数组（改图 / 图生图）/ absolute paths of local reference images'),
      aspect_ratio: z
        .string()
        .regex(/^\d{1,2}:\d{1,2}$/, { message: 'aspect_ratio 格式应为 "16:9" 这样的 W:H' })
        .optional()
        .describe('画面比例，如 "1:1"、"16:9"、"9:16"、"4:3" / aspect ratio'),
      mode: z
        .string()
        .max(40)
        .optional()
        .describe('模式：ChatGPT 为 "instant" | "thinking"；Gemini 为模型菜单里的选项文字 / model mode'),
      timeout_ms: z.number().int().min(30_000).max(900_000).optional().describe('超时毫秒数，默认 240000 / timeout in ms, default 240000'),
      polish_prompt: z
        .boolean()
        .optional()
        .describe('是否让网页模型先扩写提示词再出图；省略则按用户保存的设置，提示词已经写得很完整时传 false / let the web app expand the prompt'),
      return_preview: z.boolean().optional().describe('附带第一张图的 ≤512px JPEG 缩略图，默认 false / include a small preview image'),
    },
    outputSchema: {
      provider: z.enum(['gemini', 'chatgpt']),
      actualProvider: z.enum(['gemini', 'chatgpt']),
      attemptedProviders: z.array(z.enum(['gemini', 'chatgpt'])),
      fallbackReason: z.string().optional(),
      savedFiles: z.array(z.string()),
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
      const missing = (args.reference_images ?? []).filter((f) => !fs.existsSync(f) || !fs.statSync(f).isFile());
      if (missing.length) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: formatErrorReport({
                code: 'INVALID_INPUT',
                reason: '参考图文件不存在或不是文件。',
                recovery: [`确认这些路径存在且是图片文件后重试：${missing.join('；')}`],
              }),
            },
          ],
        };
      }
      const opts = normalizeOptions({
        prompt: args.prompt.trim(),
        outputDir: args.output_dir,
        filename: args.filename,
        referenceImages: args.reference_images,
        aspectRatio: args.aspect_ratio,
        mode: args.mode,
        timeoutMs: args.timeout_ms,
        polish: args.polish_prompt,
      });
      const result = await generate({ provider: args.provider, allowFallback: args.allow_fallback }, opts, { onProgress }, { shared: true });
      const images = result.savedFiles.map((f) => {
        const buf = fs.readFileSync(f);
        const size = imageSize(buf);
        return { path: f, width: size?.width ?? null, height: size?.height ?? null, bytes: buf.length };
      });
      const payload = {
        provider: result.provider,
        actualProvider: result.actualProvider,
        attemptedProviders: result.attemptedProviders,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        savedFiles: result.savedFiles,
        durationMs: result.durationMs,
        ...(result.notes ? { notes: result.notes } : {}),
        images,
      };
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
      log.error('generate_web_image failed', e);
      return { isError: true, content: [{ type: 'text' as const, text: formatErrorReport(describeError(e, args.provider === 'auto' ? undefined : args.provider)) }] };
    }
  },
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
    const target = resolveBrowser();
    const othersBusy = heldLocks().filter((l) => l.pid !== process.pid);
    if (!target.cdpUrl && sharedBrowserUsedHere() && othersBusy.length === 0) {
      await stopSharedBrowser(target.id).catch(() => undefined);
      log.info('shared browser closed');
    }
  })();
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
