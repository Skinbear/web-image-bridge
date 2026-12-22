/**
 * HTTP side of the studio, on 127.0.0.1 only.
 *
 *   GET  /, /ui/studio.js         the page (no data in it)
 *   POST /session                 one-time key from the address bar -> token for this page
 *   POST /api/<operation>         JSON in, JSON out (studio.ts)
 *   POST /upload?name=…           one image or video as the request body
 *   GET  /image/<id>/<size>       thumb | view | full (also parts of a video, which a player asks for)
 *   GET  /health, POST /shutdown  for client.ts
 *
 * Every request needs `Authorization: Bearer <token>`: other programs and web pages on this
 * computer can reach the port, too. There are no cookies, so a foreign page cannot borrow the
 * user's access. <img> cannot send a header: image addresses may carry a per-image key instead.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { describeError } from '../errors.js';
import { PROJECT_ROOT } from '../providers/config.js';
import { InvalidInputError } from '../utils/input.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { Studio } from './studio.js';
import type { ImageSize } from './types.js';

const log = createLogger('studio');
const UI_DIR = path.join(PROJECT_ROOT, 'dist', 'ui');
const JSON_LIMIT = 8 * 1024 * 1024;
/** What Muse accepts of a video. */
const UPLOAD_LIMIT = 100 * 1024 * 1024;
const KEY_LIFETIME_MS = 2 * 60_000;
/** A page asks again for a small copy that is not ready. */
const IMAGE_WAIT_MS = 25;
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};
const secret = () => randomBytes(32).toString('base64url');

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, `文件太大，最多 ${Math.round(limit / 1024 / 1024)} MB。`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** "bytes=100-" etc. null: the whole file. false: beyond its end. */
function partOf(range: string | undefined, size: number): { start: number; end: number } | null | false {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && { start, end };
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value) ?? 'null');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

export interface StudioService {
  studio: Studio;
  port: number;
  token: string;
  lastUsed: () => number;
  close: () => Promise<void>;
}

/** `onShutdown` ends the process after a request to do so. */
export async function startService({ dir, onShutdown }: { dir?: string; onShutdown?: () => void } = {}): Promise<StudioService> {
  const token = secret();
  /** Tokens of pages opened in the browser. They end with the service. */
  const pages = new Set<string>();
  const oneTimeKeys = new Map<string, number>();
  let lastUsed = Date.now();
  let port = 0;

  const studio = new Studio(() => {
    const key = secret();
    oneTimeKeys.set(key, Date.now() + KEY_LIFETIME_MS);
    // After the #: never sent to a server and useless once the page has opened.
    return `http://127.0.0.1:${port}/#${key}`;
  }, dir);

  const allowed = (req: IncomingMessage) => {
    const given = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    return !!given && (same(given, token) || pages.has(given));
  };

  function sendPage(res: ServerResponse, name: string, type: string): Promise<void> {
    const file = path.join(UI_DIR, name);
    if (!fs.existsSync(file)) throw new HttpError(404, '界面文件不存在，请双击 install.bat，选择「重新安装 / 修复」。');
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': PAGE_POLICY, 'referrer-policy': 'no-referrer' });
    return pipeline(fs.createReadStream(file), res);
  }

  async function sendImage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const [, , id = '', size = ''] = url.pathname.split('/');
    if (!allowed(req) && !studio.validKey(id, url.searchParams.get('key') ?? '')) throw new HttpError(401, '没有访问权限。');
    if (!['thumb', 'view', 'full'].includes(size)) throw new HttpError(404, '地址不对。');
    // An <img> has the key in its address. The browser opens six connections: while pictures hold them, every click waits.
    const image = await studio.image(id, size as ImageSize, url.searchParams.has('key') ? IMAGE_WAIT_MS : undefined);
    if (!image) throw new HttpError(404, '图片不存在，可能已被移动或删除。');
    if (image === 'later') throw new HttpError(503, '缩略图还没有准备好，请稍后再试。');
    const { size: bytes } = await fs.promises.stat(image.file);
    const part = partOf(req.headers.range, bytes);
    if (part === false) return void res.writeHead(416, { 'content-range': `bytes */${bytes}` }).end();
    res.writeHead(part ? 206 : 200, {
      'content-type': image.mime,
      'content-length': part ? part.end - part.start + 1 : bytes,
      'accept-ranges': 'bytes',
      ...(part ? { 'content-range': `bytes ${part.start}-${part.end}/${bytes}` } : {}),
      'cache-control': image.instead ? 'no-store' : 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      ...(url.searchParams.has('download') ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(image.name)}` } : {}),
    });
    await pipeline(fs.createReadStream(image.file, part || {}), res);
  }

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A web page that points its own name at 127.0.0.1 (DNS rebinding) still sends that name.
    if (!['127.0.0.1', 'localhost'].some((h) => req.headers.host === `${h}:${port}`)) throw new HttpError(403, '地址不对。');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const [, area, name] = url.pathname.split('/');
    if (req.method === 'GET') {
      if (url.pathname === '/') return sendPage(res, 'index.html', 'text/html; charset=utf-8');
      if (url.pathname === '/ui/studio.js') return sendPage(res, 'studio.js', 'text/javascript; charset=utf-8');
      if (area === 'image') return sendImage(req, res, url);
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      const key = (await readBody(req, 1000)).toString('utf-8');
      const until = oneTimeKeys.get(key) ?? 0;
      oneTimeKeys.delete(key);
      if (until < Date.now()) throw new HttpError(401, '这个地址已经失效，请重新打开工作室。');
      const page = secret();
      pages.add(page);
      return sendJson(res, 200, { token: page });
    }
    if (!allowed(req)) throw new HttpError(401, '没有访问权限。');
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { pid: process.pid });
    if (req.method !== 'POST') throw new HttpError(404, '地址不对。');
    if (area === 'api') {
      const text = (await readBody(req, JSON_LIMIT)).toString('utf-8');
      let params: unknown;
      try {
        params = text ? JSON.parse(text) : {};
      } catch {
        throw new InvalidInputError('请求不是有效的 JSON。');
      }
      return sendJson(res, 200, await studio.call(name, params));
    }
    if (url.pathname === '/upload') {
      const bytes = await readBody(req, UPLOAD_LIMIT);
      return sendJson(res, 200, await studio.import([{ name: url.searchParams.get('name') || 'image', bytes }]));
    }
    if (url.pathname === '/shutdown') {
      if (studio.busy && !url.searchParams.has('force')) throw new HttpError(409, '还有任务在运行。');
      sendJson(res, 200, null);
      return void res.once('close', () => onShutdown?.());
    }
    throw new HttpError(404, '地址不对。');
  }

  const server = http.createServer((req, res) => {
    lastUsed = Date.now();
    answer(req, res).catch((e) => {
      if (res.headersSent) return void res.destroy(); // The page left in the middle of an image.
      const report = e instanceof HttpError ? { code: 'HTTP_' + e.status, reason: e.message, recovery: [] } : describeError(e);
      if (!(e instanceof HttpError) && !(e instanceof InvalidInputError)) log.error(`${req.method} ${req.url?.split('?')[0]} failed`, e);
      sendJson(res, e instanceof HttpError ? e.status : e instanceof InvalidInputError ? 400 : 500, { error: report });
      req.resume();
    }).finally(() => (lastUsed = Date.now()));
  });
  const listen = (wanted: number) => new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(wanted, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  // The same address each time, so that the browser keeps the page's draft. Any other if it is taken.
  const usual = 20_000 + createHash('sha1').update(dir ?? APP_HOME).digest().readUInt16BE() % 20_000;
  await listen(usual).catch(() => listen(0));
  port = (server.address() as AddressInfo).port;

  return {
    studio, port, token,
    lastUsed: () => lastUsed,
    close: async () => {
      studio.stop();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
