#!/usr/bin/env node
/**
 * 一键部署菜单 / setup menu. Uses Node built-ins only: it runs before `npm install`.
 *
 *   node scripts/setup.mjs                 menu (first run: guided install)
 *   node scripts/setup.mjs install [--login chatgpt|gemini|all|none] [--polish on|off] [--connect claude,claude-code,dsh|none] [--no-shortcut]
 *   node scripts/setup.mjs studio | login | polish | connect | generate | status | check-update | update | uninstall
 *
 * Options given on the command line are not asked for.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as clients from './lib/clients.mjs';
import { sourceToRecycle } from './lib/source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const CLI = path.join(DIST, 'cli.js');
const SERVER = path.join(DIST, 'mcp-server.js');
const HOME = os.homedir();
const APP_HOME = path.join(HOME, '.web-image-bridge');
const WIN = process.platform === 'win32';
const MIN_NODE = 20;
const NPM_MIRROR = 'https://registry.npmmirror.com';
const REPO = 'https://github.com/Skinbear/web-image-bridge';
/** WIB_UPDATE_URL: a mirror or a fork. */
const ZIP_URL = process.env.WIB_UPDATE_URL || `${REPO}/archive/refs/heads/main.zip`;
const SHORTCUT = 'web-image-bridge 管理菜单.lnk';
/** What is known about new versions and the last update. The studio shows it (src/studio/updates.ts). */
const UPDATE_FILE = path.join(APP_HOME, 'studio', 'update.json');
const CHECK_EVERY_MS = 12 * 3600_000;
/** Started by the studio, without a window of its own: its helpers must not open one either. */
const windowsHide = !process.stdout.isTTY;

// ---------------------------------------------------------------------------
// console
// ---------------------------------------------------------------------------

const color = (n) => (s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s);
const bold = color(1);
const green = color(32);
const yellow = color(33);
const red = color(31);
const cyan = color(36);
const dim = color(90);
const say = (s = '') => process.stdout.write(`${s}\n`);
const ok = (s) => say(`${green('✔')} ${s}`);
const warn = (s) => say(`${yellow('!')} ${s}`);
function bad(message) {
  say(`${red('✘')} ${message}`);
  return false;
}
const step = (s) => say(`\n${cyan('▶')} ${bold(s)}`);

class Cancelled extends Error {}

let rl;
const lines = [];
let waiting = null;
let closed = false;
/** Next input line. Lines are queued, so piped answers work too. */
function readLine(prompt) {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (l) => (waiting ? waiting(l) : lines.push(l)));
    rl.on('close', () => {
      closed = true;
      waiting?.(null);
    });
  }
  process.stdout.write(prompt);
  return new Promise((resolve, reject) => {
    const done = (l) => {
      waiting = null;
      if (l === null) return reject(new Cancelled());
      if (!process.stdin.isTTY) say(l);
      resolve(l.trim());
    };
    if (lines.length) done(lines.shift());
    else if (closed) done(null);
    else waiting = done;
  });
}

async function yes(question, def = true) {
  for (;;) {
    const a = (await readLine(`${question} ${dim(def ? '[Y/n]' : '[y/N]')} `)).toLowerCase();
    if (!a) return def;
    if (['y', 'yes', '是', '1'].includes(a)) return true;
    if (['n', 'no', '否', '0'].includes(a)) return false;
    warn('请输入 y 或 n，直接回车使用默认值');
  }
}

/** items: [value, label][]; returns the value. */
async function choose(title, items, def = 1) {
  say(`\n${bold(title)}`);
  items.forEach(([, label], i) => say(`  ${cyan(String(i + 1))}. ${label}`));
  for (;;) {
    const a = await readLine(`请输入数字 ${dim(`[默认 ${def}]`)} `);
    const n = a ? Number(a) : def;
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1][0];
    warn(`请输入 1 到 ${items.length} 之间的数字`);
  }
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf-8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
};
const exists = (...p) => fs.existsSync(path.join(...p));
const version = () => readJson(path.join(ROOT, 'package.json'))?.version ?? '?';
const settings = () => readJson(path.join(APP_HOME, 'settings.json')) ?? {};
const LOCK_STAMP = path.join(ROOT, 'node_modules', '.wib-lock-hash');
const lockHash = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf-8')).digest('hex');
function runtimeReady() {
  const deps = readJson(path.join(ROOT, 'package.json'))?.dependencies;
  return deps && Object.keys(deps).every((pkg) => exists(ROOT, 'node_modules', pkg, 'package.json'));
}

function depsReady() {
  try {
    return fs.readFileSync(LOCK_STAMP, 'utf-8') === lockHash() && runtimeReady() && exists(ROOT, 'node_modules', 'typescript', 'package.json');
  } catch {
    return false;
  }
}
const built = (dir = DIST) => exists(dir, 'cli.js') && exists(dir, 'mcp-server.js');
const installed = () => built() && runtimeReady();

/** Keep stdout for parsing and pass CLI errors and recovery instructions through to the user. */
function cli(args, stderr = 'inherit') {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf-8',
    windowsHide,
    stdio: ['ignore', 'pipe', stderr],
    env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn' },
  });
  return { ok: r.status === 0, out: r.stdout ?? '' };
}
const cliJson = (args) => {
  try {
    const result = cli(args);
    return result.ok ? JSON.parse(result.out.replace(/^\uFEFF/, '')) : null;
  } catch {
    return null;
  }
};
/** Constant command lines only: npm / claude are .cmd files on Windows and need a shell. */
const shell = (command, env = {}) => spawnSync(command, {
  cwd: ROOT, shell: true, windowsHide, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, ...env },
}).status === 0;
const hasCommand = (name) => spawnSync(WIN ? `where ${name}` : `command -v ${name}`, { shell: true, stdio: 'ignore' }).status === 0;

// ---------------------------------------------------------------------------
// clients
// ---------------------------------------------------------------------------

/** Folders Claude Desktop may read its config from: the current one, the older one, and the one of the Store build. */
function claudeDirs() {
  if (process.platform === 'darwin') return [path.join(HOME, 'Library', 'Application Support', 'Claude')];
  if (!WIN) return [path.join(HOME, '.config', 'Claude')];
  const local = process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local');
  const inside = (dir, ...rest) => {
    try {
      return fs.readdirSync(dir).filter((d) => /^claude_/i.test(d)).map((d) => path.join(dir, d, ...rest));
    } catch {
      return []; // not there
    }
  };
  return [
    ...inside(path.join(local, 'Claude-Data')),
    path.join(process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming'), 'Claude'),
    ...inside(path.join(local, 'Packages'), 'LocalCache', 'Roaming', 'Claude'),
  ];
}
const claudeFiles = () => claudeDirs().filter((d) => fs.existsSync(d)).map((d) => path.join(d, 'claude_desktop_config.json'));
const DSH_DIR = process.env.DSH_HOME || path.join(HOME, '.dsh');
const DSH_FILE = path.join(DSH_DIR, 'cordis.patch.yml');
const SKILL = path.join(ROOT, 'templates', 'SKILL.md');
const CLAUDE_CODE_FILE = path.join(HOME, '.claude.json');
const CLAUDE_CODE_SKILLS = path.join(HOME, '.claude', 'skills');

/** Adds 「生图工作室」 to the sidebar of DeepSeek Harness. Only these two profiles have a window. */
const DSH_PLUGIN = path.join(ROOT, 'dsh-plugin');
const DSH_PLUGIN_NAME = 'dsh-web-image-bridge';
const dshProfiles = () => ['desktop', 'web'].filter((p) => exists(DSH_DIR, 'profiles', p, 'package.json'));
const hasDshPlugin = (profile) => !!readJson(path.join(DSH_DIR, 'profiles', profile, 'package.json'))?.dependencies?.[DSH_PLUGIN_NAME];
/** Constant arguments, as with shell(). The package manager's output only matters when it fails. */
function dshPlugin(profile, args) {
  const r = spawnSync(`dsh plugin --profile ${profile} ${args}`, {
    cwd: ROOT, shell: true, encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WIB_PLUGIN: DSH_PLUGIN },
  });
  if (r.status !== 0) say(dim(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim()));
  return r.status === 0;
}
/** Returns what the user should know. */
function addDshPlugin() {
  const byHand = `在 DeepSeek Harness 里打开「插件」→「添加插件」，填入 ${DSH_PLUGIN}`;
  const profiles = dshProfiles();
  if (!profiles.length || !hasCommand('dsh')) return `左侧栏的「生图工作室」需要手动添加：${byHand}`;
  if (!profiles.every((p) => dshPlugin(p, `add ${WIN ? '"%WIB_PLUGIN%"' : '"$WIB_PLUGIN"'}`))) {
    throw new Error(`对话里的生图工具已接入，但侧栏插件没有装上（原因见上）。也可以手动添加：${byHand}`);
  }
  return '重启后，左侧栏会出现「生图工作室」。';
}

const CLIENTS = {
  claude: {
    label: 'Claude 桌面版',
    found: () => claudeFiles().length > 0,
    // An older folder may still be there: only the current one counts, and it is not known which that is.
    connected: () => claudeFiles().length > 0 && claudeFiles().every(clients.jsonConnected),
    connect: () => {
      for (const f of claudeFiles()) clients.jsonConnect(f, process.execPath, SERVER);
      return '想在左侧栏打开「生图工作室」：重新打开后，在 Claude 的 Code 页新建会话，对它说「把生图工作室放到侧栏」。';
    },
    disconnect: () => claudeFiles().map(clients.jsonDisconnect).some(Boolean),
    after: '完全退出 Claude（右下角托盘图标 → 退出）再重新打开',
    left: '如果 Claude 左侧栏里有「生图工作室」页面，请在 Claude 里取消固定或删除它。',
  },
  'claude-code': {
    label: 'Claude Code（命令行）',
    found: () => hasCommand('claude'),
    connected: () => clients.jsonConnected(CLAUDE_CODE_FILE),
    connect: () => {
      // Keep the user's env and other settings. Removing first can leave a broken setup if add fails.
      const updated = clients.jsonConnect(CLAUDE_CODE_FILE, process.execPath, SERVER, { existingOnly: true });
      if (!updated) {
        const paths = WIN ? '"%WIB_NODE%" "%WIB_SERVER%"' : '"$WIB_NODE" "$WIB_SERVER"';
        if (!shell(`claude mcp add --scope user ${clients.SERVER_NAME} -- ${paths}`, { WIB_NODE: process.execPath, WIB_SERVER: SERVER })) {
          throw new Error('claude mcp add 执行失败');
        }
      }
      clients.installSkill(CLAUDE_CODE_SKILLS, SKILL);
    },
    disconnect: () => {
      const connected = CLIENTS['claude-code'].connected();
      if (connected && hasCommand('claude') && !shell(`claude mcp remove --scope user ${clients.SERVER_NAME}`)) throw new Error('claude mcp remove 执行失败');
      // The command may already be gone. Its user config and Skill can still exist.
      const removed = clients.jsonDisconnect(CLAUDE_CODE_FILE);
      return clients.removeSkill(CLAUDE_CODE_SKILLS) || removed || connected;
    },
    after: '重新打开 Claude Code',
  },
  dsh: {
    label: 'DeepSeek Harness',
    found: () => fs.existsSync(DSH_DIR),
    connected: () => clients.dshConnected(DSH_FILE),
    noSidebar: () => dshProfiles().some((p) => !hasDshPlugin(p)),
    connect: () => {
      clients.dshConnect(DSH_FILE, process.execPath, SERVER);
      clients.installSkill(path.join(DSH_DIR, 'skills'), SKILL);
      return addDshPlugin();
    },
    disconnect: () => {
      const plugins = dshProfiles().filter(hasDshPlugin);
      const stuck = plugins.filter((p) => !dshPlugin(p, `remove ${DSH_PLUGIN_NAME}`));
      const removed = [clients.removeSkill(path.join(DSH_DIR, 'skills')), clients.dshDisconnect(DSH_FILE)].some(Boolean);
      if (stuck.length) throw new Error('侧栏插件没有移除。请在 DeepSeek Harness 的「插件」里卸载「生图工作室」');
      return removed || plugins.length > 0;
    },
    after: '重启 DeepSeek Harness',
  },
};

function parseClients(value) {
  if (value === undefined) return undefined;
  const ids = [...new Set(value.split(',').map((id) => id.trim()))];
  if (ids.length === 1 && ids[0] === 'none') return [];
  if (ids.some((id) => !Object.hasOwn(CLIENTS, id))) {
    throw new Error(`--connect 只能是 ${Object.keys(CLIENTS).join('、')}（多个用逗号分隔）或 none`);
  }
  return ids;
}

function showManualConfig() {
  say(`\n其他支持 MCP 的客户端（Cursor、Cherry Studio 等），把下面这段加进它的 MCP 配置：\n`);
  say(JSON.stringify({ mcpServers: { [clients.SERVER_NAME]: clients.jsonEntry(process.execPath, SERVER) } }, null, 2));
}

async function doConnect(preset) {
  const ids = preset ?? Object.keys(CLIENTS).filter((id) => CLIENTS[id].found());
  if (!preset) step('接入 AI 客户端');
  if (!preset && !ids.length) {
    warn('没有检测到 Claude 桌面版、Claude Code 或 DeepSeek Harness。不接入也可以直接用菜单里的「生成图片」。');
    showManualConfig();
  }
  let complete = true;
  for (const id of ids) {
    const c = CLIENTS[id];
    if (!preset) {
      const todo = !c.connected() ? `检测到 ${c.label}，要接入吗？` : c.noSidebar?.() ? `${c.label} 已接入，但左侧栏里还没有「生图工作室」。现在加上吗？` : '';
      if (!(await yes(todo || `${c.label} 已接入，重新写入配置？`, !!todo))) continue;
    }
    try {
      if (preset && !c.found()) throw new Error('没有检测到该客户端');
      const note = c.connect();
      ok(`已接入 ${c.label}。请${c.after}。`);
      if (note) say(`  ${note}`);
    } catch (e) {
      complete = bad(`接入 ${c.label} 失败：${e.message}`);
    }
  }
  return complete;
}

// ---------------------------------------------------------------------------
// desktop shortcut (Windows)
// ---------------------------------------------------------------------------

function powershell(script, env = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim() };
}

/** WIB_DESKTOP replaces the real desktop folder in tests. */
const DESKTOP_PS = "$d = if ($env:WIB_DESKTOP) { $env:WIB_DESKTOP } else { [Environment]::GetFolderPath('Desktop') }; $p = Join-Path $d $env:WIB_LNK;";

function createShortcut() {
  const r = powershell(
    `${DESKTOP_PS} $s = (New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.TargetPath = $env:WIB_BAT; $s.WorkingDirectory = $env:WIB_ROOT; $s.Save()`,
    { WIB_LNK: SHORTCUT, WIB_BAT: path.join(ROOT, 'install.bat'), WIB_ROOT: ROOT },
  );
  if (r.ok) ok(`桌面上已创建「${SHORTCUT.replace('.lnk', '')}」，以后双击它就能打开这个菜单`);
  else warn('桌面快捷方式创建失败，可以直接双击安装目录里的 install.bat');
}
const removeShortcut = () => powershell(`${DESKTOP_PS} if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p; 'removed' }`, { WIB_LNK: SHORTCUT }).out === 'removed';

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function installDeps() {
  if (depsReady()) return ok('依赖已是最新'), true;
  say(dim('正在下载依赖，通常需要 1～3 分钟……'));
  const cmd = 'npm ci --include=dev --no-audit --no-fund --loglevel=error';
  if (!shell(cmd)) {
    warn(`从 npm 官方源下载失败，改用国内镜像 ${NPM_MIRROR} 重试……`);
    if (!shell(`${cmd} --registry=${NPM_MIRROR}`)) {
      bad('依赖安装失败。请检查网络 / 代理，并退出正在使用本工具的 Claude 等客户端，然后重试。');
      return false;
    }
  }
  fs.writeFileSync(LOCK_STAMP, lockHash(), 'utf-8');
  ok('依赖安装完成');
  return true;
}

function build() {
  // Keep the old CLI/MCP available while compiling and if tsc fails partway through.
  const stage = fs.mkdtempSync(path.join(ROOT, '.wib-build-'));
  const previous = `${stage}.previous`;
  try {
    if (!shell(`npm run --silent build -- --outDir ${path.basename(stage)}`) || !built(stage)) {
      return bad('编译失败，已保留原编译文件。请把上面的报错发到 GitHub Issues。');
    }
    if (fs.existsSync(DIST)) fs.renameSync(DIST, previous);
    try {
      fs.renameSync(stage, DIST);
    } catch (e) {
      if (fs.existsSync(previous)) fs.renameSync(previous, DIST);
      throw e;
    }
    fs.rmSync(previous, { recursive: true, force: true });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  ok('编译完成');
  return true;
}

function checkBrowser() {
  const s = cliJson(['status', '--json']);
  if (!s?.browser) {
    bad('没有找到可用的浏览器。请先安装 Microsoft Edge 或 Google Chrome，再重新运行。');
    return false;
  }
  ok(`浏览器：${s.browser.label}`);
  return true;
}

const LOGIN_ZH = { logged_in: green('已登录'), logged_out: red('未登录'), captcha_required: yellow('需要人机验证'), unknown: yellow('未知（页面没有正常加载）') };
const NAME = { chatgpt: 'ChatGPT', gemini: 'Gemini' };

function showStatus(which = 'all') {
  say(dim('正在后台检查登录状态（约 10～40 秒，不会弹出窗口）……'));
  const status = cliJson(['status', '--check', '--json', ...(which === 'all' ? [] : ['-P', which])]);
  if (!status?.login) return bad('检查失败，请稍后在菜单里再试一次');
  for (const [p, label] of Object.entries(NAME)) {
    if (which === 'all' || p === which) say(`  ${label.padEnd(8)} ${LOGIN_ZH[status.login[p]] ?? status.login[p]}`);
  }
  return status;
}

async function doLogin(preset) {
  const which =
    preset ??
    (await choose('要登录哪个平台？（需要你自己的账号，密码只在官网页面里输入）', [
      ['chatgpt', 'ChatGPT（OpenAI）'],
      ['gemini', 'Gemini（Google）'],
      ['all', '两个都登录（允许使用两个账号，额度用完时可自动切换）'],
      ['none', '暂时不登录'],
    ], 1));
  if (which === 'none') return true;
  // The platform the user picked goes first; with both, the default order (ChatGPT first) applies.
  if (!cli(['config', '--provider', which === 'all' ? 'auto' : which]).ok) return bad('优先平台保存失败');
  say(`\n接下来会打开一个浏览器窗口：
  1. 在网页里正常登录 ${which === 'all' ? 'ChatGPT 和 Gemini（两个标签页）' : NAME[which]}
  2. ${bold('登录完成后，把这个浏览器窗口关掉')}，这里会自动继续`);
  if (preset === undefined) await readLine('准备好后按回车打开浏览器 ');
  if (!cli(['login', '-P', which]).ok) return bad('登录窗口没有正常打开，可以稍后在菜单里重试');
  const status = showStatus(which);
  if (!status) return false;
  const missing = (which === 'all' ? Object.keys(NAME) : [which]).filter((p) => status.login[p] !== 'logged_in');
  if (missing.length) return bad(`${missing.map((p) => NAME[p]).join('、')} 还没有登录成功，可以在菜单里选「登录账号」重试`);
  ok('登录成功');
  return true;
}

async function doPolish(preset) {
  const now = settings().promptPolish;
  const on =
    preset !== undefined
      ? preset === 'on'
      : (await choose(`提示词润色${now === undefined ? '' : `（当前：${now ? '开启' : '关闭'}）`}`, [
          [true, '开启：在 AI 对话里说一句话，由对话里的 AI 先扩写成完整的画面描述再出图（推荐新手）'],
          [false, '关闭：AI 原样使用你说的话'],
        ], now === false ? 2 : 1));
  if (!cli(['config', '--polish', on ? 'on' : 'off']).ok) return bad('设置保存失败');
  ok(`提示词润色已${on ? '开启' : '关闭'}，对 AI 对话立即生效。图片工作台总是原样发送你写的提示词`);
  return true;
}

async function doInstall(opt = {}) {
  const fresh = !installed();
  step('1/5 检查环境');
  ok(`Node.js ${process.versions.node}`);
  step('2/5 安装依赖并编译');
  if (!installDeps() || !build() || !checkBrowser()) return false;
  if (updateNotes().run) noteUpdate({ run: undefined }); // Repairs an update that did not work out.
  step('3/5 提示词润色');
  const saved = settings().promptPolish;
  if (opt.polish || fresh || saved === undefined) {
    if (!(await doPolish(opt.polish))) return false;
  } else ok(`保持当前设置：${saved ? '开启' : '关闭'}`);
  step('4/5 登录账号');
  const profiles = path.join(APP_HOME, 'profiles');
  const hasProfile = fs.existsSync(profiles) && fs.readdirSync(profiles).length > 0;
  let loginOk = true;
  if (!opt.login && hasProfile && Object.values(showStatus()?.login ?? {}).includes('logged_in')) ok('沿用已有的登录');
  else loginOk = await doLogin(opt.login);
  step('5/5 接入 AI 客户端');
  const connected = await doConnect(opt.connect);
  if (WIN && !opt['no-shortcut'] && (await yes('在桌面创建「管理菜单」快捷方式？'))) createShortcut();
  if (!loginOk || !connected) return bad('程序已安装，部分步骤未完成。可以从菜单里单独重试。');
  say(`\n${green(bold('部署完成！'))} 在 Claude 等客户端里说「画一张……」，或在菜单里选「打开生图工作室」。`);
  return true;
}

function doStudio() {
  if (!cli(['studio']).ok) return bad('生图工作室没有打开。可以先选「重新安装 / 修复」，再试一次');
  ok('已在浏览器里打开生图工作室');
}

async function doGenerate() {
  const prompt = await readLine('想画什么？（直接回车使用示例） ');
  say(dim('正在后台生成，约 30 秒～4 分钟，请不要关闭窗口……'));
  // On failure the CLI prints the reason and the recovery steps on stderr.
  const result = cliJson(['gen', '--json', `--prompt=${prompt || '一只戴着墨镜的橘猫在海边冲浪，插画风'}`]);
  if (!result) return false;
  ok(`${NAME[result.actualProvider] ?? result.actualProvider} 已生成 ${result.savedFiles.length} 张图片：`);
  for (const f of result.savedFiles) say(`  ${f}`);
  if (result.fallbackReason) warn(`自动切换了平台：${result.fallbackReason}`);
  if (WIN && (await yes('打开看看吗？'))) spawnSync('explorer.exe', [result.savedFiles[0]]);
}

function doStatus() {
  if (!installed()) return bad('还没有安装，请先选择「一键安装」');
  const s = showStatus();
  if (!s) return false;
  say(`  浏览器   ${s.browser.label}`);
  say(`  图片目录 ${s.outputDir}`);
  for (const t of Object.values(s.quotaCooldown ?? {})) warn(t);
}

/** curl.exe does not know the Windows proxy setting (Clash, v2rayN ...). */
function systemProxy() {
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const read = (name) => spawnSync('reg.exe', ['query', key, '/v', name], { encoding: 'utf-8', windowsHide: true }).stdout?.match(/REG_\w+\s+(.+)/)?.[1].trim();
  if (Number(read('ProxyEnable') ?? 0) !== 1) return undefined;
  const server = read('ProxyServer') ?? '';
  return server.includes('=') ? server.match(/(?:^|;)https?=([^;]+)/)?.[1] : server || undefined;
}

const updateNotes = () => readJson(UPDATE_FILE) ?? {};
function noteUpdate(patch) {
  const tmp = `${UPDATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...updateNotes(), ...patch }, null, 2), 'utf-8');
  fs.renameSync(tmp, UPDATE_FILE);
}
const isNewer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0;
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** The latest ZIP from GitHub, unpacked, for as long as `use` runs (installs without git). */
function withLatest(use) {
  if (!WIN) throw new Error(`这个系统上不能自动更新，请到 ${REPO} 下载最新的 ZIP 覆盖本目录，再运行一次安装`);
  const sys = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-update-'));
  try {
    const zip = path.join(tmp, 'main.zip');
    const proxy = process.env.PROXY_SERVER || systemProxy();
    const get = spawnSync(sys('curl.exe'), ['-fL', '--retry', '2', '--connect-timeout', '20', '--max-time', '300', ...(proxy ? ['--proxy', proxy] : []), '-o', zip, ZIP_URL], { windowsHide, stdio: ['ignore', 'inherit', 'inherit'] });
    if (get.status === 22) throw new Error('下载地址打不开，GitHub 上的仓库可能没有公开');
    if (get.status !== 0) throw new Error('下载失败，请检查网络 / 代理');
    const out = path.join(tmp, 'files');
    fs.mkdirSync(out);
    if (spawnSync(sys('tar.exe'), ['-xf', zip, '-C', out], { windowsHide, stdio: 'ignore' }).status !== 0) throw new Error('解压失败');
    const src = path.join(out, fs.readdirSync(out)[0] ?? '');
    if (readJson(path.join(src, 'package.json'))?.name !== 'web-image-bridge' || !exists(src, 'scripts', 'setup.mjs')) throw new Error('下载的内容不完整');
    return use(src);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function replaceProgram(src) {
  // Source folders are replaced as a whole, so files deleted upstream do not stay behind.
  for (const d of ['src', 'config', 'scripts', 'templates', 'test']) if (exists(src, d)) fs.rmSync(path.join(ROOT, d), { recursive: true, force: true });
  fs.cpSync(src, ROOT, { recursive: true });
}

/** Asks where the update would come from: the branch that a git installation follows, or the ZIP. */
function latestVersion() {
  if (!exists(ROOT, '.git')) return withLatest((src) => readJson(path.join(src, 'package.json')).version);
  // Never a sign-in window: nobody may be looking.
  const git = (...args) => spawnSync('git', args, {
    cwd: ROOT, encoding: 'utf-8', windowsHide: true, timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  if (git('fetch', '--quiet').status !== 0) throw new Error('git 连不上 GitHub，或者没有权限查看这个仓库');
  const { status, stdout } = git('show', '@{upstream}:package.json');
  if (status !== 0) throw new Error('这个 git 分支没有对应的 GitHub 分支');
  return JSON.parse(stdout.replace(/^\uFEFF/, '')).version;
}

function doCheckUpdate() {
  // A detached check can outlive uninstall. Never recreate a removed data
  // directory when the network request finally finishes.
  const dir = path.dirname(UPDATE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const found = { checkedAt: Date.now(), problem: undefined };
  try {
    found.latest = latestVersion();
    if (!/^\d+(\.\d+)+$/.test(found.latest ?? '')) throw new Error('GitHub 上的版本号看不懂');
  } catch (e) {
    delete found.latest;
    found.problem = e.message;
  }
  if (fs.existsSync(dir)) noteUpdate(found);
  if (found.problem) return bad(`没有查到新版本：${found.problem}`);
  ok(isNewer(found.latest, version()) ? `有新版本 ${found.latest}（现在是 ${version()}）` : `已是最新版（${version()}）`);
}

/** The menu does not wait for the answer: it shows it the next time. */
function checkInBackground() {
  if (/^(0|false|no|off)$/i.test(process.env.WIB_UPDATE_CHECK ?? '') || Date.now() - (updateNotes().checkedAt ?? 0) < CHECK_EVERY_MS) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'check-update'], { cwd: HOME, detached: true, windowsHide: true, stdio: 'ignore' }).unref();
}

async function doUpdate(opt = {}) {
  step('更新');
  const { run } = updateNotes();
  if (run?.status === 'running' && run.pid !== process.pid && pidAlive(run.pid)) return bad('已经有一个更新在进行中，请等它完成');
  const note = (status, more) => noteUpdate({ run: { pid: process.pid, status, at: Date.now(), ...more } });
  fs.mkdirSync(path.dirname(UPDATE_FILE), { recursive: true });
  try {
    note('running', { step: '正在下载新版本' });
    if (exists(ROOT, '.git')) {
      if (!shell('git pull --ff-only')) throw new Error('git pull 没有成功：安装文件夹里有改动过的文件，或网络不通');
    } else {
      withLatest(replaceProgram);
    }
    note('running', { step: '正在安装依赖，可能需要几分钟' });
    if (!installDeps()) throw new Error('依赖没有装好，请检查网络 / 代理后再试一次');
    note('running', { step: '正在编译' });
    if (!build()) throw new Error('新版本编译失败，还在用原来的程序');
    refreshSkills();
  } catch (e) {
    note('failed', { problem: e.message });
    return bad(`更新没有完成：${e.message}。也可以到 ${REPO} 重新下载 ZIP，解压后覆盖本目录`);
  }
  note('done', { version: version() });
  ok(`已更新到 ${version()}。已接入的客户端重启后生效。`);
  if (opt.reopen) cli(['studio']);
}

/** The guide for the AI belongs to the version. Only where it was installed before. */
function refreshSkills() {
  for (const dir of [path.join(DSH_DIR, 'skills'), CLAUDE_CODE_SKILLS]) {
    if (!exists(dir, clients.SERVER_NAME, 'SKILL.md')) continue;
    try {
      clients.installSkill(dir, SKILL);
    } catch (e) {
      warn(e.message);
    }
  }
}

function tryRemove(target, label) {
  if (!fs.existsSync(target)) return true;
  try {
    // The output folder is configurable. Never wipe it or a nested installation as application data.
    const protectedDirs = [ROOT, HOME, settings().outputDir, process.env.WEB_IMAGE_OUTPUT_DIR, process.env.WIB_OUTPUT_DIR];
    const dir = fs.realpathSync(target);
    if (!fs.lstatSync(target).isDirectory()) return bad(`不是普通目录，已保留：${target}`);
    for (const value of protectedDirs) {
      if (typeof value !== 'string' || !value) continue;
      const folder = path.resolve(ROOT, value);
      if (!fs.existsSync(folder)) continue;
      const relative = path.relative(dir, fs.realpathSync(folder));
      if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
        return bad(`目录中包含图片保存位置、安装目录或用户主目录，已保留：${target}`);
      }
    }
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    ok(`已删除${label}`);
    return true;
  } catch (e) {
    bad(`${label}没有删干净（${e.code}）：请退出 Claude 等客户端后再卸载一次。位置：${target}`);
    return false;
  }
}

/** The installer itself lives here. Recycle the verified folder as a unit, never recursively delete it. */
function recycleSource() {
  try {
    if (!sourceToRecycle(ROOT, HOME)) {
      warn(`安装目录有改动、其他文件或无法确认是原版，已保留：${ROOT}`);
      return true;
    }
    process.chdir(path.dirname(ROOT));
    if (WIN) {
      const moved = powershell(
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; " +
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:WIB_SOURCE, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')",
        { WIB_SOURCE: ROOT },
      );
      if (!moved.ok) return bad(`无法移入回收站，请关闭占用安装目录的窗口并重试：${ROOT}`);
    } else if (process.platform === 'darwin') {
      fs.renameSync(ROOT, path.join(HOME, '.Trash', `web-image-bridge-${crypto.randomUUID()}`));
    } else {
      if (spawnSync('gio', ['trash', ROOT], { stdio: 'ignore' }).status !== 0) {
        return bad(`回收站不可用，安装目录已保留：${ROOT}`);
      }
    }
    if (fs.existsSync(ROOT)) return bad(`安装目录未能移入回收站。请关闭占用它的窗口并重试：${ROOT}`);
    ok('安装目录和源码已移入回收站');
    return true;
  } catch (e) {
    return bad(`安装目录未清理（${e.code ?? '无法检查目录'}），已保留：${ROOT}`);
  }
}

async function doUninstall(opt = {}) {
  step('卸载');
  const { run } = updateNotes();
  if (run?.status === 'running' && pidAlive(run.pid)) return bad('正在更新程序，请等更新结束后再卸载。');
  say('会断开 AI 客户端，清理本工具的 .wib-backup 备份和 Skill，删除依赖和编译文件。已生成的图片会保留。');
  say(`未改动的安装目录（含源码）会移入回收站：${ROOT}`);
  if (!opt.yes && !(await yes('确定卸载吗？', false))) return;
  const wipe =
    opt['remove-data'] ??
    (opt.yes ? false : await yes('同时删除保存的登录状态、设置和日志吗？（以后再用需要重新登录）', false));
  if (built()) cli(['stop'], 'ignore');
  let clean = true;
  for (const c of Object.values(CLIENTS)) {
    try {
      if (c.disconnect()) {
        ok(`已从 ${c.label} 移除`);
        if (c.left) say(`  ${c.left}`);
      }
    } catch (e) {
      clean = bad(`${c.label}：${e.message}`);
    }
  }
  if (WIN && removeShortcut()) ok('已删除桌面快捷方式');
  clean = tryRemove(DIST, '编译文件') && clean;
  clean = tryRemove(path.join(ROOT, 'node_modules'), '依赖') && clean;
  if (wipe) clean = tryRemove(APP_HOME, '登录状态、设置和日志') && clean;
  else if (fs.existsSync(APP_HOME)) say(dim(`登录状态和设置保留在 ${APP_HOME}`));
  if (clean) clean = recycleSource();
  if (clean) say(`\n${green(bold('卸载完成。'))}`);
  return clean;
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

function banner(inst) {
  say(`\n${bold('web-image-bridge')} ${dim(`v${version()}`)}  用你自己的 ChatGPT / Gemini 账号生图`);
  say(dim('────────────────────────────────────────────'));
  say(`  安装状态   ${inst ? green('已安装') : yellow('未安装')}`);
  if (!inst) return;
  const s = settings();
  const connected = Object.values(CLIENTS).filter((c) => c.connected()).map((c) => c.label);
  say(`  优先平台   ${s.preferredProvider ? NAME[s.preferredProvider] : '自动（ChatGPT 优先）'}`);
  say(`  提示词润色 ${s.promptPolish ? '开启' : '关闭'}`);
  say(`  已接入     ${connected.join('、') || '无'}`);
  const { latest } = updateNotes();
  if (latest && isNewer(latest, version())) say(`  ${yellow(`有新版本 ${latest}，选「更新到最新版」就能装上`)}`);
}

async function menu() {
  if (installed()) checkInBackground();
  for (;;) {
    const inst = installed();
    banner(inst);
    const action = await choose('请选择', inst
      ? [
          ['studio', '打开生图工作室（素材库 / 图片工作台 / 设置）'],
          ['generate', '生成图片'],
          ['login', '登录账号（ChatGPT / Gemini）'],
          ['polish', '提示词润色 开 / 关'],
          ['connect', '接入 AI 客户端（Claude / DeepSeek Harness 等）'],
          ['status', '检查登录状态'],
          ['update', '更新到最新版'],
          ['install', '重新安装 / 修复'],
          ['uninstall', '卸载'],
          ['exit', '退出'],
        ]
      : [
          ['install', '一键安装'],
          ['uninstall', '卸载（清理残留）'],
          ['exit', '退出'],
        ]);
    if (action === 'exit') return;
    const gone = await ACTIONS[action]();
    if (action === 'uninstall' && gone) {
      if (process.stdin.isTTY && process.stdout.isTTY) await readLine('按回车退出 ');
      return;
    }
  }
}

const ACTIONS = {
  install: doInstall,
  studio: doStudio,
  login: (o) => doLogin(o?.login),
  polish: (o) => doPolish(o?.polish),
  connect: (o) => doConnect(o?.connect),
  generate: doGenerate,
  status: doStatus,
  'check-update': doCheckUpdate,
  update: doUpdate,
  uninstall: doUninstall,
};

async function main() {
  if (Number(process.versions.node.split('.')[0]) < MIN_NODE) {
    bad(`Node.js 版本太旧（${process.versions.node}），需要 ${MIN_NODE} 或更高。请到 https://nodejs.org 安装最新 LTS 版。`);
    process.exitCode = 1;
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      login: { type: 'string' },
      polish: { type: 'string' },
      connect: { type: 'string' },
      'no-shortcut': { type: 'boolean' },
      'remove-data': { type: 'boolean' },
      reopen: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
  });
  const oneOf = (name, list) => {
    if (values[name] !== undefined && !list.includes(values[name])) throw new Error(`--${name} 只能是 ${list.join(' | ')}`);
  };
  oneOf('login', ['chatgpt', 'gemini', 'all', 'none']);
  oneOf('polish', ['on', 'off']);
  values.connect = parseClients(values.connect);
  const [command] = positionals;
  if (positionals.length > 1) throw new Error(`多余参数：${positionals.slice(1).join(' ')}`);
  if (!command) return menu();
  if (!Object.hasOwn(ACTIONS, command)) throw new Error(`未知命令 ${command}（可选 ${Object.keys(ACTIONS).join('、')}）`);
  if (['studio', 'login', 'polish', 'connect', 'generate'].includes(command) && !installed()) throw new Error('还没有安装，请先运行一次安装');
  if ((await ACTIONS[command](values)) === false) process.exitCode = 1;
}

main()
  .catch((e) => {
    if (e instanceof Cancelled) return say();
    bad(e.message);
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
