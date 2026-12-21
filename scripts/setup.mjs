#!/usr/bin/env node
/**
 * 一键部署菜单 / setup menu. Uses Node built-ins only: it runs before `npm install`.
 *
 *   node scripts/setup.mjs                 menu (first run: guided install)
 *   node scripts/setup.mjs install [--login chatgpt|gemini|all|none] [--polish on|off] [--connect claude,claude-code,dsh|none] [--no-shortcut]
 *   node scripts/setup.mjs login | polish | connect | generate | status | update | uninstall
 *
 * Options given on the command line are not asked for.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as clients from './lib/clients.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SERVER = path.join(ROOT, 'dist', 'mcp-server.js');
const HOME = os.homedir();
const APP_HOME = path.join(HOME, '.web-image-bridge');
const WIN = process.platform === 'win32';
const MIN_NODE = 20;
const NPM_MIRROR = 'https://registry.npmmirror.com';
const REPO = 'https://github.com/Skinbear/web-image-bridge';
/** WIB_UPDATE_URL: a mirror or a fork. */
const ZIP_URL = process.env.WIB_UPDATE_URL || `${REPO}/archive/refs/heads/main.zip`;
const SHORTCUT = 'web-image-bridge 管理菜单.lnk';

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
const bad = (s) => say(`${red('✘')} ${s}`);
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
const lockHash = () => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))).digest('hex');

function depsReady() {
  try {
    return fs.readFileSync(LOCK_STAMP, 'utf-8') === lockHash();
  } catch {
    return false;
  }
}
const built = () => fs.existsSync(CLI) && fs.existsSync(SERVER);
const installed = () => built() && exists(ROOT, 'node_modules', 'playwright-core');

/** Run our CLI. capture=true returns stdout instead of showing it; 'stdout' still shows errors and progress. */
function cli(args, capture = false) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', capture === true ? 'ignore' : 'inherit'],
    env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn' },
  });
  return { ok: r.status === 0, out: r.stdout ?? '' };
}
const cliJson = (args) => {
  try {
    return JSON.parse(cli(args, true).out);
  } catch {
    return null;
  }
};
/** Constant command lines only: npm / claude are .cmd files on Windows and need a shell. */
const shell = (command, opts = {}) => spawnSync(command, { cwd: ROOT, shell: true, stdio: ['ignore', 'inherit', 'inherit'], ...opts }).status === 0;
const hasCommand = (name) => spawnSync(WIN ? `where ${name}` : `command -v ${name}`, { shell: true, stdio: 'ignore' }).status === 0;

// ---------------------------------------------------------------------------
// clients
// ---------------------------------------------------------------------------

/** Folders Claude Desktop may read its config from (the Store build keeps its own copy). */
function claudeDirs() {
  if (process.platform === 'darwin') return [path.join(HOME, 'Library', 'Application Support', 'Claude')];
  if (!WIN) return [path.join(HOME, '.config', 'Claude')];
  const packages = path.join(process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local'), 'Packages');
  let store = [];
  try {
    store = fs.readdirSync(packages).filter((d) => /^Claude_/i.test(d)).map((d) => path.join(packages, d, 'LocalCache', 'Roaming', 'Claude'));
  } catch {
    /* no Store apps */
  }
  return [path.join(process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming'), 'Claude'), ...store];
}
const claudeFiles = () => claudeDirs().filter((d) => fs.existsSync(d)).map((d) => path.join(d, 'claude_desktop_config.json'));
const DSH_DIR = path.join(HOME, '.dsh');
const DSH_FILE = path.join(DSH_DIR, 'cordis.patch.yml');
const SKILL = path.join(ROOT, 'templates', 'SKILL.md');
const CLAUDE_CODE_SKILLS = path.join(HOME, '.claude', 'skills');

const CLIENTS = {
  claude: {
    label: 'Claude 桌面版',
    found: () => claudeFiles().length > 0,
    connected: () => claudeFiles().some(clients.jsonConnected),
    connect: () => claudeFiles().forEach((f) => clients.jsonConnect(f, process.execPath, SERVER)),
    disconnect: () => claudeFiles().map(clients.jsonDisconnect).some(Boolean),
    after: '完全退出 Claude（右下角托盘图标 → 退出）再重新打开',
  },
  'claude-code': {
    label: 'Claude Code（命令行）',
    found: () => hasCommand('claude'),
    connected: () => clients.SERVER_NAME in (readJson(path.join(HOME, '.claude.json'))?.mcpServers ?? {}),
    connect: () => {
      if (CLIENTS['claude-code'].connected()) shell(`claude mcp remove --scope user ${clients.SERVER_NAME}`, { stdio: 'ignore' });
      if (!shell(`claude mcp add --scope user ${clients.SERVER_NAME} -- "${process.execPath}" "${SERVER}"`)) throw new Error('claude mcp add 执行失败');
      clients.installSkill(CLAUDE_CODE_SKILLS, SKILL);
    },
    disconnect: () => {
      const skill = clients.removeSkill(CLAUDE_CODE_SKILLS);
      if (!CLIENTS['claude-code'].connected()) return skill;
      if (!shell(`claude mcp remove --scope user ${clients.SERVER_NAME}`)) throw new Error('claude mcp remove 执行失败');
      return true;
    },
    after: '重新打开 Claude Code',
  },
  dsh: {
    label: 'DeepSeek Harness',
    found: () => fs.existsSync(DSH_DIR),
    connected: () => clients.dshConnected(DSH_FILE),
    connect: () => {
      clients.dshConnect(DSH_FILE, process.execPath, SERVER);
      clients.installSkill(path.join(DSH_DIR, 'skills'), SKILL);
    },
    disconnect: () => {
      const skill = clients.removeSkill(path.join(DSH_DIR, 'skills'));
      return clients.dshDisconnect(DSH_FILE) || skill;
    },
    after: '重启 DeepSeek Harness',
  },
};

function connectOne(id) {
  const c = CLIENTS[id];
  try {
    c.connect();
    ok(`已接入 ${c.label}。请${c.after}。`);
  } catch (e) {
    bad(`接入 ${c.label} 失败：${e.message}`);
  }
}

function showManualConfig() {
  say(`\n其他支持 MCP 的客户端（Cursor、Cherry Studio 等），把下面这段加进它的 MCP 配置：\n`);
  say(JSON.stringify({ mcpServers: { [clients.SERVER_NAME]: clients.jsonEntry(process.execPath, SERVER) } }, null, 2));
}

async function doConnect(preset) {
  const found = Object.keys(CLIENTS).filter((id) => CLIENTS[id].found());
  if (preset !== undefined) {
    const ids = preset.split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
    for (const id of ids) {
      if (!CLIENTS[id]) bad(`未知的客户端：${id}（可选 ${Object.keys(CLIENTS).join('、')}）`);
      else if (!found.includes(id)) warn(`没有检测到 ${CLIENTS[id].label}，已跳过`);
      else connectOne(id);
    }
    return;
  }
  step('接入 AI 客户端');
  if (!found.length) {
    warn('没有检测到 Claude 桌面版、Claude Code 或 DeepSeek Harness。不接入也可以直接用菜单里的「生成图片」。');
    return showManualConfig();
  }
  for (const id of found) {
    const c = CLIENTS[id];
    if (await yes(c.connected() ? `${c.label} 已接入，重新写入配置？` : `检测到 ${c.label}，要接入吗？`, !c.connected())) connectOne(id);
  }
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
  fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });
  if (!shell('npm run --silent build')) return bad('编译失败，请把上面的报错发到 GitHub Issues'), false;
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

function showLogin() {
  say(dim('正在后台检查登录状态（约 10～40 秒，不会弹出窗口）……'));
  const login = cliJson(['status', '--check', '--json'])?.login;
  if (!login) return bad('检查失败，请稍后在菜单里再试一次'), {};
  for (const p of ['chatgpt', 'gemini']) say(`  ${NAME[p].padEnd(8)} ${LOGIN_ZH[login[p]] ?? login[p]}`);
  return login;
}

async function doLogin(preset) {
  const which =
    preset ??
    (await choose('要登录哪个平台？（需要你自己的账号，密码只在官网页面里输入）', [
      ['chatgpt', 'ChatGPT（OpenAI）'],
      ['gemini', 'Gemini（Google）'],
      ['all', '两个都登录（推荐：一个额度用完会自动切换到另一个）'],
      ['none', '暂时不登录'],
    ], 3));
  if (which === 'none') return;
  // The platform the user picked goes first; with both, the default order (ChatGPT first) applies.
  cli(['config', '--provider', which === 'all' ? 'auto' : which], true);
  say(`\n接下来会打开一个浏览器窗口：
  1. 在网页里正常登录 ${which === 'all' ? 'ChatGPT 和 Gemini（两个标签页）' : NAME[which]}
  2. ${bold('登录完成后，把这个浏览器窗口关掉')}，这里会自动继续`);
  if (preset === undefined) await readLine('准备好后按回车打开浏览器 ');
  if (!cli(['login', '-P', which], 'stdout').ok) return warn('登录窗口没有正常打开，可以稍后在菜单里重试');
  const login = showLogin();
  const missing = (which === 'all' ? ['chatgpt', 'gemini'] : [which]).filter((p) => login[p] !== 'logged_in');
  if (missing.length) warn(`${missing.map((p) => NAME[p]).join('、')} 还没有登录成功，可以在菜单里选「登录账号」重试`);
  else ok('登录成功');
}

async function doPolish(preset) {
  const now = settings().promptPolish;
  const on =
    preset !== undefined
      ? preset === 'on'
      : (await choose(`提示词润色${now === undefined ? '' : `（当前：${now ? '开启' : '关闭'}）`}`, [
          [true, '开启：你只写一句话，由 ChatGPT / Gemini 先扩写成完整的画面描述再出图（推荐新手）'],
          [false, '关闭：原样使用你写的提示词'],
        ], now === false ? 2 : 1));
  if (cli(['config', '--polish', on ? 'on' : 'off'], true).ok) ok(`提示词润色已${on ? '开启' : '关闭'}${Object.values(CLIENTS).some((c) => c.connected()) ? '（已接入的客户端重启后生效）' : ''}`);
  else bad('设置保存失败');
}

async function doInstall(opt = {}) {
  const fresh = !installed();
  step('1/5 检查环境');
  ok(`Node.js ${process.versions.node}`);
  step('2/5 安装依赖并编译');
  if (!installDeps() || !build() || !checkBrowser()) return false;
  step('3/5 提示词润色');
  if (opt.polish || fresh || settings().promptPolish === undefined) await doPolish(opt.polish);
  else ok(`保持当前设置：${settings().promptPolish ? '开启' : '关闭'}`);
  step('4/5 登录账号');
  const profiles = path.join(APP_HOME, 'profiles');
  const hasProfile = fs.existsSync(profiles) && fs.readdirSync(profiles).length > 0;
  if (opt.login) await doLogin(opt.login);
  else if (hasProfile && Object.values(showLogin()).includes('logged_in')) ok('沿用已有的登录');
  else await doLogin();
  step('5/5 接入 AI 客户端');
  await doConnect(opt.connect);
  if (WIN && !opt['no-shortcut'] && (await yes('在桌面创建「管理菜单」快捷方式？'))) createShortcut();
  say(`\n${green(bold('部署完成！'))} 在 Claude 等客户端里说「画一张……」，或在菜单里选「生成图片」。`);
  return true;
}

async function doGenerate() {
  const prompt = await readLine('想画什么？（直接回车使用示例） ');
  say(dim('正在后台生成，约 30 秒～4 分钟，请不要关闭窗口……'));
  // On failure the CLI prints the reason and the recovery steps on stderr.
  const r = cli(['gen', '--json', `--prompt=${prompt || '一只戴着墨镜的橘猫在海边冲浪，插画风'}`], 'stdout');
  if (!r.ok) return;
  const result = JSON.parse(r.out);
  ok(`${NAME[result.actualProvider] ?? result.actualProvider} 已生成 ${result.savedFiles.length} 张图片：`);
  for (const f of result.savedFiles) say(`  ${f}`);
  if (result.fallbackReason) warn(`自动切换了平台：${result.fallbackReason}`);
  if (WIN && (await yes('打开看看吗？'))) spawnSync('explorer.exe', [result.savedFiles[0]]);
}

function doStatus() {
  if (!installed()) return warn('还没有安装，请先选择「一键安装」');
  showLogin();
  const s = cliJson(['status', '--json']);
  if (!s) return;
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

/** Replace the program files with the latest ZIP from GitHub (installs without git). */
function downloadLatest() {
  const sys = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-update-'));
  try {
    const zip = path.join(tmp, 'main.zip');
    const proxy = process.env.PROXY_SERVER || systemProxy();
    const get = spawnSync(sys('curl.exe'), ['-fL', '--retry', '2', '--connect-timeout', '20', ...(proxy ? ['--proxy', proxy] : []), '-o', zip, ZIP_URL], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (get.status !== 0) throw new Error('下载失败，请检查网络 / 代理');
    const out = path.join(tmp, 'files');
    fs.mkdirSync(out);
    if (spawnSync(sys('tar.exe'), ['-xf', zip, '-C', out], { stdio: 'ignore' }).status !== 0) throw new Error('解压失败');
    const src = path.join(out, fs.readdirSync(out)[0] ?? '');
    if (readJson(path.join(src, 'package.json'))?.name !== 'web-image-bridge' || !exists(src, 'scripts', 'setup.mjs')) throw new Error('下载的内容不完整');
    // Source folders are replaced as a whole, so files deleted upstream do not stay behind.
    for (const d of ['src', 'config', 'scripts', 'templates', 'test']) if (exists(src, d)) fs.rmSync(path.join(ROOT, d), { recursive: true, force: true });
    fs.cpSync(src, ROOT, { recursive: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function doUpdate() {
  step('更新');
  if (exists(ROOT, '.git')) {
    if (!shell('git pull --ff-only')) return bad('git pull 失败：本地有改动，或网络不通');
  } else if (WIN) {
    try {
      downloadLatest();
    } catch (e) {
      return bad(`更新失败：${e.message}。也可以到 ${REPO} 重新下载 ZIP，解压后覆盖本目录`);
    }
  } else {
    return warn('请重新下载最新的 ZIP 覆盖本目录，再运行一次安装');
  }
  if (installDeps() && build()) ok(`已更新到 ${version()}。已接入的客户端重启后生效。`);
}

function tryRemove(target, label) {
  if (!fs.existsSync(target)) return true;
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    ok(`已删除${label}`);
    return true;
  } catch (e) {
    bad(`${label}没有删干净（${e.code}）：请退出 Claude 等客户端后再卸载一次。位置：${target}`);
    return false;
  }
}

async function doUninstall(opt = {}) {
  step('卸载');
  say('会断开已接入的 AI 客户端，并删除依赖和编译文件。已经生成的图片不会动。');
  if (!opt.yes && !(await yes('确定卸载吗？', false))) return false;
  const wipe =
    opt['remove-data'] ??
    (opt.yes ? false : await yes('同时删除保存的登录状态、设置和日志吗？（以后再用需要重新登录）', false));
  if (built()) cli(['stop'], true);
  for (const c of Object.values(CLIENTS)) {
    try {
      if (c.found() && c.disconnect()) ok(`已从 ${c.label} 移除`);
    } catch (e) {
      bad(`${c.label}：${e.message}`);
    }
  }
  if (WIN && removeShortcut()) ok('已删除桌面快捷方式');
  let clean = true;
  if (wipe) clean = tryRemove(APP_HOME, '登录状态、设置和日志') && clean;
  else if (fs.existsSync(APP_HOME)) say(dim(`登录状态和设置保留在 ${APP_HOME}`));
  clean = tryRemove(path.join(ROOT, 'dist'), '编译文件') && clean;
  clean = tryRemove(path.join(ROOT, 'node_modules'), '依赖') && clean;
  if (clean) say(`\n${green(bold('卸载完成。'))} 最后把这个文件夹删掉即可：${ROOT}`);
  return true;
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

function banner() {
  const s = settings();
  const inst = installed();
  const connected = Object.values(CLIENTS).filter((c) => c.connected()).map((c) => c.label);
  say(`\n${bold('web-image-bridge')} ${dim(`v${version()}`)}  用你自己的 ChatGPT / Gemini 账号生图`);
  say(dim('────────────────────────────────────────────'));
  say(`  安装状态   ${inst ? green('已安装') : yellow('未安装')}`);
  if (!inst) return;
  say(`  优先平台   ${s.preferredProvider ? NAME[s.preferredProvider] : '自动（ChatGPT 优先）'}`);
  say(`  提示词润色 ${s.promptPolish ? '开启' : '关闭'}`);
  say(`  已接入     ${connected.join('、') || '无'}`);
}

async function menu() {
  for (;;) {
    banner();
    const inst = installed();
    const action = await choose('请选择', inst
      ? [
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
    if (action === 'uninstall' && gone) return;
  }
}

const ACTIONS = {
  install: doInstall,
  login: (o) => doLogin(o?.login),
  polish: (o) => doPolish(o?.polish),
  connect: (o) => doConnect(o?.connect),
  generate: doGenerate,
  status: doStatus,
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
      yes: { type: 'boolean', short: 'y' },
    },
  });
  const oneOf = (name, list) => {
    if (values[name] !== undefined && !list.includes(values[name])) throw new Error(`--${name} 只能是 ${list.join(' | ')}`);
  };
  oneOf('login', ['chatgpt', 'gemini', 'all', 'none']);
  oneOf('polish', ['on', 'off']);
  const [command] = positionals;
  if (!command) return menu();
  if (!Object.hasOwn(ACTIONS, command)) throw new Error(`未知命令 ${command}（可选 ${Object.keys(ACTIONS).join('、')}）`);
  if (['login', 'polish', 'connect', 'generate'].includes(command) && !installed()) throw new Error('还没有安装，请先运行一次安装');
  if ((await ACTIONS[command](values)) === false && command === 'install') process.exitCode = 1;
}

main()
  .catch((e) => {
    if (e instanceof Cancelled) return say();
    bad(e.message);
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
