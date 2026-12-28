/** Optional desktop MCP Apps. These do not own the user's chat server or their Skill. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withCodexPlugin } from './clients.mjs';

const NAME = 'web-image-bridge-studio';
const MARKET = 'web-image-bridge-local';
const PLUGIN = NAME + '@' + MARKET;
const TITLE = '生图工作室';
const DESCRIPTION = '管理本机的图片与视频，打开工作台和渠道设置';
const MARKER = '.web-image-bridge.sha256';
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const json = (value) => JSON.stringify(value, null, 2) + '\n';

// The Store package carries the desktop version. The bundled CLI has its own numbering.
export const CHATGPT_MIN_VERSION = '26.928.20710';
export function chatgptSidebarSupported(program) {
  if (!program) return false;
  const desktop = path.basename(path.resolve(program, '..', '..', '..'));
  const version = /^OpenAI\.Codex_(\d+\.\d+\.\d+)/i.exec(desktop)?.[1];
  // Other packages are checked by the plugin command and the running host.
  return !version || version.localeCompare(CHATGPT_MIN_VERSION, 'en', { numeric: true }) >= 0;
}

// Only manage the exact files we created. In particular, do not adopt a same-name plugin,
// follow a link or recursively delete a directory supplied by a desktop client.
function signature(dir, names) {
  const h = createHash('sha256');
  for (const name of names) {
    const file = path.join(dir, name);
    for (let parent = path.dirname(file); parent !== dir; parent = path.dirname(parent)) {
      if (!stat(parent)?.isDirectory()) return null;
    }
    if (!stat(file)?.isFile()) return null;
    h.update(name).update('\0').update(fs.readFileSync(file));
  }
  return h.digest('hex');
}

function managed(dir, files) {
  const names = Object.keys(files);
  const marker = path.join(dir, MARKER);
  function check() {
    if (!stat(dir)) return false;
    if (!stat(dir).isDirectory() || !stat(marker)?.isFile() ||
        signature(dir, names) !== fs.readFileSync(marker, 'utf-8').trim()) {
      throw new Error(`保留了同名或已修改的插件目录 ${dir}`);
    }
    return true;
  }
  return {
    check,
    install() {
      const existing = check();
      // Read everything (including the logo) before writing any part of a plugin.
      for (const [file, data] of Object.entries(files)) {
        const target = path.join(dir, file);
        if (existing && fs.readFileSync(target).equals(Buffer.from(data))) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, data, { encoding: 'utf-8', flag: existing ? 'w' : 'wx' });
      }
      const next = signature(dir, names) + '\n';
      if (!existing || fs.readFileSync(marker, 'utf-8') !== next) {
        fs.writeFileSync(marker, next, { encoding: 'utf-8', flag: existing ? 'w' : 'wx' });
      }
    },
    remove() {
      if (!check()) return false;
      const dirs = new Set([dir]);
      for (const file of names) {
        const target = path.join(dir, file);
        fs.unlinkSync(target);
        for (let folder = path.dirname(target); folder !== dir; folder = path.dirname(folder)) dirs.add(folder);
      }
      fs.unlinkSync(marker);
      for (const folder of [...dirs].sort((a, b) => b.length - a.length)) {
        if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
      }
      return true;
    },
  };
}

export function antigravityApp(local, home) {
  const paths = process.platform === 'win32'
    ? [path.join(local, 'Programs'), process.env.ProgramFiles].filter(Boolean).map((p) => path.join(p, 'Antigravity', 'Antigravity.exe'))
    : process.platform === 'darwin'
      ? [path.join(home, 'Applications', 'Antigravity.app'), path.join(path.sep, 'Applications', 'Antigravity.app')]
      : [path.join(path.sep, 'opt', 'Antigravity', 'antigravity'), path.join(path.sep, 'usr', 'share', 'antigravity', 'antigravity')];
  // The older VS Code-based IDE has its own extension mechanism.
  return paths.some((file) => {
    const root = process.platform === 'darwin' ? path.join(file, 'Contents') : path.dirname(file);
    return fs.existsSync(file) && !fs.existsSync(path.join(root, 'resources', 'app', 'product.json'));
  });
}

function codex(program, args) {
  const result = spawnSync(program, ['plugin', ...args], {
    encoding: 'utf-8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error('当前 Codex 无法管理本地插件');
  return result.stdout.replace(/^\uFEFF/, '');
}

function currentMarket(program, dir) {
  const { marketplaces } = JSON.parse(codex(program, ['marketplace', 'list', '--json']));
  const match = marketplaces.find((m) => m.name === MARKET);
  if (match && path.relative(dir, match.root) !== '') throw new Error('已保留其他目录注册的同名插件源');
  return !!match;
}

export function desktopSidebar(client, { root, codexFile, agyDir, version, program }) {
  const server = path.join(root, 'dist', 'sidebar-server.js');
  const logo = path.join(root, 'dsh-plugin', 'icon.png');
  const base = { name: NAME, version, description: DESCRIPTION };
  const icon = 'icon.png';
  if (client === 'antigravity') {
    const dir = path.join(agyDir, 'plugins', NAME);
    const pkg = managed(dir, {
      'plugin.json': json({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', ...base, displayName: TITLE, logo: icon }),
      'mcp_config.json': json({ mcpServers: { studio: { command: process.execPath, args: [server], timeoutSeconds: 600 } } }),
      get [icon]() { return fs.readFileSync(logo); },
    });
    return { ...pkg, dir, note: '重启后，在左侧「插件」或会话侧栏的「+」中打开「生图工作室」。' };
  }
  if (client !== 'chatgpt') throw new Error('不支持的侧栏');
  const dir = path.resolve(path.dirname(codexFile), MARKET);
  const at = (file) => path.join('plugins', NAME, file);
  const pkg = managed(dir, {
    [path.join('.agents', 'plugins', 'marketplace.json')]: json({
      name: MARKET, interface: { displayName: TITLE },
      plugins: [{ name: NAME, source: { source: 'local', path: './plugins/' + NAME },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } }],
    }),
    [at('plugin.json')]: json({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', ...base,
      extensions: { 'com.openai': { interface: {
        displayName: TITLE, shortDescription: DESCRIPTION, capabilities: ['Interactive'], logo: './' + icon,
      } } },
    }),
    [at('mcp.json')]: json({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { [NAME]: { type: 'stdio', command: 'node', args: [server, '--chatgpt'] } },
    }),
    get [at(icon)]() { return fs.readFileSync(logo); },
  });
  const installed = () => JSON.parse(codex(program, ['list', '--marketplace', MARKET, '--json'])).installed
    .find((p) => p.pluginId === PLUGIN);
  function remove() {
    if (!pkg.check()) return false;
    if (currentMarket(program, dir)) {
      if (installed()) codex(program, ['remove', PLUGIN]);
      codex(program, ['marketplace', 'remove', MARKET]);
    }
    return pkg.remove();
  }
  return {
    dir, note: '重启 ChatGPT 桌面版后，从侧栏或会话面板打开「生图工作室」。',
    install: () => withCodexPlugin(codexFile, () => {
      const present = currentMarket(program, dir);
      const ours = pkg.check();
      if (present && !ours) throw new Error('已保留手动注册的同名插件源');
      codex(program, ['add', '--help']);
      pkg.install();
      try {
        if (!present) codex(program, ['marketplace', 'add', dir]);
        codex(program, ['add', PLUGIN]);
        if (!installed()?.enabled) throw new Error('侧栏插件尚未启用');
      } catch (error) {
        if (!ours && !present) remove();
        throw error;
      }
    }),
    remove: () => fs.existsSync(dir) && withCodexPlugin(codexFile, remove),
  };
}
