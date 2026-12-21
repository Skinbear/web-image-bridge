/**
 * Turns any failure into a short Chinese explanation + concrete recovery commands + debug dir.
 * Shared by the MCP server (tool error text) and the CLI (stderr). No stack traces.
 */
import path from 'node:path';
import { PROJECT_ROOT, ProviderError } from './providers/base.js';
import { clockZh, PROVIDER_LABEL, RouteError, type FailedAttempt } from './providers/router.js';
import { APP_HOME } from './utils/logger.js';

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

const LOGS_DIR = path.join(APP_HOME, 'logs');

function providerOf(e: unknown, fallback?: string): string {
  const m = e instanceof Error ? /^(gemini|chatgpt)\b/.exec(e.message) : null;
  return m?.[1] ?? fallback ?? 'gemini';
}

const VISIBILITY_TIP = (p: string) =>
  `若登录后仍反复出现：设置环境变量 ${p.toUpperCase()}_VISIBILITY=offscreen（只让该平台改用屏幕外窗口），再重新生图。`;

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
  if (a.code === 'CAPTCHA_REQUIRED') return [`${who} 人机验证：在终端运行 ${login} ，在窗口中手动完成验证后关闭窗口。`, VISIBILITY_TIP(a.provider)];
  if (a.code === 'QUOTA_EXCEEDED') return [`${who}：等额度恢复后再试${a.retryHint ? `（${a.retryHint}）` : ''}，不要连续重试。`];
  return [];
}

/** Several platforms failed. */
function describeRouteError(e: RouteError): ErrorReport {
  const platforms = e.attempts.map(platformLine);
  const debugDir = e.attempts.map((a) => (a.error instanceof ProviderError ? a.error.debugDir : undefined)).filter(Boolean).pop();
  const base = { platforms, debugDir, detail: e.message.slice(0, 200) };
  const names = e.attempts.map((a) => PROVIDER_LABEL[a.provider]).join(' 与 ');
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
        recovery: [`一次登录全部平台：在终端运行 ${cliCommand('login')} ，在弹出的窗口中手动登录后关闭窗口，再重新生图。`, ...fixes],
      };
    case 'ALL_PROVIDERS_UNAVAILABLE':
      return { ...base, code: e.code, reason: `${names} 当前都无法生图，原因各不相同（见各平台状态）。`, recovery: fixes };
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
  const detail = message.replace(/\s*\(debug artifacts: [^)]+\)/, '').split('\n')[0].slice(0, 200);
  const p = providerOf(e, providerHint);
  const login = cliCommand(`login -P ${p}`);
  const base = { debugDir, detail };

  if (e instanceof ProviderError) {
    switch (e.code) {
      case 'AUTH_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 未登录或登录已过期，需要你手动重新登录（不要重试生图）。`,
          recovery: [`在终端运行：${login}`, '在弹出的浏览器窗口中手动登录，完成后关闭该窗口，再重新生图。'],
        };
      case 'CAPTCHA_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 页面出现了人机验证（captcha / Cloudflare），工具不会自动处理，需要你手动完成（不要重试生图）。`,
          recovery: [`在终端运行：${login}`, '在弹出的浏览器窗口中完成验证（必要时重新登录），然后关闭该窗口，再重新生图。', VISIBILITY_TIP(p)],
        };
      case 'QUOTA_EXCEEDED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 已达到生图额度 / 次数上限${e.retryHint ? `（页面提示${e.retryHint}恢复）` : '（页面未给出恢复时间）'}，不要连续重试。`,
          recovery: ['等额度恢复后再试。', '或允许自动切换到另一个平台：CLI 去掉 --no-fallback，MCP 不传 allow_fallback=false。'],
        };
      case 'PROMPT_NOT_FOUND':
        return {
          ...base,
          code: e.code,
          reason: `${p} 页面上找不到输入框：网站可能改版，或有弹窗挡住了页面。`,
          recovery: [
            '先重试一次。',
            `仍失败时用可见窗口查看：PowerShell 里运行 $env:SHOW_BROWSER="1"; ${cliCommand(`gen -P ${p} -p "test"`)}`,
            `网站改版时运行 ${cliCommand(`inspect -P ${p}`)} 并更新 config/selectors.json。`,
          ],
        };
      case 'SUBMIT_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `提示词已输入，但 ${p} 没有接受提交。`,
          recovery: ['重试一次。', `仍失败时运行 ${cliCommand(`inspect -P ${p}`)} 检查发送按钮选择器。`],
        };
      case 'UPLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `参考图上传到 ${p} 失败，或有确认弹窗挡住了上传。`,
          recovery: [
            `用可见窗口运行一次并手动确认弹窗：PowerShell 里运行 $env:SHOW_BROWSER="1"; ${cliCommand(`gen -P ${p} -p "test" -r <参考图路径>`)}`,
          ],
        };
      case 'TIMEOUT':
        return {
          ...base,
          code: e.code,
          reason: `等待 ${p} 出图超时。网站可能仍在生成。`,
          recovery: ['先检查输出目录和网页上是否已经出图，再决定是否重试。', '重试时可调大 timeout_ms（例如 360000）。'],
        };
      case 'REFUSED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 拒绝了这条提示词（内容政策）。`,
          recovery: ['改写提示词后再试，或换另一个平台；不要试图绕过平台政策。'],
        };
      case 'NO_IMAGES':
        return {
          ...base,
          code: e.code,
          reason: `${p} 已结束生成，但页面上没有找到图片。`,
          recovery: ['重试一次，或换用另一个平台。'],
        };
      case 'DOWNLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `检测到了 ${p} 生成的图片，但保存到本地失败。`,
          recovery: ['重试一次；图片也可以在网页的对话记录里手动下载。'],
        };
    }
  }

  if (/Reference image not found/i.test(message)) {
    return { ...base, code: 'INVALID_INPUT', reason: '参考图文件不存在或不可读。', recovery: ['检查 reference_images 是否为存在的本地绝对路径。'] };
  }
  if (/exited right after start|probably open in another window/i.test(message)) {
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
