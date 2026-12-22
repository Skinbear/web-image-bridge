/**
 * Finds or starts the studio service and talks to it. Used by the CLI, the MCP server and the
 * DeepSeek Harness plugin, so it only imports Node built-ins and small helpers.
 *
 * The service is one background process per user. It writes ~/.web-image-bridge/run/studio.json
 * with its port and a random token; every request needs that token (see service.ts).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pidAlive, withFileLock } from '../utils/file-lock.js';
import { readJson } from '../utils/json.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import type { JobError, OpName, Ops } from './types.js';

const log = createLogger('studio');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = import.meta.url.endsWith('.ts');
const ENTRY = path.join(HERE, SOURCE ? 'server.ts' : 'server.js');
export const RUN_FILE = path.join(APP_HOME, 'run', 'studio.json');
export const ERROR_FILE = path.join(APP_HOME, 'run', 'studio.error.txt');

export interface StudioInfo {
  pid: number;
  port: number;
  token: string;
  /** Program file and its version: an update replaces a service that is still running. */
  entry: string;
  build: string;
}

export function thisBuild(): Pick<StudioInfo, 'entry' | 'build'> {
  const s = fs.statSync(ENTRY, { throwIfNoEntry: false });
  return { entry: ENTRY, build: s ? `${s.mtimeMs}-${s.size}` : '' };
}

/** A failure that the service reported. */
export class StudioError extends Error {
  constructor(readonly report: JobError) {
    super(`[${report.code}] ${report.reason}`);
    this.name = 'StudioError';
  }
}

export interface RequestOptions {
  headers?: http.OutgoingHttpHeaders;
  body?: string | NodeJS.ReadableStream;
  timeoutMs?: number;
  /** Gives the request up, for example because the page that asked has been closed. */
  signal?: AbortSignal;
}

/** Loopback only, and with an agent of its own: proxy variables must not apply. */
export function studioRequest(info: StudioInfo, method: string, url: string, opts: RequestOptions = {}): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: info.port, method, path: url, agent: false, signal: opts.signal,
      headers: { ...opts.headers, authorization: `Bearer ${info.token}` },
    }, resolve);
    req.once('error', reject);
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('The studio service does not answer')));
    if (typeof opts.body === 'object') opts.body.pipe(req);
    else req.end(opts.body);
  });
}

async function readBody(res: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The running service, or null. A stale run file may name a port that something else uses now. */
export async function liveStudio(): Promise<StudioInfo | null> {
  let info: StudioInfo;
  try {
    info = readJson(RUN_FILE) as StudioInfo;
    if (!pidAlive(info.pid)) return null;
    const res = await studioRequest(info, 'GET', '/health', { timeoutMs: 3000 });
    const body = await readBody(res);
    return res.statusCode === 200 && JSON.parse(body.toString('utf-8')).pid === info.pid ? info : null;
  } catch {
    return null;
  }
}

/** Electron can run Node scripts, but the program would stay in use while the service runs: prefer the Node that built us. */
function nodeProgram(): { command: string; env: NodeJS.ProcessEnv } {
  if (!process.versions.electron) return { command: process.execPath, env: process.env };
  try {
    const command = fs.readFileSync(path.join(HERE, '..', 'node-path.txt'), 'utf-8').trim();
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    if (fs.statSync(command).isFile()) return { command, env };
  } catch {
    /* not recorded, or Node has moved */
  }
  return { command: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
}

export async function ensureStudio(): Promise<StudioInfo> {
  const live = await liveStudio();
  if (live && !outdated(live)) return live;
  // Before anything is written: a client that still runs must not bring the data folder of a removed program back.
  if (!fs.existsSync(ENTRY)) throw new Error(`web-image-bridge is not installed completely (${ENTRY} is missing)`);
  return withFileLock(RUN_FILE + '.launch.lock', async () => {
    const again = await liveStudio();
    // A busy service finishes its jobs with the old program first.
    if (again && !(outdated(again) && (await stopService(again, false)))) return again;
    fs.rmSync(ERROR_FILE, { force: true });
    const { command, env } = nodeProgram();
    // Not in the program folder: an update has to replace it while the service runs.
    const child = spawn(command, [...(SOURCE ? ['--import', 'tsx'] : []), ENTRY], {
      detached: true, stdio: 'ignore', windowsHide: true, env, cwd: SOURCE ? process.cwd() : os.homedir(),
    });
    let startError: Error | undefined;
    child.once('error', (e) => (startError = e));
    child.unref();
    log.info(`starting the studio service (pid ${child.pid})`);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const info = await liveStudio();
      if (info) return info;
      if (startError) throw startError;
      if (fs.existsSync(ERROR_FILE)) throw new Error(fs.readFileSync(ERROR_FILE, 'utf-8'));
      if (!pidAlive(child.pid)) break;
    }
    throw new Error('The studio service did not start (see ~/.web-image-bridge/logs)');
  }, 60_000);
}

/** Only the service of this installation is replaced: two installations would keep stopping each other. */
function outdated(info: StudioInfo): boolean {
  const now = thisBuild();
  return info.entry === now.entry && info.build !== now.build;
}

async function stopService(info: StudioInfo, force: boolean): Promise<boolean> {
  const res = await studioRequest(info, 'POST', `/shutdown${force ? '?force=1' : ''}`, { timeoutMs: 10_000 });
  res.resume();
  if (res.statusCode !== 200) return false;
  for (let i = 0; i < 100 && pidAlive(info.pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !pidAlive(info.pid);
}

/** False when it is not running, or when it has jobs and `force` is not set. */
export async function stopStudio(force = false): Promise<boolean> {
  const info = await liveStudio();
  return info ? stopService(info, force) : false;
}

/** Run one operation (studio.ts). */
export async function callStudio<K extends OpName>(op: K, params: Ops[K][0]): Promise<Ops[K][1]> {
  const res = await studioRequest(await ensureStudio(), 'POST', `/api/${op}`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  });
  const reply = JSON.parse((await readBody(res)).toString('utf-8')) as Ops[K][1] & { error?: JobError };
  if (res.statusCode !== 200) throw new StudioError(reply?.error ?? { code: 'INTERNAL_ERROR', reason: `HTTP ${res.statusCode}`, recovery: [] });
  return reply;
}

/** One service lookup per batch. A missing preview may fall back to a full-size file, too large for MCP. */
export async function studioImages(ids: string[], size: 'thumb' | 'view') {
  const info = await ensureStudio();
  const limit = (size === 'thumb' ? 150 : 2500) * 1024;
  return Promise.all(ids.map(async (id) => {
    const res = await studioRequest(info, 'GET', `/image/${encodeURIComponent(id)}/${size}`);
    if (res.statusCode !== 200 || Number(res.headers['content-length']) > limit) {
      res.destroy();
      return null;
    }
    const data = await readBody(res);
    return data.length <= limit ? { data: data.toString('base64'), mimeType: res.headers['content-type'] ?? 'image/jpeg' } : null;
  }));
}
