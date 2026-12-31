/**
 * Mount / unmount the MCP server in AI clients. Only our own entry is ever touched, the file is
 * backed up first, and a file we do not understand is left alone (an Error tells the user why).
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SERVER_NAME = 'web-image-bridge';
const BEGIN = '# >>> web-image-bridge >>>';
const END = '# <<< web-image-bridge <<<';
const backupOf = (file) => `${file}.wib-backup`;

/** Uninstall handles only the exact files we manage. Never follow links into other folders. */
function regularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`${file} 不是普通文件，没有改动它`);
  return !!stat;
}

/** Use after a successful disconnect, including a second uninstall of an older version. */
function removeBackup(file) {
  const backup = backupOf(file);
  if (!regularFile(backup)) return false;
  fs.unlinkSync(backup);
  return true;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Repeated setup must not replace the original backup with our already-installed config. */
function writeText(file, previous, text, backup = true) {
  if (previous === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    if (previous !== null && backup) {
      regularFile(file);
      regularFile(backupOf(file));
      // Rename over an old backup to avoid following links or reusing permissive file modes.
      fs.copyFileSync(file, tmp, fs.constants.COPYFILE_EXCL);
      if (readText(tmp) !== previous) throw new Error(`${file} 已被其他程序修改，请重试`);
      fs.renameSync(tmp, backupOf(file));
    }
    fs.writeFileSync(tmp, text, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    if (!backup && (!regularFile(file) || readText(file) !== previous)) throw new Error(`${file} 已被其他程序修改，请重试`);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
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
  const entry = cfg?.mcpServers?.[SERVER_NAME];
  const local = plain(entry) && typeof entry.command === 'string' && (entry.args === undefined || Array.isArray(entry.args)) &&
    entry.url === undefined && entry.serverUrl === undefined && entry.httpUrl === undefined && entry.sseUrl === undefined &&
    (entry.transport === undefined || entry.transport === 'stdio') && (entry.type === undefined || entry.type === 'stdio');
  if (!plain(cfg) || (cfg.mcpServers !== undefined && !plain(cfg.mcpServers)) || (entry !== undefined && !local)) {
    throw new Error(`${file} 的结构和预期不同，没有改动它`);
  }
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

export function jsonConnect(file, node, server, { existingOnly = false, defaults = {} } = {}) {
  const text = readText(file);
  const cfg = parseConfig(file, text);
  const current = cfg.mcpServers?.[SERVER_NAME];
  if (!current && existingOnly) return false;
  if (current?.command === node && Array.isArray(current.args) && current.args.length === 1 &&
      current.args[0] === server && Object.keys(defaults).every((k) => Object.hasOwn(current, k))) return true;
  // Keep settings (env ...) the user added to our entry.
  const entry = { ...defaults, ...current, ...jsonEntry(node, server) };
  writeText(file, text, JSON.stringify({ ...cfg, mcpServers: { ...cfg.mcpServers, [SERVER_NAME]: entry } }, null, 2) + '\n');
  return true;
}

export function jsonDisconnect(file) {
  const text = readText(file);
  const cfg = parseConfig(file, text);
  if (!cfg.mcpServers || !(SERVER_NAME in cfg.mcpServers)) return removeBackup(file);
  delete cfg.mcpServers[SERVER_NAME];
  writeText(file, text, JSON.stringify(cfg, null, 2) + '\n');
  removeBackup(file);
  return true;
}

// ----- DeepSeek Harness: a YAML list, edited as text between two marker comments -----

function yamlQuote(value) {
  if (!value || /[\r\n]/.test(value)) throw new Error('DeepSeek Harness 需要非空的单行路径');
  return `'${value.replaceAll("'", "''")}'`;
}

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

const hasDshEntry = (text) =>
  /(?:^[ \t]*(?:-[ \t]+)?|[{,][ \t]*)['"]?id['"]?:[ \t]*['"]?mcp-web-image-bridge['"]?[ \t]*(?:[#},]|$)/m.test(text) ||
  /(?:^[ \t]*|[{,][ \t]*)['"]?serverName['"]?:[ \t]*['"]?web-image-bridge['"]?[ \t]*(?:[#},]|$)/m.test(text);
const patchLines = (text) => text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
const withNewline = (text, eol) => text && !text.endsWith('\n') ? text + eol : text;

/** Only replace the block our installer generates. A broken marker pair could span other plugins. */
function managedBlock(file, text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start === -1 && end === -1) return null;
  const block = text.slice(start, end + END.length).replaceAll('\r\n', '\n');
  const after = text.slice(end + END.length);
  const node = /^        command: '(.*)'$/m.exec(block)?.[1];
  const server = /^          - '(.*)'$/m.exec(block)?.[1];
  if (start < 0 || end < start || start !== text.lastIndexOf(BEGIN) || end !== text.lastIndexOf(END) ||
      (start && text[start - 1] !== '\n') || (after && !/^\r?\n/.test(after)) ||
      !node || !server || block !== dshBlock(node.replaceAll("''", "'"), server.replaceAll("''", "'")).trimEnd()) {
    throw new Error(`${file} 里的 web-image-bridge 标记不完整或配置已被手动修改，没有改动它`);
  }
  return { before: text.slice(0, start), after: after.replace(/^\r?\n/, '') };
}

export function dshConnected(file) {
  try {
    return hasDshEntry(readText(file) ?? '');
  } catch {
    return false;
  }
}

export function dshConnect(file, node, server) {
  const old = readText(file);
  const text = old ?? '';
  const managed = managedBlock(file, text);
  const base = managed ? managed.before + managed.after : text;
  if (hasDshEntry(base)) throw new Error(`${file} 里已有手动添加的 web-image-bridge，没有改动它`);
  // The patch is a block list. Refuse maps, document separators and mixed top-level layouts.
  const lines = patchLines(base);
  const emptyList = !managed && lines.length === 1 && lines[0].trim() === '[]';
  const item = /^-(?:[ \t]|$)/;
  if (lines.length && !emptyList && (!item.test(lines[0]) || lines.some((l) => !/^\s/.test(l) && !item.test(l)))) {
    throw new Error(`${file} 的结构和预期不同，没有改动它`);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const head = managed?.before ?? (emptyList ? base.replace(/^[ \t]*\[\][ \t]*(?:\r?\n|$)/m, '') : base);
  const block = dshBlock(node, server).replaceAll('\n', eol);
  writeText(file, old, withNewline(head, eol) + block + (managed?.after ?? ''));
}

export function dshDisconnect(file) {
  const old = readText(file);
  if (old === null) return removeBackup(file);
  const managed = managedBlock(file, old);
  if (!managed) {
    if (hasDshEntry(old)) throw new Error(`${file} 里的 web-image-bridge 是手动添加的，请手动删除`);
    return removeBackup(file);
  }
  const rest = managed.before + managed.after;
  const eol = old.includes('\r\n') ? '\r\n' : '\n';
  // An empty YAML document is null. The harness expects an array even after the last removal.
  writeText(file, old, patchLines(rest).length ? rest : withNewline(rest, eol) + '[]' + eol);
  removeBackup(file);
  return true;
}

// ----- ChatGPT desktop and Codex: TOML shared with the CLI and IDE -----

/** Keep all other bytes, including comments and key order. Paths are TOML basic strings. */
function codexBlock(node, server) {
  return [
    BEGIN, '[mcp_servers.web-image-bridge]', `command = ${JSON.stringify(node)}`,
    // The plugin CLI inserts new tables before trailing comments. Keep the closing marker on a value.
    `args = [${JSON.stringify(server)}]`, 'startup_timeout_sec = 30', 'tool_timeout_sec = 600 ' + END, '',
  ].join('\n');
}

function codexParts(file, text) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start < 0 && end < 0) return null;
  const block = text.slice(start, end + END.length).replaceAll('\r\n', '\n');
  const after = text.slice(end + END.length);
  const lines = block.split('\n');
  try {
    const node = JSON.parse(lines[2].slice('command = '.length));
    const [server] = JSON.parse(lines[3].slice('args = '.length));
    if (start >= 0 && start === text.lastIndexOf(BEGIN) && end === text.lastIndexOf(END) &&
        (!start || text[start - 1] === '\n') && (!after || /^\r?\n/.test(after)) &&
        typeof node === 'string' && typeof server === 'string' &&
        block.replace('600\n' + END, '600 ' + END) === codexBlock(node, server).trimEnd()) {
      return { before: text.slice(0, start), after: after.replace(/^\r?\n/, ''), node, server };
    }
  } catch { /* Damaged markers or a manually edited entry. */ }
  throw new Error(`${file} 里的 web-image-bridge 配置已被修改，没有改动它`);
}

export function codexConnected(file) {
  try {
    return !!codexParts(file, readText(file) ?? '');
  } catch {
    return false;
  }
}

/** The plugin CLI normalizes the whole TOML to LF. Keep the user's line endings and the pre-install backup. */
export function withCodexPlugin(file, change) {
  const before = regularFile(file) ? readText(file) : '';
  try {
    return change();
  } finally {
    if (before.includes('\r\n') && !/(?<!\r)\n/.test(before) && regularFile(file)) {
      const after = readText(file);
      writeText(file, after, after.replace(/\r?\n/g, '\r\n'), false);
    }
  }
}

/** One piece of TOML. A quote that is left over never found its other half. */
const TOML = /#[^\n]*|"""(?:\\[\s\S]|[^\\])*?"{3,5}|'''[\s\S]*?'{3,5}|"""|'''|"(?:\\[^\n]|[^"\\\n])*"|'[^'\n]*'|[^\s#"'[\]{}=.,]+|[^\S\n]+|[\s\S]/g;

/**
 * The tables that this TOML opens and the names that it gives values to, in their order. It does not judge the values:
 * this is only to know whether a table can be added at the end, or taken out. undefined: something is not closed.
 */
function tomlNames(text) {
  const names = [];
  let [state, depth, parts, table, from] = ['name', 0, [], [], 0];
  const end = (at) => { if (state !== 'name') names.at(-1).to = at; };
  for (const { 0: token, index } of text.matchAll(TOML)) {
    if (/^(?:#|[^\S\n])/.test(token)) continue;
    if (/^(?:"""|'''|["'])$/.test(token)) return undefined;
    if (token === '\n') {
      if (state === 'value' && depth) continue;
      if (parts.length || state === 'header') return undefined;
      end(index + 1);
      state = 'name';
    } else if (state === 'value') {
      if (/^[[{]$/.test(token)) depth++;
      else if (/^[\]}]$/.test(token) && --depth < 0) return undefined;
    } else if (token === '[' && !parts.length) {
      if (state === 'name') [state, from] = ['header', index];
    } else if (token === ']') {
      if (state === 'header') names.push({ name: (table = parts), table, header: true, from });
      else if (state !== 'opened') return undefined;
      [state, parts] = ['opened', []];
    } else if (token === '=' && state === 'name') {
      names.push({ name: [...table, ...parts], table, header: false, from });
      [state, parts] = ['value', []];
    } else if (token !== '.') {
      if (state === 'name' && !parts.length) from = index;
      parts.push(token.replace(/^(["'])([\s\S]*)\1$/, '$2'));
    }
  }
  if (depth || parts.length || state === 'header') return undefined;
  end(text.length);
  return names;
}

const isOurs = (name) => name[0] === 'mcp_servers' && name[1] === SERVER_NAME;
/** Codex keeps more about a server in tables below it, such as the tools that the user always allows. */
const isBelowOurs = (name) => isOurs(name) && name.length > 2;

/** Whether our table can stand between these two parts of the user's file. Throws when it cannot. */
function checkToml(file, before, after) {
  const parts = [before, after].map(tomlNames);
  if (parts.includes(undefined)) throw new Error(`${file} 的内容不完整（有没写完的引号或括号），没有改动它`);
  const names = parts.flat();
  if (names.some(({ name, table, header }) => isOurs(name) && !isBelowOurs(header ? name : table))) {
    throw new Error(`${file} 里已有手动添加的 web-image-bridge，没有改动它。请先删除 [mcp_servers.web-image-bridge] 这一段，再重新接入`);
  }
  if (names.some(({ name, header }) => !header && name.length === 1 && name[0] === 'mcp_servers')) {
    throw new Error(`${file} 把 mcp_servers 写在一行里，没有改动它。请改成 [mcp_servers.名称] 的写法，再重新接入`);
  }
}

/** Without the entry above them they would be half a server, and Codex refuses to start with one. */
function withoutTablesBelow(text) {
  const names = tomlNames(text) ?? [];
  for (const [i, { name, header, from }] of [...names.entries()].reverse()) {
    if (!header || !isBelowOurs(name)) continue;
    const next = names.findIndex((n, at) => at > i && n.header);
    const { to } = names.at(next < 0 ? -1 : next - 1);
    text = text.slice(0, from) + text.slice(to).replace(/^(?:[^\S\n]*\n)+/, '');
  }
  return text;
}

/**
 * Codex is asked first: it reads the file in the end. It gets a private copy, before the real file is changed. Never run
 * 'mcp add/remove' on the user's config: those commands can rewrite unrelated tables.
 *
 * But it judges everything in the file, and a "no" may have nothing to do with our table: in the copy a relative path
 * leads nowhere, and there may be no Codex command at all. Then our own look at the file decides. When Codex does not
 * accept the file as it is now, in its own place, the user has to hear why: with or without our table it would not start.
 */
function checkCodex(file, { before, after }, text, node, server, program, adding) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wib-toml-'));
  const ask = (args, home = dir) => {
    const opts = { cwd: dir, windowsHide: true, encoding: 'utf-8', timeout: 15000,
      env: { ...process.env, CODEX_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] };
    // npm's Windows shim is a .cmd file. All shell arguments here are constants.
    return program ? spawnSync(program, args, opts) : spawnSync(['codex', ...args].join(' '), { ...opts, shell: true });
  };
  try {
    fs.writeFileSync(path.join(dir, 'config.toml'), text, { encoding: 'utf-8', mode: 0o600 });
    const { status, stdout } = ask(['mcp', 'get', SERVER_NAME, '--json']);
    if (status === 0) {
      let entry;
      try {
        entry = JSON.parse(stdout.replace(/^\uFEFF/, '')).transport;
      } catch { /* Not an answer to rely on. */ }
      if (entry?.type === 'stdio' && entry.command === node && entry.args?.length === 1 && entry.args[0] === server) return;
      if (entry) throw new Error(`Codex 从 ${file} 读到的 web-image-bridge 和安装程序写的不同，没有改动它。请检查有没有同名配置`);
    }
    checkToml(file, before, after);
    if (!adding || ask(['--version']).status !== 0) return;
    const now = ask(['mcp', 'list', '--json'], path.dirname(file));
    // 1: it has read the file. Anything else says nothing about it, such as 2 for a command that an old one does not know.
    if (now.status !== 1) return;
    const why = (now.stderr.split('Caused by:')[1] ?? now.stderr).replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(`Codex 不接受 ${file} 现在的内容：${why || '没有说明原因'}。没有改动它，请先修好这一项，再重新接入`);
  } finally {
    // Only the private directory returned by mkdtempSync; the CLI creates its own tmp subdirectory.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function codexConnect(file, node, server, program) {
  const old = readText(file);
  const text = old ?? '';
  const managed = codexParts(file, text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const before = managed?.before ?? withNewline(text, eol);
  const after = managed?.after ?? '';
  const next = before + codexBlock(node, server).replaceAll('\n', eol) + after;
  if ((before + after).trim()) checkCodex(file, { before, after }, next, node, server, program, true);
  writeText(file, old, next);
}

export function codexDisconnect(file, program) {
  const text = readText(file);
  const managed = codexParts(file, text ?? '');
  if (!managed) {
    // A client may have rewritten the TOML without our comments. Keep the backup in that case.
    if (patchLines(text ?? '').some((line) => /(?:^\s*|\bmcp_servers['"]?\s*\.\s*)['"]?web-image-bridge['"]?\s*(?:\]|\.|=)/.test(line))) {
      throw new Error(`${file} 里的 web-image-bridge 没有安装标记，请手动移除`);
    }
    return removeBackup(file);
  }
  const { before, after, node, server } = managed;
  if ((before + after).trim()) {
    checkCodex(file, managed, text, node, server, program, false);
    // The app may have added fields underneath our table. Don't move them to someone else's.
    const next = patchLines(after)[0];
    if (next && !next.trimStart().startsWith('[')) throw new Error(`${file} 的 web-image-bridge 表有其他设置，请手动移除`);
  }
  writeText(file, text, withoutTablesBelow(before) + withoutTablesBelow(after));
  removeBackup(file);
  return true;
}

// ----- skill folder -----

function isOurSkill(text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text ?? '')?.[1];
  return /^name:[ \t]*web-image-bridge[ \t]*$/m.test(frontmatter ?? '');
}

export function installSkill(skillsDir, template) {
  const file = path.join(skillsDir, SERVER_NAME, 'SKILL.md');
  const old = readText(file);
  const next = readText(template);
  if (!isOurSkill(next)) throw new Error(`${template} 不是有效的 web-image-bridge Skill`);
  if (old !== null && !isOurSkill(old)) throw new Error(`${file} 是其他 Skill，没有改动它`);
  writeText(file, old, next);
}

/** Updates leave a copy of the previous Skill. Older uninstallers removed just SKILL.md. */
export function removeSkill(skillsDir) {
  const dir = path.join(skillsDir, SERVER_NAME);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error(`${dir} 不是普通目录，没有改动它`);
  const file = path.join(dir, 'SKILL.md');
  let removed = false;
  for (const candidate of [file, backupOf(file)]) {
    if (!regularFile(candidate) || !isOurSkill(readText(candidate))) continue;
    fs.unlinkSync(candidate);
    removed = true;
  }
  if (fs.readdirSync(dir).length) return removed;
  fs.rmdirSync(dir);
  return true;
}
