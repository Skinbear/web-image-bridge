#!/usr/bin/env node
/**
 * 一键部署菜单 / setup menu. Uses Node built-ins only: it runs before `npm install`.
 *
 *   node scripts/setup.mjs                 menu
 *   node scripts/setup.mjs install [--login chatgpt|gemini|flow|muse|all|none] [--polish on|off] [--connect claude,claude-code,dsh,chatgpt,antigravity,kimi-code|none] [--no-shortcut]
 *   node scripts/setup.mjs uninstall [--yes] [--keep-data]
 *   node scripts/setup.mjs studio | login | polish | connect | generate | video | status | check-update | update
 *
 * "install" can be repeated at any time. It connects every client it finds and asks only which account to sign in to.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as apps from './lib/apps.mjs';
import * as clients from './lib/clients.mjs';
import { installPlugin, pluginState, removePlugin } from './lib/dsh-plugin.mjs';
import { antigravityApp, chatgptSidebarSupported, desktopSidebar } from './lib/sidebars.mjs';
import { hasPrebuiltBundle, sourceToRecycle } from './lib/source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const CLI = path.join(DIST, 'cli.js');
const SERVER = path.join(DIST, 'mcp-server.js');
const HOME = os.homedir();
/** The command that the README had before 0.6.0 was for PowerShell. In cmd.exe it made this folder, name and all. */
const STRAY = path.join(HOME, '$HOME', 'web-image-bridge;');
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
/** Somebody is there: other programs are only opened or closed then. */
const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);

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
const hasCommand = (name) => spawnSync(WIN ? `where ${name}` : `command -v ${name}`, { shell: true, windowsHide: true, stdio: 'ignore' }).status === 0;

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
function claudeFiles() {
  let dirs = claudeDirs().filter((d) => fs.existsSync(d));
  // Installed, but never opened: every version still reads this folder.
  if (WIN && !dirs.length) {
    const local = process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local');
    const store = exists(local, 'Packages') && fs.readdirSync(path.join(local, 'Packages')).some((d) => /^claude_/i.test(d));
    if (store || exists(local, 'AnthropicClaude')) dirs = [path.join(process.env.APPDATA ?? path.join(HOME, 'AppData', 'Roaming'), 'Claude')];
  }
  return dirs.map((d) => path.join(d, 'claude_desktop_config.json'));
}
/** Claude keeps a log for each server. */
function removeClaudeLogs() {
  for (const dir of claudeDirs().map((d) => path.join(d, 'logs')).filter((d) => fs.existsSync(d))) {
    for (const name of fs.readdirSync(dir).filter((n) => n.startsWith(`mcp-server-${clients.SERVER_NAME}`) && n.endsWith('.log'))) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}
const DSH_DIR = process.env.DSH_HOME || path.join(HOME, '.dsh');
const DSH_FILE = path.join(DSH_DIR, 'cordis.patch.yml');
const SKILL = path.join(ROOT, 'templates', 'SKILL.md');
const CLAUDE_CODE_FILE = path.join(HOME, '.claude.json');
const CLAUDE_CODE_SKILLS = path.join(HOME, '.claude', 'skills');

/** Adds 「生图工作室」 to the sidebar of DeepSeek Harness. Only these two profiles have a window. */
const DSH_PLUGIN = path.join(ROOT, 'dsh-plugin');
const dshProfile = (name) => path.join(DSH_DIR, 'profiles', name);
const dshProfiles = () => ['desktop', 'web'].filter((p) => exists(dshProfile(p), 'package.json'));
let harness;
/** The installed program: { cli, exe }, or null. */
const findHarness = () => (harness === undefined ? (harness = apps.findHarness()) : harness);
/** Its command for one profile, as a function that tells whether it worked. null when there is no such command. */
function dshCommand(profile, output = []) {
  // The one that came with the program first: only it may change the profile of the program.
  const program = findHarness()?.cli ?? (hasCommand('dsh') ? 'dsh' : null);
  if (!program) return null;
  return ([verb, what, ...rest]) => {
    // Paths are given as variables: a .cmd file needs a shell, and the shell must not read them.
    const [command, target] = WIN ? ['"%WIB_DSH%"', '"%WIB_TARGET%"'] : ['"$WIB_DSH"', '"$WIB_TARGET"'];
    const r = spawnSync([command, 'plugin', '--profile', profile, verb, target, ...rest].join(' '), {
      cwd: ROOT, shell: true, encoding: 'utf-8', windowsHide: true, timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WIB_DSH: program, WIB_TARGET: what },
    });
    output.push(`${r.stdout ?? ''}${r.stderr ?? ''}`.trim());
    return r.status === 0;
  };
}

/** The profile is made when the program is opened for the first time. */
async function openHarnessOnce() {
  const exe = findHarness()?.exe;
  if (!interactive || !exe || dshProfiles().length) return;
  say(dim('DeepSeek Harness 还没有打开过，正在打开它来完成初始化（最多等 1 分钟）……'));
  apps.launch(exe);
  for (let i = 0; i < 60 && !dshProfiles().length; i++) await new Promise((r) => setTimeout(r, 1000));
}

/** Returns what the user should know. */
function addDshPlugin() {
  const profiles = dshProfiles();
  if (!profiles.length) return 'DeepSeek Harness 还没有打开过：打开一次，再运行一次安装，左侧栏就会有「生图工作室」。';
  for (const profile of profiles) {
    const output = [];
    try {
      installPlugin(dshProfile(profile), DSH_PLUGIN, dshCommand(profile, output));
    } catch (e) {
      say(dim(output.join('\n')));
      throw new Error(`对话里的生图工具已接入，但侧栏插件没有装上（${e.message}）。可以在 DeepSeek Harness 里打开「插件」→「添加插件」，填入 ${DSH_PLUGIN}`);
    }
  }
  return '左侧栏会出现「生图工作室」。';
}

// ChatGPT desktop includes Codex. The Windows Store build may not put the CLI on PATH.
const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const codexDir = process.env.CODEX_HOME || path.join(HOME, '.codex');
const codexFile = path.join(codexDir, 'config.toml');
const codexSkills = path.join(codexDir, 'skills');
let bundled;
function desktopCodex() {
  if (bundled !== undefined) return bundled;
  if (process.platform === 'darwin') {
    for (const dir of [path.join(path.sep, 'Applications'), path.join(HOME, 'Applications')]) {
      for (const app of ['ChatGPT.app', 'Codex.app']) {
        const exe = path.join(dir, app, 'Contents', 'Resources', 'codex');
        if (fs.existsSync(exe)) return bundled = exe;
      }
    }
    return bundled = null;
  }
  const app = apps.powershell('(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation').out;
  const exe = app && path.join(app, 'app', 'resources', 'codex.exe');
  bundled = exe && fs.existsSync(exe) ? exe : null;
  return bundled;
}

// Use current user-level paths. An older installation with only a legacy file keeps its existing target.
const geminiDir = path.join(HOME, '.gemini');
const agyDir = path.join(geminiDir, 'config');
const oldAgy = path.join(geminiDir, 'antigravity');
const agyConfig = !exists(agyDir, 'mcp_config.json') && exists(oldAgy, 'mcp_config.json') ? oldAgy : agyDir;
const kimiDir = process.env.KIMI_CODE_HOME || path.join(HOME, '.kimi-code');
const oldKimi = path.join(HOME, '.kimi');
const kimiConfig = !process.env.KIMI_CODE_HOME && !exists(kimiDir) && exists(oldKimi, 'mcp.json') ? oldKimi : kimiDir;

function sidebar(id, removing = false) {
  if (id !== 'chatgpt' && id !== 'antigravity') return;
  if (!removing && (!exists(DIST, 'sidebar-server.js') || !exists(DIST, 'ui', 'sidebar.html'))) return;
  const program = id === 'chatgpt' && desktopCodex();
  if (id === 'chatgpt' && (!program || (!removing && !chatgptSidebarSupported(program)))) return;
  if (id === 'antigravity' && !removing && !antigravityApp(localAppData, HOME)) return;
  return desktopSidebar(id, { root: ROOT, codexFile, agyDir, program, version: version() });
}

function jsonAgent(label, found, dir, name, defaults) {
  const file = path.join(dir, name);
  const skills = path.join(dir, 'skills');
  return {
    label, found, skills,
    connected: () => clients.jsonConnected(file),
    connect() {
      clients.jsonConnect(file, process.execPath, SERVER, { defaults });
      clients.installSkill(skills, SKILL);
    },
    disconnect() {
      const removed = clients.jsonDisconnect(file);
      return clients.removeSkill(skills) || removed;
    },
    after: `重新打开 ${label}`,
  };
}

const CLIENTS = {
  chatgpt: {
    label: 'ChatGPT 桌面版 / Codex',
    found: () => fs.existsSync(codexDir) || hasCommand('codex') || !!desktopCodex(),
    skills: codexSkills,
    connected: () => clients.codexConnected(codexFile),
    noSidebar: () => {
      const plugin = sidebar('chatgpt');
      return plugin && !fs.existsSync(plugin.dir);
    },
    connect() {
      clients.codexConnect(codexFile, process.execPath, SERVER, desktopCodex());
      clients.installSkill(codexSkills, SKILL);
    },
    disconnect() {
      const removed = clients.codexDisconnect(codexFile, clients.codexConnected(codexFile) ? desktopCodex() : null);
      return clients.removeSkill(codexSkills) || removed;
    },
    after: '重新打开 ChatGPT 桌面版或 Codex，并新建本地会话',
  },
  antigravity: {
    ...jsonAgent('Antigravity', () => exists(agyDir) || exists(oldAgy) ||
      exists(geminiDir, 'antigravity-cli') || exists(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe') ||
      antigravityApp(localAppData, HOME) ||
      hasCommand('agy') || hasCommand('antigravity'), agyConfig, 'mcp_config.json', { timeoutSeconds: 600 }),
    noSidebar: () => {
      const plugin = sidebar('antigravity');
      return plugin && !fs.existsSync(plugin.dir);
    },
  },
  'kimi-code': jsonAgent('Kimi Code', () => exists(kimiConfig) || exists(localAppData, 'Programs', 'Kimi Code', 'Kimi Code.exe') ||
    hasCommand('kimi'), kimiConfig, 'mcp.json', { toolTimeoutMs: 600000 }),
  claude: {
    label: 'Claude 桌面版',
    found: () => claudeFiles().length > 0,
    // An older folder may still be there: only the current one counts, and it is not known which that is.
    connected: () => claudeFiles().length > 0 && claudeFiles().every(clients.jsonConnected),
    connect: () => {
      for (const f of claudeFiles()) clients.jsonConnect(f, process.execPath, SERVER);
      return '想在左侧栏打开「生图工作室」：在 Claude 的 Code 页新建会话，说「把生图工作室放到侧栏」。';
    },
    disconnect: () => {
      const removed = claudeFiles().map(clients.jsonDisconnect).some(Boolean);
      removeClaudeLogs();
      return removed;
    },
    after: '完全退出 Claude（右下角托盘图标 → 退出）再重新打开',
    // It may be working on something for a long time: closing it is not the default.
    restart: { yes: false, open: () => apps.openLink('claude://') },
    left: '如果 Claude 左侧栏里有「生图工作室」页面，请在 Claude 里取消固定或删除它。',
  },
  'claude-code': {
    label: 'Claude Code（命令行）',
    skills: CLAUDE_CODE_SKILLS,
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
    skills: path.join(DSH_DIR, 'skills'),
    found: () => fs.existsSync(DSH_DIR) || !!findHarness(),
    connected: () => clients.dshConnected(DSH_FILE),
    noSidebar: () => dshProfiles().some((p) => pluginState(dshProfile(p), DSH_PLUGIN) !== 'ready'),
    connect: async () => {
      await openHarnessOnce();
      clients.dshConnect(DSH_FILE, process.execPath, SERVER);
      clients.installSkill(path.join(DSH_DIR, 'skills'), SKILL);
      return addDshPlugin();
    },
    disconnect: () => {
      const plugins = dshProfiles().filter((p) => pluginState(dshProfile(p), DSH_PLUGIN) !== 'none');
      const removed = [clients.removeSkill(path.join(DSH_DIR, 'skills')), clients.dshDisconnect(DSH_FILE)].some(Boolean);
      try {
        for (const p of plugins) removePlugin(dshProfile(p), dshCommand(p));
      } catch (e) {
        throw new Error(`侧栏插件没有移除（${e.message}）。请在 DeepSeek Harness 的「插件」里卸载「生图工作室」`);
      }
      return removed || plugins.length > 0;
    },
    after: '重启 DeepSeek Harness',
    restart: { yes: true, folder: () => (findHarness() ? path.dirname(findHarness().exe) : null), open: () => apps.launch(findHarness().exe) },
  },
};

function parseClients(value) {
  if (value === undefined) return undefined;
  const aliases = new Map([['codex', 'chatgpt'], ['kimi', 'kimi-code']]);
  const ids = [...new Set(value.split(',').map((id) => aliases.get(id.trim()) ?? id.trim()))];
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

/** `ids`: these. `ask: false`: every client on this computer, without a question. */
async function doConnect(ids, { ask = !ids } = {}) {
  const preset = !!ids;
  ids ??= Object.keys(CLIENTS).filter((id) => CLIENTS[id].found());
  if (ask) step('接入 AI 客户端');
  if (!preset && !ids.length) {
    warn('没有检测到支持自动接入的 AI 客户端。不接入也可以直接用「生图工作室」。以后装了客户端，再运行一次安装就会接上。');
    if (ask) showManualConfig();
  }
  let complete = true;
  const connected = [];
  for (const id of ids) {
    const c = CLIENTS[id];
    const isNew = !c.connected() || !!c.noSidebar?.();
    if (ask) {
      const todo = !c.connected() ? `检测到 ${c.label}，要接入吗？` : isNew ? `${c.label} 已接入，但左侧栏里还没有「生图工作室」。现在加上吗？` : '';
      if (!(await yes(todo || `${c.label} 已接入，重新写入配置？`, !!todo))) continue;
    }
    try {
      if (preset && !c.found()) throw new Error('没有检测到该客户端');
      const note = await c.connect();
      ok(`已接入 ${c.label}`);
      if (note) say(`  ${note}`);
      connected.push({ id, isNew });
      // A CLI-only client or a disabled plugin manager must never block the chat tools.
      try {
        const plugin = sidebar(id);
        if (plugin) {
          plugin.install();
          say(`  ${plugin.note}`);
        }
      } catch (e) {
        warn(`${c.label} 的侧栏已跳过（${e.message}），对话工具仍可用。`);
      }
    } catch (e) {
      complete = bad(`接入 ${c.label} 失败：${e.message}`);
    }
  }
  return { complete, connected };
}

/** Clients read their configuration only when they start. */
async function restartClients(ids, write) {
  const current = [];
  for (const id of ids) {
    const c = CLIENTS[id];
    const folder = c.restart?.folder?.();
    const state = interactive && c.restart && folder !== null ? apps.appState(id, folder) : null;
    if (state === 'stopped') {
      current.push(id);
      continue;
    }
    // 'inside': this window belongs to the program that would be closed.
    if (state !== 'running' || !(await yes(`${c.label} 正在运行，重启后才会生效。现在重启它吗？（进行中的对话会中断）`, c.restart.yes))) {
      warn(`请${c.after}，改动才会生效`);
      continue;
    }
    say(dim(`正在关闭 ${c.label}……`));
    if (!apps.closeApp(id, folder)) {
      warn(`${c.label} 没有关掉，请手动${c.after}`);
      continue;
    }
    // It may have saved its settings once more while it closed.
    await write(c);
    c.restart.open();
    ok(`已重新打开 ${c.label}`);
    current.push(id);
  }
  return current;
}

/** Only Claude itself can put a page into its sidebar. The link fills in the request, the user sends it. */
const askClaude = (text) => apps.openLink(`claude://code/new?q=${encodeURIComponent(text)}`);

async function finishClients(connected) {
  const current = await restartClients(connected.map((c) => c.id), (c) => c.connect());
  if (!connected.some((c) => c.id === 'claude' && c.isNew) || !current.includes('claude')) return;
  if (!(await yes('把「生图工作室」放进 Claude 左侧栏吗？（会打开 Claude 并填好一句话，你按回车发送就行）'))) return;
  askClaude('把生图工作室放到侧栏');
  ok('已打开 Claude。在输入框里按一下回车，等它做好就会出现在左侧栏');
}

// ---------------------------------------------------------------------------
// desktop shortcut (Windows)
// ---------------------------------------------------------------------------

/** WIB_DESKTOP replaces the real desktop folder in tests. */
const DESKTOP_PS = "$d = if ($env:WIB_DESKTOP) { $env:WIB_DESKTOP } else { [Environment]::GetFolderPath('Desktop') }; $p = Join-Path $d $env:WIB_LNK;";

function createShortcut() {
  const r = apps.powershell(
    `${DESKTOP_PS} $s = (New-Object -ComObject WScript.Shell).CreateShortcut($p); $s.TargetPath = $env:WIB_BAT; $s.WorkingDirectory = $env:WIB_ROOT; $s.Save()`,
    { WIB_LNK: SHORTCUT, WIB_BAT: path.join(ROOT, 'install.bat'), WIB_ROOT: ROOT },
  );
  if (r.ok) ok(`桌面上已创建「${SHORTCUT.replace('.lnk', '')}」，以后双击它就能打开这个菜单`);
  else warn('桌面快捷方式创建失败，可以直接双击安装目录里的 install.bat');
}
const removeShortcut = () => apps.powershell(`${DESKTOP_PS} if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p; 'removed' }`, { WIB_LNK: SHORTCUT }).out === 'removed';

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

function installDeps(runtimeOnly = false) {
  if (depsReady()) return ok('依赖已是最新'), true;
  say(dim('正在下载依赖，通常需要 1～3 分钟……'));
  const cmd = `npm ci ${runtimeOnly ? '--omit=dev' : '--include=dev'} --no-audit --no-fund --loglevel=error`;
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
const NAME = { chatgpt: 'ChatGPT', gemini: 'Gemini', flow: 'Flow', muse: 'Muse' };
/** What one gets from them. Pictures do not need them, so it is no failure when nobody signs in to them. */
const EXTRA = { flow: '多一个不用积分的图片渠道，也能用账号积分生成视频', muse: '多一个生成视频和图片的渠道' };
const hasProfile = () => {
  const dir = path.join(APP_HOME, 'profiles');
  return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
};

function showStatus(which = 'all') {
  say(dim('正在后台检查登录状态（约 10～40 秒，不会弹出窗口）……'));
  const status = cliJson(['status', '--check', '--json', ...(which === 'all' ? [] : ['-P', which])]);
  if (!status?.login) return bad('检查失败，请稍后在菜单里再试一次');
  for (const [p, label] of Object.entries(NAME)) {
    if (which !== 'all' && p !== which) continue;
    const skipped = which === 'all' && EXTRA[p] && status.login[p] === 'logged_out';
    const credits = p === 'flow' && status.login[p] === 'logged_in' ? status.flow?.credits?.amount : undefined;
    say(`  ${label.padEnd(8)} ${skipped ? dim(`未登录（可选，${EXTRA[p]}）`) : LOGIN_ZH[status.login[p]] ?? status.login[p]}${credits === undefined ? '' : `（剩余 ${credits} 积分）`}`);
  }
  return status;
}

async function doLogin(preset) {
  const which =
    preset ??
    (await choose('要登录哪个平台？（需要你自己的账号，密码只在官网页面里输入）', [
      ['chatgpt', 'ChatGPT（OpenAI）：图片'],
      ['gemini', 'Gemini（Google）：图片和视频（个人账号生成视频需要 Google AI 会员）'],
      ['flow', 'Flow（Google，flow.google.com）：图片不用积分，视频要用账号里的积分'],
      ['muse', 'Muse（Meta，muse.ai）：视频和图片'],
      ['all', '全部登录（额度用完时可自动切换；Flow 和 Muse 可以跳过）'],
      ['none', '暂时不登录'],
    ], 1));
  if (which === 'none') return true;
  // The platform the user picked goes first; with all of them, the default order (ChatGPT first) applies.
  // Who adds Flow or Muse keeps the platform for pictures.
  if ((!EXTRA[which] || !hasProfile()) && !cli(['config', '--provider', which === 'all' ? 'auto' : which]).ok) return bad('图片默认渠道保存失败');
  const all = which === 'all';
  say(`\n${all ? `每个平台使用自己的浏览器窗口，会按 ${Object.values(NAME).join('、')} 的顺序依次打开` : '正在打开一个浏览器窗口'}：
  1. 在网页里正常登录${all ? '，不需要的平台可以跳过' : ` ${NAME[which]}`}
  2. ${bold('登录完成后，把这个浏览器窗口关掉')}，${all ? '下一个会自动打开。要跳过一个平台，也是直接关掉它的窗口' : '这里会自动继续'}`);
  if (!cli(['login', '-P', which]).ok) return bad('登录窗口没有正常打开，可以稍后在菜单里重试');
  const status = showStatus(which);
  if (!status) return false;
  const asked = all ? Object.keys(NAME).filter((p) => !EXTRA[p]) : [which];
  const missing = asked.filter((p) => status.login[p] !== 'logged_in');
  const names = missing.map((p) => NAME[p]).join('、');
  if (missing.length === asked.length) return bad(`${names} 还没有登录成功，可以在菜单里选「登录账号」重试`);
  ok('登录成功');
  if (missing.length) say(dim(`  ${names} 还没有登录，需要时在菜单里选「登录账号」`));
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
  ok(`提示词润色已${on ? '开启' : '关闭'}，对 AI 对话立即生效。工作台总是原样发送你写的提示词`);
  return true;
}

async function doInstall(opt = {}) {
  step('1/4 检查环境');
  ok(`Node.js ${process.versions.node}`);
  const prebuilt = built() && hasPrebuiltBundle(ROOT);
  step(prebuilt ? '2/4 安装运行依赖' : '2/4 安装依赖并编译');
  if (!installDeps(prebuilt)) return false;
  if (prebuilt) fs.writeFileSync(path.join(DIST, 'node-path.txt'), process.execPath, 'utf-8');
  else if (!build()) return false;
  if (!checkBrowser()) return false;
  if (updateNotes().run) noteUpdate({ run: undefined }); // Repairs an update that did not work out.
  const saved = settings().promptPolish;
  // "On" suits those who do not know the setting. It can be changed at any time.
  const settingsOk = (!opt.polish && saved !== undefined) || (await doPolish(opt.polish ?? 'on'));
  step('3/4 接入 AI 客户端');
  const { complete, connected } = await doConnect(opt.connect, { ask: false });
  if (WIN && !opt['no-shortcut']) createShortcut();
  removeStray();
  // Last, because only this needs the user: whoever gives up here has everything else.
  step('4/4 登录账号');
  let loginOk = true;
  if (!opt.login && hasProfile() && Object.values(showStatus()?.login ?? {}).includes('logged_in')) ok('沿用已有的登录');
  else {
    try {
      loginOk = await doLogin(opt.login);
    } catch (e) {
      if (!(e instanceof Cancelled)) throw e;
      loginOk = bad('还没有登录');
    }
  }
  if (connected.length) await finishClients(connected);
  if (!loginOk || !complete || !settingsOk) return bad('程序已安装，部分步骤未完成。可以从菜单里单独重试，也可以再运行一次安装。');
  say(`\n${green(bold('部署完成！'))} 在已接入的 Agent 里说「画一张……」，或双击桌面的「管理菜单」打开生图工作室。`);
  if (interactive && opt.login !== 'none') doStudio();
  return true;
}

function doStudio() {
  if (!cli(['studio']).ok) return bad('生图工作室没有打开。可以先选「重新安装 / 修复」，再试一次');
  ok('已在浏览器里打开生图工作室');
}

async function doGenerate(video = false) {
  const { videoProviders, flow } = (video && cliJson(['status', '--json'])) || {};
  if (videoProviders?.[0] === 'flow') {
    const left = flow.credits ? `，上次查到还剩 ${flow.credits.amount}` : '';
    if (!(await yes(`这次由 Flow 生成，会用掉账号里的积分（最多 ${flow.maxCreditsPerCall}${left}）。继续吗？`))) {
      return say(dim('没有生成。要换成不用积分的渠道：打开生图工作室，在「设置」里选视频默认渠道'));
    }
  }
  const prompt = await readLine(video ? '想看什么样的视频？（直接回车使用示例） ' : '想画什么？（直接回车使用示例） ');
  say(dim(`正在后台生成，约 ${video ? '1～5 分钟' : '30 秒～4 分钟'}，请不要关闭窗口……`));
  // On failure the CLI prints the reason and the recovery steps on stderr.
  const example = video ? '一只橘猫在海边冲浪，镜头跟着它越过浪尖' : '一只戴着墨镜的橘猫在海边冲浪，插画风';
  const result = cliJson([video ? 'video' : 'gen', '--json', `--prompt=${prompt || example}`]);
  if (!result) return false;
  ok(`${NAME[result.actualProvider] ?? result.actualProvider} 已生成 ${result.savedFiles.length} ${video ? '段视频' : '张图片'}：`);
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
  for (const { skills: dir } of Object.values(CLIENTS)) {
    if (!dir || !exists(dir, clients.SERVER_NAME, 'SKILL.md')) continue;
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
    const protectedDirs = [ROOT, HOME, settings().outputDir, process.env.WEB_IMAGE_OUTPUT_DIR, process.env.WIB_OUTPUT_DIR, process.env.WEB_VIDEO_OUTPUT_DIR];
    const dir = fs.realpathSync(target);
    if (!fs.lstatSync(target).isDirectory()) return bad(`不是普通目录，已保留：${target}`);
    for (const value of protectedDirs) {
      if (typeof value !== 'string' || !value) continue;
      const folder = path.resolve(ROOT, value);
      if (!fs.existsSync(folder)) continue;
      const relative = path.relative(dir, fs.realpathSync(folder));
      if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
        return bad(`目录中包含图片保存位置、视频保存位置、安装目录或用户主目录，已保留：${target}`);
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
function recycleSource(root = ROOT, label = '安装目录和源码') {
  try {
    if (!sourceToRecycle(root, HOME)) {
      warn(`安装目录有改动、其他文件或无法确认是原版，已保留。确认不需要后可以自己删除：${root}`);
      return true;
    }
    if (root === ROOT) process.chdir(path.dirname(ROOT));
    if (WIN) {
      const moved = apps.powershell(
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; " +
        "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:WIB_SOURCE, 'OnlyErrorDialogs', 'SendToRecycleBin', 'ThrowException')",
        { WIB_SOURCE: root },
      );
      if (!moved.ok) return bad(`无法移入回收站，请关闭占用安装目录的窗口并重试：${root}`);
    } else if (process.platform === 'darwin') {
      fs.renameSync(root, path.join(HOME, '.Trash', `web-image-bridge-${crypto.randomUUID()}`));
    } else {
      if (spawnSync('gio', ['trash', root], { stdio: 'ignore' }).status !== 0) {
        return bad(`回收站不可用，安装目录已保留：${root}`);
      }
    }
    if (fs.existsSync(root)) return bad(`安装目录未能移入回收站。请关闭占用它的窗口并重试：${root}`);
    ok(`${label}已移入回收站`);
    return true;
  } catch (e) {
    return bad(`安装目录未清理（${e.code ?? '无法检查目录'}），已保留：${root}`);
  }
}

/** A second copy of the program that nobody uses, from the command that did not work in cmd.exe. */
function removeStray() {
  if (ROOT === STRAY || !fs.existsSync(STRAY)) return true;
  const gone = recycleSource(STRAY, '旧命令误建的重复安装目录');
  try {
    fs.rmdirSync(path.dirname(STRAY)); // Only when it is empty.
  } catch {
    // There is something else in it.
  }
  return gone;
}

async function doUninstall(opt = {}) {
  step('卸载');
  const { run } = updateNotes();
  if (run?.status === 'running' && pidAlive(run.pid)) return bad('正在更新程序，请等更新结束后再卸载。');
  say('会从 AI 客户端里移除，并删除依赖、编译文件、配置备份、Skill、日志和桌面快捷方式。已生成的图片和视频会保留。');
  say(`未改动的安装目录（含源码）会移入回收站：${ROOT}`);
  let wipe = !opt['keep-data'];
  if (!opt.yes) {
    const answer = await choose('要怎么卸载？', [
      ['all', '全部清除：登录状态、设置、素材库记录、收藏的提示词也一起删除'],
      ['keep', '保留登录状态、设置和素材库记录，以后再装可以接着用'],
      ['no', '先不卸载'],
    ], 3);
    if (answer === 'no') return;
    wipe &&= answer === 'all';
  }
  let clean = true;
  const removed = [];
  for (const [id, c] of Object.entries(CLIENTS)) {
    try {
      if (sidebar(id, true)?.remove()) ok(`已移除 ${c.label} 的生图工作室侧栏`);
    } catch (e) {
      clean = bad(`${c.label} 侧栏没有移除（${e.message}）`);
    }
    try {
      if (c.disconnect()) {
        ok(`已从 ${c.label} 移除`);
        removed.push(id);
      }
    } catch (e) {
      clean = bad(`${c.label}：${e.message}`);
    }
  }
  // A client that keeps running would start the program again.
  await restartClients(removed, (c) => c.disconnect());
  if (built()) cli(['stop'], 'ignore');
  apps.stopOwn(DIST);
  if (WIN && removeShortcut()) ok('已删除桌面快捷方式');
  clean = tryRemove(DIST, '编译文件') && clean;
  clean = tryRemove(path.join(ROOT, 'node_modules'), '依赖') && clean;
  if (wipe) clean = tryRemove(APP_HOME, '登录状态、设置、素材库记录和日志') && clean;
  else if (fs.existsSync(APP_HOME)) say(dim(`登录状态和设置保留在 ${APP_HOME}`));
  clean = removeStray() && clean;
  if (removed.includes('claude')) {
    if (interactive && (await yes('Claude 左侧栏里放过「生图工作室」吗？要让 Claude 把那个页面也删掉吗？（会打开 Claude 并填好一句话，按回车发送）', false))) {
      askClaude('把侧栏里的「生图工作室」取消固定，并删除这个页面');
    } else say(`  ${CLIENTS.claude.left}`);
  }
  if (clean) clean = recycleSource();
  if (clean) say(`\n${green(bold('卸载完成。'))} Node.js 和 Git 可能还有别的程序在用，没有卸载。`);
  return clean;
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

function banner(inst) {
  say(`\n${bold('web-image-bridge')} ${dim(`v${version()}`)}  用你自己的 ${Object.values(NAME).join(' / ')} 账号生成图片和视频`);
  say(dim('────────────────────────────────────────────'));
  say(`  安装状态     ${inst ? green('已安装') : yellow('未安装')}`);
  if (!inst) return;
  const s = settings();
  const connected = Object.values(CLIENTS).filter((c) => c.connected()).map((c) => c.label);
  say(`  图片默认渠道 ${NAME[s.preferredProvider] ?? '自动（ChatGPT 优先）'}`);
  say(`  视频默认渠道 ${NAME[s.preferredVideoProvider] ?? '自动'}`);
  say(`  提示词润色   ${s.promptPolish ? '开启' : '关闭'}`);
  say(`  已接入       ${connected.join('、') || '无'}`);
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
          ['studio', '打开生图工作室（图片 / 视频 / 素材库 / 设置）'],
          ['generate', '生成图片'],
          ['video', '生成视频（Flow / Muse / Gemini）'],
          ['login', `登录账号（${Object.values(NAME).join(' / ')}）`],
          ['polish', '提示词润色 开 / 关'],
          ['connect', '接入 AI 客户端（ChatGPT / Antigravity / Kimi Code / Claude 等）'],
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
      if (interactive) await readLine('按回车退出 ');
      return;
    }
  }
}

const ACTIONS = {
  install: doInstall,
  studio: doStudio,
  login: (o) => doLogin(o?.login),
  polish: (o) => doPolish(o?.polish),
  connect: async (o) => {
    const { complete, connected } = await doConnect(o?.connect);
    if (connected.length) await finishClients(connected);
    return complete;
  },
  generate: () => doGenerate(),
  video: () => doGenerate(true),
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
      'keep-data': { type: 'boolean' },
      'remove-data': { type: 'boolean' }, // The default since 0.6.0. Older instructions still name it.
      reopen: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
  });
  const oneOf = (name, list) => {
    if (values[name] !== undefined && !list.includes(values[name])) throw new Error(`--${name} 只能是 ${list.join(' | ')}`);
  };
  oneOf('login', [...Object.keys(NAME), 'all', 'none']);
  oneOf('polish', ['on', 'off']);
  values.connect = parseClients(values.connect);
  const [command] = positionals;
  if (positionals.length > 1) throw new Error(`多余参数：${positionals.slice(1).join(' ')}`);
  if (!command) return menu();
  if (!Object.hasOwn(ACTIONS, command)) throw new Error(`未知命令 ${command}（可选 ${Object.keys(ACTIONS).join('、')}）`);
  if (['studio', 'login', 'polish', 'connect', 'generate', 'video'].includes(command) && !installed()) throw new Error('还没有安装，请先运行一次安装');
  if ((await ACTIONS[command](values)) === false) process.exitCode = 1;
}

main()
  .catch((e) => {
    if (e instanceof Cancelled) return say();
    bad(e.message);
    process.exitCode = 1;
  })
  .finally(() => rl?.close());
