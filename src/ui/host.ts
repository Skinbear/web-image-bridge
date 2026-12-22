/** How a page reaches the studio service. The pages know nothing else about where they run. */
import type { ImageSize, ImageView, JobError, OpName, Ops } from '../studio/types.js';

/** A failure as the service describes it. */
export class OpError extends Error {
  constructor(readonly report: JobError, readonly retry = false) {
    super(report.reason);
  }
}
export const failure = (code: string, reason: string, recovery: string[] = []) => new OpError({ code, reason, recovery });

export interface Host {
  kind: 'web' | 'dsh' | 'claude';
  /** Version of the page itself, where it is a copy that an update of the program does not reach. */
  pageVersion?: string;
  call<K extends OpName>(op: K, params: Ops[K][0]): Promise<Ops[K][1]>;
  /** One promise per request: some files may fail while others arrive. */
  upload(files: File[]): Promise<ImageView[]>[];
  /** Address for an <img>, or a promise when it has to be fetched first (null: not available). */
  image(image: ImageView, size: ImageSize): string | Promise<string | null>;
  /** Address of the original file, where the page may start a download. */
  download?(image: ImageView): string;
  /** Address for a <video>, where the page may play one. */
  video?(video: ImageView): string;
  /** Pause between two questions for news. */
  pollGapMs: number;
}

/** The browser page and the DeepSeek Harness plugin talk HTTP to the service. */
export function httpHost(kind: 'web' | 'dsh', base: string, headers: Record<string, string>, onDenied?: () => void): Host {
  async function send<T>(url: string, body: BodyInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(base + url, { method: 'POST', headers, body });
    } catch {
      throw failure('OFFLINE', '连不上本机的工作室服务。', ['稍等几秒会自动重连；一直连不上时，请重新打开工作室。']);
    }
    const reply = await res.json().catch(() => null);
    if (res.ok) return reply as T;
    if (res.status === 401) onDenied?.();
    throw new OpError(reply?.error ?? { code: 'HTTP_' + res.status, reason: `工作室服务没有正常回应（HTTP ${res.status}）。`, recovery: [] });
  }
  const image = (i: ImageView, size: ImageSize) => `${base}/image/${i.id}/${size}?key=${i.key}`;
  return {
    kind,
    call: (op, params) => send(`/api/${op}`, JSON.stringify(params)),
    upload: (files) => files.map((f) => send(`/upload?name=${encodeURIComponent(f.name || '图片')}`, f)),
    image,
    download: (i) => image(i, 'full') + '&download',
    video: (i) => image(i, 'full'),
    pollGapMs: 100,
  };
}
