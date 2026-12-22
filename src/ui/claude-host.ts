/** Claude: the page may call the tools of the local MCP server, nothing else. */
import { READ_OPS, type ImageView, type OpName } from '../studio/types.js';
import { failure, OpError, type Host } from './host.js';

const SERVER = 'host:web-image-bridge';
/** Images of one moment are fetched together: a page may make 30 calls a minute. */
const BATCH = 24;
/** A call may carry 1 MiB of JSON, and base64 needs a third more than the file. */
const CALL_BYTES = 750_000;
const FILES_PER_CALL = 3;
const UPLOAD_SIDE = 2048;
/** After "too many calls", and before a picture that could not be fetched is asked for again. */
const PAUSE_MS = 20_000;

interface Mcp {
  callTool(server: string, tool: string, input: unknown, options: { cache: false }): Promise<{ payload: unknown; content?: { type: string; text?: string }[] }>;
}
/** Written in by scripts/build.mjs. */
declare const PAGE_VERSION: string;
declare global {
  interface Window {
    claude?: { use(name: 'mcp'): Promise<Mcp | null> };
  }
}

function explain(e: unknown): OpError {
  if (e instanceof OpError) return e;
  const { code = '', message = String(e) } = (e ?? {}) as { code?: string; message?: string };
  switch (code) {
    case 'server_not_connected':
    case 'server_unavailable':
      return failure('NOT_CONNECTED', 'Claude 还没有连上本机的 web-image-bridge。', []);
    case 'capability_disabled':
      return failure('NOT_CONNECTED', 'Claude 在这里不让页面使用本机的生图工具。', ['从 Claude 左侧栏打开「生图工作室」。']);
    case 'cancelled':
    case 'approval_required':
      return new OpError({ code: 'NOT_ALLOWED', reason: '这一步需要你在 Claude 弹出的窗口里点「允许」。', recovery: ['勾选「不再询问」后，以后就不会再弹出。'] }, true);
    case 'rate_limited':
      return new OpError({ code: 'BUSY', reason: '操作太频繁，Claude 要求稍等一会儿。', recovery: ['大约一分钟后再试。'] }, true);
    case 'tool_error': {
      // "[CODE] reason\nrecovery…" from errors.ts
      const m = /\[(\w+)\] ([^\n]+)\n?([\s\S]*)/.exec(message);
      if (m) return failure(m[1], m[2], m[3].split('\n').map((l) => l.replace(/^[\s\-•\d.]+/, '').trim()).filter((l) => l && !/^恢复方法/.test(l)));
    }
  }
  return failure(code || 'CLAUDE', message);
}

/** Large photos are scaled down until they fit. */
async function encode(file: File, limit: number): Promise<{ name: string; data: string }> {
  if (file.type.startsWith('video/')) {
    throw failure('INVALID_INPUT', `「${file.name}」没有加入：在 Claude 里不能上传视频。`, ['请在浏览器里打开工作室再上传；也可以把视频放进保存位置，再到素材库点「扫描文件夹」。']);
  }
  const picture = await createImageBitmap(file).catch(() => {
    throw failure('INVALID_INPUT', `「${file.name}」不是可用的图片。支持 PNG、JPG、WebP、GIF、AVIF。`);
  });
  let blob: Blob = file;
  try {
    for (let side = UPLOAD_SIDE, quality = 0.9; blob.size > limit; side = Math.round(side * 0.8), quality = 0.82) {
      const scale = Math.min(1, side / Math.max(picture.width, picture.height));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(picture.width * scale)), Math.max(1, Math.round(picture.height * scale)));
      const g = canvas.getContext('2d')!;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(picture, 0, 0, canvas.width, canvas.height);
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    }
  } finally {
    picture.close();
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { name: file.name || '图片', data: url.slice(url.indexOf(',') + 1) };
}

/** null: this page is not running inside the Claude desktop app. */
export async function claudeHost(): Promise<Host | null> {
  const mcp = await window.claude?.use('mcp').catch(() => null);
  if (!mcp) return null;

  async function tool<T>(name: string, input: unknown): Promise<T> {
    try {
      const { payload, content } = await mcp!.callTool(SERVER, name, input, { cache: false });
      const value = payload ?? content?.find((c) => c.type === 'text')?.text;
      return (typeof value === 'string' ? JSON.parse(value) : value) as T;
    } catch (e) {
      throw explain(e);
    }
  }
  const call = <T>(op: OpName, params: unknown) =>
    tool<T>((READ_OPS as readonly string[]).includes(op) ? 'query_web_image_studio' : 'update_web_image_studio', { op, params });

  const loaded = new Map<string, Promise<string | null>>();
  // Only one large picture is open at a time. Keep a few neighbours for going back and forth.
  const views: string[] = [];
  /** Pictures as data URLs. When Claude asks for a pause they come later instead of not at all. */
  async function pictures(ids: string[], size: 'thumb' | 'view'): Promise<Record<string, string | null>> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await tool('query_web_image_studio', { op: 'images', params: { ids, size, encoding: 'base64' } });
      } catch (e) {
        if (attempt === 4 || (e as OpError).report.code !== 'BUSY') return {};
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
    }
  }
  /** Every drawing of the page asks again: forgetting a failure at once would mean asking without end. */
  function forgetLater(key: string): void {
    setTimeout(() => loaded.delete(key), PAUSE_MS);
  }
  let waiting: { id: string; resolve: (url: string | null) => void }[] = [];
  async function loadThumbs(): Promise<void> {
    const batch = waiting.splice(0, BATCH);
    if (waiting.length) setTimeout(loadThumbs, 400);
    const urls = await pictures(batch.map((w) => w.id), 'thumb');
    for (const w of batch) {
      if (!urls[w.id]) forgetLater(w.id + 'thumb');
      w.resolve(urls[w.id] ?? null);
    }
  }
  return {
    kind: 'claude',
    pageVersion: PAGE_VERSION,
    call,
    // All at once: Claude accepts changes only for a short time after the user's click.
    upload(files) {
      const calls: File[][] = [];
      for (let i = 0; i < files.length; i += FILES_PER_CALL) calls.push(files.slice(i, i + FILES_PER_CALL));
      return calls.map(async (some) => call<ImageView[]>('import_images', { files: await Promise.all(some.map((f) => encode(f, CALL_BYTES / some.length))) }));
    },
    image({ id }, wanted) {
      const size = wanted === 'thumb' ? 'thumb' : 'view';
      let url = loaded.get(id + size);
      if (!url) {
        url = size === 'view'
          ? pictures([id], size).then((urls) => {
              if (!urls[id]) forgetLater(id + size);
              else {
                views.push(id + size);
                if (views.length > 8) loaded.delete(views.shift()!);
              }
              return urls[id] ?? null;
            })
          : new Promise((resolve) => {
              if (!waiting.length) setTimeout(loadThumbs, 60);
              waiting.push({ id, resolve });
            });
        loaded.set(id + size, url);
      }
      return url;
    },
    pollGapMs: 3000,
  };
}
