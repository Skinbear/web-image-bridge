/**
 * Turns any failure into a short Chinese explanation + concrete recovery commands + debug dir.
 * Shared by the MCP server (tool error text) and the CLI (stderr). No stack traces.
 */
import path from 'node:path';
import { PROJECT_ROOT } from './providers/config.js';
import { PROVIDER_LABEL, ProviderError, PROVIDERS } from './providers/types.js';
import { clockZh, makersZh, namesZh, RouteError, type FailedAttempt } from './providers/router.js';
import { APP_HOME } from './utils/logger.js';
import { InvalidInputError } from './utils/input.js';

export interface ErrorReport {
  code: string;
  /** One-sentence Chinese reason. */
  reason: string;
  /** One line per platform, when more than one was tried. */
  platforms?: string[];
  /** What to do, in order; command lines are runnable in PowerShell / cmd as-is. */
  recovery: string[];
  debugDir?: string;
  /** First line of the original (English) message, for maintainers. */
  detail?: string;
}

/** `node <abs path>\dist\cli.js <args>` — absolute, so it works from any directory. */
export function cliCommand(args: string): string {
  const cli = path.join(PROJECT_ROOT, 'dist', 'cli.js');
  return `node ${/\s/.test(cli) ? `"${cli}"` : cli} ${args}`;
}

/** After an update. Claude Desktop goes on running when its window is closed. */
export const RESTART_CLIENT = '完全退出这个客户端再打开（Claude 要从右下角托盘图标退出，只关窗口不行）';

const LOGS_DIR = path.join(APP_HOME, 'logs');

const PROVIDER_FIRST = new RegExp(`^(${PROVIDERS.join('|')})\\b`);

function providerOf(e: unknown, fallback?: string): string {
  const m = e instanceof Error ? PROVIDER_FIRST.exec(e.message) : null;
  return m?.[1] ?? fallback ?? 'gemini';
}

/** What the task makes: a noun, "make it", and a longer time than it has by default. */
const WORDS = {
  image: { thing: '图片', make: '生图', command: 'gen -P', timeout: 360_000 },
  video: { thing: '视频', make: '生成视频', command: 'video -P', timeout: 1_800_000 },
};

const VISIBILITY_TIP = (p: string, make = '生图') =>
  `若登录后仍反复出现：设置环境变量 ${p.toUpperCase()}_VISIBILITY=offscreen（只让该平台改用屏幕外窗口），再重新${make}。`;

/** Videos never change their channel by themselves (router.ts), so the user hears who else makes them. */
function otherVideoChannels(p: string): string[] {
  const others = makersZh('video', p);
  return others ? [`视频不会自动换渠道，也可以指定用 ${others} 生成。`] : [];
}

function platformLine(a: FailedAttempt): string {
  const who = PROVIDER_LABEL[a.provider];
  const now = Date.now();
  switch (a.code) {
    case 'QUOTA_EXCEEDED': {
      const facts = [`${clockZh(a.at, now)} 实测`, a.retryHint ? `页面提示${a.retryHint}恢复` : '页面未给出恢复时间'];
      if (a.previous) facts.push(`上次耗尽 ${clockZh(Date.parse(a.previous.exceededAt), now)}`);
      return `${who}：额度已耗尽（${facts.join('；')}）`;
    }
    case 'AUTH_REQUIRED':
      return `${who}：未登录或登录已失效`;
    case 'RESTART_REQUIRED':
      return `${who}：读不到登录，生图工具更新后这个客户端还没有重启`;
    case 'CAPTCHA_REQUIRED':
      return `${who}：出现人机验证，需要手动完成`;
    default:
      return `${who}：${describeError(a.error, a.provider).reason}`;
  }
}

function platformFix(a: FailedAttempt): string[] {
  const who = PROVIDER_LABEL[a.provider];
  const login = cliCommand(`login -P ${a.provider}`);
  if (a.code === 'AUTH_REQUIRED') return [`登录 ${who}：在终端运行 ${login} ，在弹出的窗口中手动登录后关闭窗口，再重新生图。`];
  if (a.code === 'RESTART_REQUIRED') return [`${RESTART_CLIENT}，再重新生图。`];
  if (a.code === 'CAPTCHA_REQUIRED') return [`${who} 人机验证：在终端运行 ${login} ，在窗口中手动完成验证后关闭窗口。`, VISIBILITY_TIP(a.provider)];
  if (a.code === 'QUOTA_EXCEEDED') return [`${who}：等额度恢复后再试${a.retryHint ? `（${a.retryHint}）` : ''}，不要连续重试。`];
  return [];
}

/** Several platforms failed. */
function describeRouteError(e: RouteError): ErrorReport {
  const platforms = e.attempts.map(platformLine);
  const debugDir = e.attempts.map((a) => (a.error instanceof ProviderError ? a.error.debugDir : undefined)).filter(Boolean).pop();
  const base = { platforms, debugDir, detail: e.message.slice(0, 200) };
  const names = namesZh(e.attempts.map((a) => PROVIDER_LABEL[a.provider]));
  const fixes = e.attempts.flatMap(platformFix);
  switch (e.code) {
    case 'ALL_QUOTAS_EXCEEDED': {
      const hints = e.attempts.map((a) => `${PROVIDER_LABEL[a.provider]}：${a.retryHint ? `${a.retryHint}恢复` : '页面未给出恢复时间'}`);
      return {
        ...base,
        code: e.code,
        reason: `${names} 当前均已达到生图额度上限，请稍后再试（${hints.join('；')}）。`,
        recovery: ['停止重试，等任一平台额度恢复后再重新生图（会自动选用可用的平台）。'],
      };
    }
    case 'ALL_AUTH_REQUIRED':
      return {
        ...base,
        code: e.code,
        reason: `${names} 均未登录或登录已失效，至少需要手动登录其中一个（不要重试生图）。`,
        recovery: [`依次登录全部平台：在终端运行 ${cliCommand('login')} ，每个平台会弹出自己的窗口，手动登录后关闭它就会打开下一个，不需要的直接关闭。完成后再重新生图。`, ...fixes],
      };
    case 'ALL_PROVIDERS_UNAVAILABLE':
      return { ...base, code: e.code, reason: `${names} 当前都无法生图，见各平台状态。`, recovery: [...new Set(fixes)] };
    case 'FALLBACK_FAILED': {
      // The last platform failed for a reason of its own: that is the error to act on.
      const last = describeError(e.cause, e.attempts.at(-1)?.provider);
      return { ...last, platforms, recovery: [...last.recovery, ...fixes] };
    }
  }
}

export function describeError(e: unknown, providerHint?: string): ErrorReport {
  if (e instanceof RouteError) return describeRouteError(e);
  const message = e instanceof Error ? e.message : String(e);
  const debugDir = (e instanceof ProviderError && e.debugDir) || /\(debug artifacts: ([^)]+)\)/.exec(message)?.[1];
  if (e instanceof InvalidInputError) {
    return { code: 'INVALID_INPUT', reason: message.replace(/\s*\(debug artifacts: [^)]+\)/, ''), recovery: e.recovery ?? ['修正输入后再试。'], ...(debugDir ? { debugDir } : {}) };
  }
  const detail = message.replace(/\s*\(debug artifacts: [^)]+\)/, '').split('\n')[0].slice(0, 200);
  const p = providerOf(e, providerHint);
  const login = cliCommand(`login -P ${p}`);
  const base = { debugDir, detail };

  if (e instanceof ProviderError) {
    const video = e.kind === 'video';
    const { thing, make, command, timeout } = WORDS[e.kind ?? 'image'];
    const inspect = cliCommand(`inspect -P ${p}${video ? ' --video' : ''}`);
    const elsewhere = video ? otherVideoChannels(p) : [];
    // Where a chat makes it, its own words say more than the code.
    const reply = e.reply ? `它的回复：「${e.reply}」` : '';
    switch (e.code) {
      case 'AUTH_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 未登录或登录已过期，需要你手动${p === 'muse' ? '' : '重新'}登录（不要重试${make}）。`,
          recovery: [`在终端运行：${login}`, `在弹出的浏览器窗口中手动登录，完成后关闭该窗口，再重新${make}。`, ...elsewhere],
        };
      case 'RESTART_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `生图工具已经更新，但这个客户端还在运行旧版本，读不到 ${p} 的登录（不要重试${make}）。`,
          recovery: [`${RESTART_CLIENT}，再重新${make}。`, `重启后仍然提示未登录时，再在终端运行：${login}`],
        };
      case 'CAPTCHA_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 页面出现了人机验证（captcha / Cloudflare），工具不会自动处理，需要你手动完成（不要重试${make}）。`,
          recovery: [`在终端运行：${login}`, `在弹出的浏览器窗口中完成验证（必要时重新登录），然后关闭该窗口，再重新${make}。`, VISIBILITY_TIP(p, make), ...elsewhere],
        };
      case 'QUOTA_EXCEEDED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 已达到${make}额度 / 次数上限${e.retryHint ? `（页面提示${e.retryHint}恢复）` : '（页面未给出恢复时间）'}，不要连续重试。`,
          recovery: ['等额度恢复后再试。', ...(video ? elsewhere : ['或允许自动切换到其他平台：CLI 去掉 --no-fallback，MCP 不传 allow_fallback=false。'])],
        };
      case 'PROMPT_NOT_FOUND':
        return {
          ...base,
          code: e.code,
          reason: `${p} 页面上找不到输入框：网站可能改版，或有弹窗挡住了页面。${e.reply ? `页面上写着：「${e.reply.slice(0, 160)}」` : ''}`,
          recovery: [
            '先重试一次。',
            `仍失败时用可见窗口查看：PowerShell 里运行 $env:SHOW_BROWSER="1"; ${cliCommand(`${command} ${p} -p "test"`)}`,
            `网站改版时运行 ${inspect} 并更新 config/selectors.json。`,
          ],
        };
      case 'PAGE_NOT_READY':
        return video ? {
          ...base,
          code: e.code,
          reason: `${p} 网页上没有出现生成视频的功能：网页没有加载完，或者这个账号还不能生成视频。提示词还没有发送。`,
          recovery: [
            '再试一次，不会重复生成。',
            ...(p === 'gemini' ? ['仍失败时在 Gemini 网页里看看有没有「制作视频」：按 Google 的说明，个人账号要开通 Google AI 会员并年满 18 岁。'] : []),
            ...elsewhere,
            `网站改版时运行 ${inspect} 并更新 config/selectors.json。`,
          ],
        } : {
          ...base,
          code: e.code,
          reason: `${p} 网页没有加载完，模型选择按钮一直没有出现。登录和所选模型不一定有问题。`,
          recovery: [
            '再试一次。',
            '仍失败时检查网络或代理，或把模型和推理强度改为「跟随网页」。',
            `网站改版时运行 ${inspect} 并更新 config/selectors.json。`,
          ],
        };
      case 'SUBMIT_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `提示词已输入，但 ${p} 没有接受提交。`,
          recovery: ['重试一次。', `仍失败时运行 ${inspect} 检查发送按钮选择器。`],
        };
      case 'UPLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `${video ? '参考文件' : '参考图'}没有传到 ${p}：网页没有加载好，或有确认弹窗挡住了上传。提示词还没有发送。`,
          recovery: [
            '再试一次，不会重复生成。',
            `仍失败时用可见窗口运行一次，看看有没有要手动确认的弹窗：PowerShell 里运行 $env:SHOW_BROWSER="1"; ${cliCommand(`${command} ${p} -p "test" -r <${video ? '参考文件' : '参考图'}路径>`)}`,
          ],
        };
      case 'TIMEOUT':
        return {
          ...base,
          code: e.code,
          reason: `等待 ${p} ${video ? '生成视频' : '出图'}超时。网站可能仍在生成。${reply}`,
          recovery: [`先检查输出目录和网页上是否已经${video ? '生成了视频' : '出图'}，再决定是否重试。`, `重试时可调大 timeout_ms（例如 ${timeout}）。`],
        };
      case 'REFUSED':
        return {
          ...base,
          code: e.code,
          reason: reply ? `${p} 没有按这条提示词生成${thing}。${reply}` : `${p} 拒绝了这条提示词（内容政策）。`,
          recovery: [
            '根据平台的提示调整内容，确认符合要求后再试。',
            // Seen with a harmless picture: refused as "a text AI", made on the second try.
            ...(video && p === 'gemini' ? [
              '内容没有问题时，Gemini 有时也会这样回答：过一会儿再试，或者换个说法，可能就会成功。',
              '用视频当参考时一直被拒，可能是所在地区还不支持，请改用图片或其他渠道。',
            ] : []),
          ],
        };
      case 'NO_IMAGES':
        return {
          ...base,
          code: e.code,
          reason: `${p} 已结束生成，但页面上没有找到${thing}。${reply}`,
          recovery: [`先检查网页对话记录和输出目录，确认没有生成${thing}后再决定是否重试。`],
        };
      case 'DOWNLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `检测到了 ${p} 生成的${thing}，但保存到本地失败。`,
          recovery: [`先检查输出目录里已经保存的${thing}。缺失的${thing}可从网页对话记录中手动下载，避免重复生成。`],
        };
    }
  }

  if (/shared browser is busy and did not close/i.test(message)) {
    return { ...base, code: 'BROWSER_BUSY', reason: '共享浏览器未能按时关闭。', recovery: ['请检查后台浏览器是否仍在运行，等待它退出后再试。'] };
  }
  if (/shared browser is busy/i.test(message)) {
    return { ...base, code: 'BROWSER_BUSY', reason: '共享浏览器中仍有任务在运行。', recovery: ['等待任务结束后再试，避免中断正在生成的图片。'] };
  }
  if (/Unsupported BROWSER_CHANNEL/i.test(message)) {
    return { ...base, code: 'INVALID_INPUT', reason: '无法识别指定的浏览器渠道。', recovery: ['将 BROWSER_CHANNEL 设置为 msedge、chrome 或 brave。其他版本请用 BROWSER_PATH 指向可执行文件。'] };
  }
  if (/BROWSER_CDP_URL is set/i.test(message)) {
    return { ...base, code: 'INVALID_INPUT', reason: '已设置 BROWSER_CDP_URL，请直接在指定的浏览器中登录。', recovery: ['如要使用独立的浏览器资料，请先取消该环境变量再运行登录命令。'] };
  }
  if (/exited right after start|probably open in another window|Timed out waiting for lock: browser-.*\.launch\.lock/i.test(message)) {
    return {
      ...base,
      code: 'BROWSER_BUSY',
      reason: '浏览器 Profile 正被另一个窗口（通常是 login 登录窗口）占用，无法启动共享浏览器。',
      recovery: ['关闭 web-image-bridge 的登录窗口后重试。', `仍失败时运行 ${cliCommand('stop')}，再重试。`],
    };
  }
  if (/Cannot find the executable|BROWSER_PATH|No supported browser|not find .*browser/i.test(message)) {
    return {
      ...base,
      code: 'BROWSER_NOT_FOUND',
      reason: '没有找到可用的 Edge / Chrome / Brave 浏览器。',
      recovery: ['安装 Edge 或 Chrome，或用环境变量 BROWSER_PATH 指向浏览器 exe。', `运行 ${cliCommand('status')} 查看检测结果。`],
    };
  }
  return {
    ...base,
    code: 'INTERNAL_ERROR',
    reason: '运行出错（浏览器连接、页面崩溃或未预期的异常）。',
    recovery: ['重试一次。', `仍失败时运行 ${cliCommand('status --check')}，并查看日志目录 ${LOGS_DIR}`],
  };
}

export function formatErrorReport(r: ErrorReport): string {
  const lines = [`[${r.code}] ${r.reason}`];
  if (r.platforms?.length) lines.push('各平台状态：', ...r.platforms.map((s) => `  - ${s}`));
  lines.push('恢复方法：', ...r.recovery.map((s, i) => `  ${i + 1}. ${s}`));
  if (r.debugDir) lines.push(`调试目录：${r.debugDir}`);
  if (r.detail) lines.push(`原始信息：${r.detail}`);
  return lines.join('\n');
}
