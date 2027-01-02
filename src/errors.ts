/**
 * Turns any failure into a short Chinese explanation + concrete recovery commands + debug dir.
 * Shared by the MCP server (tool error text) and the CLI (stderr). No stack traces.
 */
import path from 'node:path';
import { PROJECT_ROOT } from './providers/config.js';
import { FLOW_PAUSE_MINUTES, isProviderName, PROVIDER_LABEL, ProviderError, PROVIDERS, type Charged, type MediaKind } from './providers/types.js';
import { clockZh, freeMakersZh, namesZh, RouteError, takesCredits, type FailedAttempt } from './providers/router.js';
import { flowPause } from './providers/flow-pause.js';
import { APP_HOME } from './utils/logger.js';
import { InvalidInputError } from './utils/input.js';

export interface ErrorReport {
  code: string;
  /** One-sentence Chinese reason. */
  reason: string;
  /** Whether the task has cost credits, where that is possible. */
  charged?: Charged;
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

/** When new requests may go to Flow again. A login check cannot tell whether Google will accept them. */
export function flowRecovery(): string[] {
  const pause = flowPause.current;
  if (!pause) return ['本机的暂停已经结束，可以提交新任务。旧任务不会重发。'];
  if (!pause.resumesAt) {
    return [
      '本机的暂停记录已损坏，不会自动恢复。请手动打开 Flow，确认网页已恢复正常。',
      '确认后，在生图工作室的「设置 → 渠道管理 → Flow」点「恢复提交」。只允许新任务，旧任务不会重发。',
      `也可以由用户在终端运行 ${cliCommand('flow-resume')} 解除本机暂停。`,
    ];
  }
  return [
    `本机暂停 ${FLOW_PAUSE_MINUTES} 分钟后自动恢复，不用操作。恢复后可以提交新任务，旧任务不会重发。`,
    '如果再次被拦下，请停用一段时间，检查 VPN、代理和可能修改网页的扩展，并手动打开 Flow 确认网页正常。',
  ];
}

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

const VISIBILITY_TIP = (p: string, again = '重新生图') =>
  `若登录后仍反复出现：设置环境变量 ${p.toUpperCase()}_VISIBILITY=offscreen（只让该平台改用屏幕外窗口），再${again}。`;

const CREDITS: Record<Charged, string> = {
  no: '没有扣除。',
  yes: '已经扣除，不要重新提交。',
  maybe: '可能已经扣除，不要重新提交。先到网页的项目里确认有没有生成。',
};
/** The site itself says that there is no video: support.google.com/flow/answer/16353333 (2026-12-26). */
const REFUNDED = '生成开始时已经扣除。按 Google 的说明，生成失败或被安全过滤时，会在 1 小时内自动退回。';
/** Its project does not hold it any more, and nobody was there when it failed (Look.missing). */
const PERHAPS_REFUNDED = '可能已经扣除。按 Google 的说明，生成失败时会在 1 小时内自动退回。';

/** A video that has been sent, and may still come (jobs/store.ts). */
const videoStatus = (jobId: string): string => cliCommand(`video-status --job ${jobId}`);
const comeBack = (jobId: string, projectUrl?: string): string[] => [
  `过一会儿取回这个视频：AI 客户端调用 get_media_task（job_id 填 ${jobId}），或在终端运行 ${videoStatus(jobId)} 。这样不会重新生成，也不会再扣积分。`,
  ...(projectUrl ? [`也可以打开网页上的项目查看：${projectUrl}`] : []),
];

/** What has become of a video that takes credits, after somebody has cancelled it. */
export const afterCancel = ({ charged, projectUrl }: { charged: Charged; projectUrl?: string }): string => (charged === 'no'
  ? '它还没有提交，没有扣除积分。'
  : `它已经提交，Flow 会继续生成，用掉的积分不会因为取消而退回。${projectUrl ? `做好后可以在网页的项目里查看：${projectUrl}` : ''}`);

/** Most videos never change their channel by themselves (router.ts), so the user hears who else makes them. */
function otherVideoChannels(p: string): string[] {
  const others = freeMakersZh(p);
  if (!others) return [];
  return [isProviderName(p) && takesCredits(p) ? `也可以指定用 ${others} 生成，不用积分。` : `视频不会自动换渠道，也可以指定用 ${others} 生成。`];
}

// support.google.com/flow/answer/16526234 (2026-12-26)
const PEAK_HOURS = '避开高峰时段再试，官方说明大约是 UTC 14 点到 17 点。';
const REGION = '检查代理的出口地区是否和平时一致，以及 Google 账号所属的国家或地区。';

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
    case 'PEAK_HOURS_RESTRICTED':
      return `${who}：高峰时段暂时不让这个账号使用`;
    case 'REGION_UNSUPPORTED':
      return `${who}：在你现在的地区不能用`;
    default:
      return `${who}：${describeError(a.error, a.provider).reason}`;
  }
}

function platformFix(a: FailedAttempt, kind: MediaKind): string[] {
  const who = PROVIDER_LABEL[a.provider];
  const login = cliCommand(`login -P ${a.provider}`);
  const again = `重新${WORDS[kind].make}`;
  if (a.code === 'AUTH_REQUIRED') return [`登录 ${who}：在终端运行 ${login} ，在弹出的窗口中手动登录后关闭窗口，再${again}。`];
  if (a.code === 'RESTART_REQUIRED') return [`${RESTART_CLIENT}，再${again}。`];
  if (a.code === 'CAPTCHA_REQUIRED') return [`${who} 人机验证：在终端运行 ${login} ，在窗口中手动完成验证后关闭窗口。`, VISIBILITY_TIP(a.provider, again)];
  if (a.code === 'QUOTA_EXCEEDED') return [`${who}：等额度恢复后再试${a.retryHint ? `（${a.retryHint}）` : ''}，不要连续重试。`];
  if (a.code === 'PEAK_HOURS_RESTRICTED') return [`${who}：${PEAK_HOURS}`];
  if (a.code === 'REGION_UNSUPPORTED') return [`${who}：${REGION}`];
  return [];
}

/** Several platforms failed. */
function describeRouteError(e: RouteError): ErrorReport {
  const platforms = e.attempts.map(platformLine);
  const debugDir = e.attempts.map((a) => (a.error instanceof ProviderError ? a.error.debugDir : undefined)).filter(Boolean).pop();
  const { make } = WORDS[e.kind];
  // A video only goes on to the next one when nothing has been paid.
  const base = { platforms, debugDir, detail: e.message.slice(0, 200), ...(e.kind === 'video' ? { charged: 'no' as const } : {}) };
  const names = namesZh(e.attempts.map((a) => PROVIDER_LABEL[a.provider]));
  const fixes = e.attempts.flatMap((a) => platformFix(a, e.kind));
  switch (e.code) {
    case 'ALL_QUOTAS_EXCEEDED': {
      const hints = e.attempts.map((a) => `${PROVIDER_LABEL[a.provider]}：${a.retryHint ? `${a.retryHint}恢复` : '页面未给出恢复时间'}`);
      return {
        ...base,
        code: e.code,
        reason: `${names} 当前均已达到${make}额度上限，请稍后再试（${hints.join('；')}）。`,
        recovery: [`停止重试，等任一平台额度恢复后再重新${make}（会自动选用可用的平台）。`],
      };
    }
    case 'ALL_AUTH_REQUIRED':
      return {
        ...base,
        code: e.code,
        reason: `${names} 均未登录或登录已失效，至少需要手动登录其中一个（不要重试${make}）。`,
        recovery: [`依次登录全部平台：在终端运行 ${cliCommand('login')} ，每个平台会弹出自己的窗口，手动登录后关闭它就会打开下一个，不需要的直接关闭。完成后再重新${make}。`, ...fixes],
      };
    case 'ALL_PROVIDERS_UNAVAILABLE':
      return { ...base, code: e.code, reason: `${names} 当前都无法${make}，见各平台状态。`, recovery: [...new Set(fixes)] };
    case 'FALLBACK_FAILED': {
      // The last platform failed for a reason of its own: that is the error to act on.
      const last = describeError(e.cause, e.attempts.at(-1)?.provider);
      const stopped = last.code === 'RECAPTCHA_UNUSUAL_ACTIVITY' || last.code === 'FLOW_PAUSED';
      return { charged: base.charged, ...last, platforms, recovery: stopped ? last.recovery : [...last.recovery, ...fixes] };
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
  // Whatever has gone wrong after a request was sent, its price has been paid.
  const { charged, jobId, projectUrl } = Object(e) as Partial<ProviderError>;
  const base = { debugDir, detail, ...(charged ? { charged } : {}) };

  if (e instanceof ProviderError) {
    const video = e.kind === 'video';
    const { thing, make, command, timeout } = WORDS[e.kind ?? 'image'];
    // Flow makes both on the page of a project.
    const inspect = cliCommand(`inspect -P ${p}${p === 'flow' ? ' --url "项目地址"' : video ? ' --video' : ''}`);
    const who = isProviderName(p) ? PROVIDER_LABEL[p] : p;
    // What has been sent is fetched, and never asked for again.
    const again = jobId ? `运行 ${videoStatus(jobId)} 取回这个视频` : `重新${make}`;
    const elsewhere = video && !jobId ? otherVideoChannels(p) : [];
    // Where a chat makes it, its own words say more than the code.
    const reply = e.reply ? (p === 'flow' ? `网页上写着：「${e.reply}」` : `它的回复：「${e.reply}」`) : '';
    switch (e.code) {
      case 'AUTH_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 未登录或登录已过期，需要你手动${p === 'muse' ? '' : '重新'}登录（不要重试${make}）。`,
          recovery: [`在终端运行：${login}`, `在弹出的浏览器窗口中手动登录，完成后关闭该窗口，再${again}。`, ...elsewhere],
        };
      case 'RESTART_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `生图工具已经更新，但这个客户端还在运行旧版本，读不到 ${p} 的登录（不要重试${make}）。`,
          recovery: [`${RESTART_CLIENT}，再${again}。`, `重启后仍然提示未登录时，再在终端运行：${login}`],
        };
      case 'CAPTCHA_REQUIRED':
        return {
          ...base,
          code: e.code,
          reason: `${p} 页面出现了人机验证（captcha / Cloudflare），工具不会自动处理，需要你手动完成（不要重试${make}）。`,
          recovery: [`在终端运行：${login}`, `在弹出的浏览器窗口中完成验证（必要时重新登录），然后关闭该窗口，再${again}。`, VISIBILITY_TIP(p, again), ...elsewhere],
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
          reason: `${p} 页面上找不到输入框：网页没有加载完，网站改版，或有弹窗挡住了页面。${e.reply ? `页面上写着：「${e.reply.slice(0, 160)}」` : ''}`,
          recovery: jobId ? comeBack(jobId, projectUrl) : p === 'flow' ? [
            `在终端运行 ${login} ，打开你的项目，亲自处理挡住页面的弹窗，关闭窗口后再试。`,
            `没有弹窗时，运行 ${inspect} 保存现在的页面，再按它更新 config/selectors.json。`,
          ] : [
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
          reason: `提示词已输入，但 ${p} 没有接受提交。${reply}`,
          recovery: jobId ? comeBack(jobId, projectUrl) : reply ? ['过几分钟再试一次，不要连续重试。'] : ['重试一次。', `仍失败时运行 ${inspect} 检查发送按钮选择器。`],
        };
      case 'UPLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `${video ? '参考文件' : '参考图'}没有传到 ${p}：${reply || '网页没有加载好，或有确认弹窗挡住了上传。'}提示词还没有发送。`,
          recovery: p === 'flow' ? ['检查图片的格式和大小（不超过 20 MB），再试一次，不会重复生成。'] : [
            '再试一次，不会重复生成。',
            `仍失败时用可见窗口运行一次，看看有没有要手动确认的弹窗：PowerShell 里运行 $env:SHOW_BROWSER="1"; ${cliCommand(`${command} ${p} -p "test" -r <${video ? '参考文件' : '参考图'}路径>`)}`,
          ],
        };
      case 'TIMEOUT':
        return {
          ...base,
          code: e.code,
          reason: `等待 ${p} ${video ? '生成视频' : '出图'}超时。网站可能仍在生成。${reply}`,
          recovery: jobId ? comeBack(jobId, projectUrl) : [
            `先检查输出目录和网页${projectUrl ? `上的项目（${projectUrl}）` : ''}${projectUrl ? '里' : '上'}是否已经${video ? '生成了视频' : '出图'}，再决定是否重试。`,
            `重试时可调大 timeout_ms（例如 ${timeout}）。不要自行改用其他渠道，先问用户。`,
          ],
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
        if (p === 'flow' && charged === 'maybe') {
          return {
            ...base,
            code: e.code,
            reason: `${p} 没有生成出这个视频：项目里找不到它，重新打开项目后也没有。`,
            recovery: [
              `打开网页上的项目再确认一次${projectUrl ? `：${projectUrl}` : '。'}`,
              '在 Flow 网页右上角的账号面板查看剩余积分。',
              '确认没有这个视频后，由用户决定要不要重新生成，不要自动重新提交。',
            ],
          };
        }
        return {
          ...base,
          code: e.code,
          reason: `${p} 已结束生成，但页面上没有找到${thing}。${reply}`,
          recovery: [`先检查网页${p === 'flow' ? '上的项目' : '对话记录'}和输出目录，确认没有生成${thing}后再决定是否重试。`],
        };
      case 'DOWNLOAD_FAILED':
        return {
          ...base,
          code: e.code,
          reason: `检测到了 ${p} 生成的${thing}，但保存到本地失败。`,
          recovery: jobId ? comeBack(jobId, projectUrl) : [`先检查输出目录里已经保存的${thing}。缺失的${thing}可从网页${p === 'flow' ? '上的项目' : '对话记录'}中手动下载，避免重复生成。`],
        };
      case 'CREDIT_CAP_EXCEEDED':
        return {
          ...base,
          code: e.code,
          reason: `这次在 ${who} 生成${thing}要用的积分超出了允许的上限，或者网页上读不到报价，所以没有提交（不要重试）。`,
          recovery: [
            '换成更短的时长、更低的清晰度或更省积分的模型。',
            '确定要用这么多积分时，由用户自己调大上限：环境变量 FLOW_MAX_CREDITS_PER_CALL（默认 30，0 表示不生成付费视频），并确认 FLOW_ALLOW_VIDEO_SPEND 不是 false。单次的 max_credits（--max-credits）只能调低，不能超过它。',
            ...elsewhere,
          ],
        };
      case 'INSUFFICIENT_CREDITS':
        return {
          ...base,
          code: e.code,
          reason: `${who} 账号的剩余积分不够生成这个${thing}（不要重试）。`,
          recovery: ['在网页右上角的头像菜单里查看剩余积分，等积分恢复后再试，或换成更省积分的设置。', ...elsewhere],
        };
      case 'RECAPTCHA_UNUSUAL_ACTIVITY':
      case 'FLOW_PAUSED':
        return {
          ...base,
          code: e.code,
          reason: e.code === 'FLOW_PAUSED'
            ? 'Flow 之前报告了异常活动，本机已拦下这个任务，未提交生成请求。不要重试或自动换渠道。'
            : 'Google Flow 报告了异常活动。本机已暂停提交新的图片和视频任务。不要重试或自动换渠道。',
          recovery: [...(jobId ? comeBack(jobId, projectUrl) : []), ...flowRecovery()],
        };
      case 'SELECTOR_DRIFT':
        return {
          ...base,
          code: e.code,
          reason: `${who} 网页上缺少这次要用的控件，已经停下：网站可能改版了（不要重试）。`,
          recovery: [`运行 ${inspect} 保存现在的页面，再按它更新 config/selectors.json。`, ...elsewhere],
        };
      case 'AGENT_UI_UNSUPPORTED':
        return {
          ...base,
          code: e.code,
          reason: `这个 ${who} 项目只有 Agent 对话界面，没有手动选择模型和参数的控件，所以没有提交。`,
          recovery: [`在终端运行 ${login} ，打开项目，在输入框里关掉 Agent。`, '没有这个开关时，换一个能手动选择模型的项目。', ...elsewhere],
        };
      case 'PEAK_HOURS_RESTRICTED':
        return {
          ...base,
          code: e.code,
          reason: `现在是高峰时段，${who} 暂时不让没有订阅 Google AI 会员的账号生成${thing}。`,
          recovery: [PEAK_HOURS, ...elsewhere],
        };
      case 'REGION_UNSUPPORTED':
        return {
          ...base,
          code: e.code,
          reason: `${who} 在你现在的地区不能用，或者不支持这个功能（不要重试）。`,
          recovery: [REGION, ...elsewhere],
        };
      case 'FEATURE_UNAVAILABLE':
        return jobId ? {
          ...base,
          code: e.code,
          reason: `打不开这个${thing}所在的 ${who} 项目：它可能已被删除，或者现在登录的不是提交时用的 Google 账号。`,
          recovery: [`换回提交时用的账号：在终端运行 ${login}`, ...comeBack(jobId, projectUrl)],
        } : {
          ...base,
          code: e.code,
          reason: `${who} 现在不能这样生成${thing}：你的账号、所选的模型或这个版本的生图工具不支持（不要重试）。`,
          recovery: ['换一个模型或设置，或改用其他渠道。具体原因见下面的原始信息。', ...elsewhere],
        };
      case 'INTERRUPTED':
        return { ...base, code: e.code, reason: `程序在提交之前就退出了，这个${thing}没有开始生成。`, recovery: [`重新${make}即可。`] };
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
  const lost = /net::(ERR_\w+)/.exec(message)?.[1];
  if (lost) {
    return {
      ...base,
      code: 'INTERNAL_ERROR',
      reason: `打不开网页：网络连接失败（${lost}）。`,
      recovery: [...(jobId ? comeBack(jobId, projectUrl) : []), `检查网络；使用代理时，先确认线路稳定${jobId ? '' : '，再重试一次'}。`],
    };
  }
  return {
    ...base,
    code: 'INTERNAL_ERROR',
    reason: '运行出错（浏览器连接、页面崩溃或未预期的异常）。',
    recovery: [...(jobId ? comeBack(jobId, projectUrl) : ['重试一次。']), `仍失败时运行 ${cliCommand('status --check')}，并查看日志目录 ${LOGS_DIR}`],
  };
}

/** What has become of the credits, where a task can take some. */
export function creditsZh({ code, charged }: Pick<ErrorReport, 'code' | 'charged'>): string | undefined {
  if (!charged) return undefined;
  if (charged === 'yes' && (code === 'REFUSED' || code === 'NO_IMAGES')) return `积分：${REFUNDED}`;
  return `积分：${charged === 'maybe' && code === 'NO_IMAGES' ? PERHAPS_REFUNDED : CREDITS[charged]}`;
}

export function formatErrorReport(r: ErrorReport): string {
  const lines = [`[${r.code}] ${r.reason}`];
  const credits = creditsZh(r);
  if (credits) lines.push(credits);
  if (r.platforms?.length) lines.push('各平台状态：', ...r.platforms.map((s) => `  - ${s}`));
  lines.push('恢复方法：', ...r.recovery.map((s, i) => `  ${i + 1}. ${s}`));
  if (r.debugDir) lines.push(`调试目录：${r.debugDir}`);
  if (r.detail) lines.push(`原始信息：${r.detail}`);
  return lines.join('\n');
}
