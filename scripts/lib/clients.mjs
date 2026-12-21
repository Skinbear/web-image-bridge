/**
 * Mount / unmount the MCP server in AI clients. Only our own entry is ever touched, the file is
 * backed up first, and a file we do not understand is left alone (an Error tells the user why).
 */
import fs from 'node:fs';
import path from 'node:path';

export const SERVER_NAME = 'web-image-bridge';
const BEGIN = '# >>> web-image-bridge >>>';
const END = '# <<< web-image-bridge <<<';

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Replace the file in one step; the previous content is kept next to it. */
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.wib-backup`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
}

// ----- JSON clients (Claude Desktop and everything else with an "mcpServers" object) -----

function parseConfig(file, text) {
  if (!text?.trim()) return {};
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} 不是合法的 JSON，没有改动它（${e.message}）`);
  }
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!plain(cfg) || (cfg.mcpServers !== undefined && !plain(cfg.mcpServers))) throw new Error(`${file} 的结构和预期不同，没有改动它`);
  return cfg;
}

export const jsonEntry = (node, server) => ({ command: node, args: [server] });

export function jsonConnected(file) {
  try {
    return SERVER_NAME in (parseConfig(file, readText(file)).mcpServers ?? {});
  } catch {
    return false;
  }
}

export function jsonConnect(file, node, server) {
  const cfg = parseConfig(file, readText(file));
  // Keep settings (env ...) the user added to our entry.
  const entry = { ...cfg.mcpServers?.[SERVER_NAME], ...jsonEntry(node, server) };
  writeText(file, JSON.stringify({ ...cfg, mcpServers: { ...cfg.mcpServers, [SERVER_NAME]: entry } }, null, 2) + '\n');
}

export function jsonDisconnect(file) {
  const text = readText(file);
  if (text === null) return false;
  const cfg = parseConfig(file, text);
  if (!cfg.mcpServers || !(SERVER_NAME in cfg.mcpServers)) return false;
  delete cfg.mcpServers[SERVER_NAME];
  writeText(file, JSON.stringify(cfg, null, 2) + '\n');
  return true;
}

// ----- DeepSeek Harness: a YAML list, edited as text between two marker comments -----

const yamlQuote = (s) => `'${s.replaceAll("'", "''")}'`;

export function dshBlock(node, server) {
  return [
    BEGIN,
    '- insert:',
    '    - id: mcp-web-image-bridge',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: web-image-bridge',
    '        transport: stdio',
    `        command: ${yamlQuote(node)}`,
    '        args:',
    `          - ${yamlQuote(server)}`,
    '        toolCallTimeoutMs: 600000',
    '        startupTimeoutMs: 30000',
    END,
    '',
  ].join('\n');
}

const hasMarkers = (t) => t.includes(BEGIN) && t.includes(END) && t.indexOf(BEGIN) < t.indexOf(END);

function withoutBlock(text) {
  const from = text.indexOf(BEGIN);
  const rest = text.slice(text.indexOf(END) + END.length).replace(/^\r?\n/, '');
  return text.slice(0, from) + rest;
}

export function dshConnected(file) {
  return /^\s*(-\s+)?id:\s*['"]?mcp-web-image-bridge\b/m.test(readText(file) ?? '');
}

export function dshConnect(file, node, server) {
  const old = readText(file) ?? '';
  const base = hasMarkers(old) ? withoutBlock(old) : old;
  if (!hasMarkers(old) && dshConnected(file)) throw new Error(`${file} 里已有手动添加的 web-image-bridge，没有改动它`);
  const firstLine = base.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#'));
  const empty = !firstLine || base.trim() === '[]';
  if (!empty && !firstLine.startsWith('-')) throw new Error(`${file} 的结构和预期不同，没有改动它`);
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const head = base.trim() === '[]' ? '' : base;
  writeText(file, head + (head && !/\n$/.test(head) ? eol : '') + dshBlock(node, server).replaceAll('\n', eol));
}

export function dshDisconnect(file) {
  const old = readText(file);
  if (old === null || !dshConnected(file)) return false;
  if (!hasMarkers(old)) throw new Error(`${file} 里的 web-image-bridge 是手动添加的，请手动删除`);
  writeText(file, withoutBlock(old));
  return true;
}

// ----- skill folder -----

export function installSkill(skillsDir, template) {
  const dir = path.join(skillsDir, SERVER_NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(template, path.join(dir, 'SKILL.md'));
}

/** Removes only our SKILL.md, and the folder when nothing else is in it. */
export function removeSkill(skillsDir) {
  const dir = path.join(skillsDir, SERVER_NAME);
  const file = path.join(dir, 'SKILL.md');
  if (!/^name:\s*web-image-bridge\s*$/m.test(readText(file) ?? '')) return false;
  fs.rmSync(file);
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  return true;
}
