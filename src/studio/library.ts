/**
 * The library: ~/.web-image-bridge/studio/library.json lists generated and imported images and
 * videos. It is only an index, the files stay in the user's folders. CLI and MCP server add what
 * they generate (recordGenerated), the studio service does everything else.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RoutedResult } from '../providers/router.js';
import type { GenerateOptions } from '../providers/types.js';
import { detectImageExt, imageSize, sanitizeBaseName, writeUnique } from '../utils/image.js';
import { InvalidInputError } from '../utils/input.js';
import { APP_HOME } from '../utils/logger.js';
import { detectVideoExt, videoInfo, VIDEO_FILE } from '../utils/video.js';
import { moveToTrash } from './shell.js';
import { JsonStore } from './store.js';
import type { Channel, LibraryItem, LibraryQuery } from './types.js';

export const STUDIO_DIR = path.join(APP_HOME, 'studio');
/** Imported files are copied into this subfolder of the output folder. */
const IMPORT_FOLDER = 'imported';
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|avif)$/i;
/** File names chosen by Saver. */
const AUTO_NAME = /^(chatgpt|gemini|muse)-\d{8}-\d{6}-/;
const SCAN_LIMIT = 5000;

interface Index {
  /** The output folder was searched for images made before the library existed. */
  scanned?: boolean;
  items: LibraryItem[];
}

type NewItem = Pick<LibraryItem, 'path' | 'source' | 'width' | 'height' | 'bytes'> &
  Partial<Pick<LibraryItem, 'kind' | 'durationSec' | 'name' | 'createdAt' | 'prompt' | 'provider' | 'aspectRatio'>> & {
    /** Paths; the ones in the library are remembered. */
    references?: readonly string[];
  };

export const newId = () => Date.now().toString(36) + randomBytes(4).toString('hex');
const pathKey = (file: string) => (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file));

function displayName(file: string, prompt?: string): string {
  const base = path.parse(file).name;
  const auto = AUTO_NAME.exec(base);
  return (auto ? prompt?.replace(/\s+/g, ' ').slice(0, 40) || base.slice(auto[0].length) : base) || base;
}

function readHead(file: string): { head: Buffer; stat: fs.Stats } {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const head = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    return { head: head.subarray(0, fs.readSync(fd, head)), stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** What the index says about a file. null: not a picture or video that it can hold. */
function facts(head: Buffer, source: Buffer | string): Pick<LibraryItem, 'width' | 'height' | 'kind' | 'durationSec'> | null {
  if (detectVideoExt(head)) {
    const { width, height, durationSec } = videoInfo(source);
    return { kind: 'video', width, height, ...(durationSec ? { durationSec } : {}) };
  }
  if (!detectImageExt(head)) return null;
  const size = imageSize(head);
  return { width: size?.width ?? null, height: size?.height ?? null };
}

function passes(i: LibraryItem, filter: LibraryQuery['filter'] = 'all'): boolean {
  switch (filter) {
    case 'all': return true;
    case 'favorite': return !!i.favorite;
    case 'video': return i.kind === 'video';
    case 'picture': return i.kind !== 'video';
    default: return i.source === filter;
  }
}

export class Library {
  private readonly store: JsonStore<Index>;

  constructor(dir = STUDIO_DIR) {
    this.store = new JsonStore<Index>(path.join(dir, 'library.json'), { items: [] });
  }

  stamp = () => this.store.stamp();

  get size(): number {
    return this.store.read().items.length;
  }

  /** Known items in the order of `ids`. */
  get(ids: readonly string[]): LibraryItem[] {
    const wanted = new Set(ids);
    const byId = new Map(this.store.read().items.filter((i) => wanted.has(i.id)).map((i) => [i.id, i]));
    return [...wanted].map((id) => byId.get(id)).filter((i) => i !== undefined);
  }

  byPath(files: readonly string[]): LibraryItem[] {
    const byPath = new Map(this.store.read().items.map((i) => [pathKey(i.path), i]));
    return files.map((f) => byPath.get(pathKey(f))).filter((i) => i !== undefined);
  }

  list(q: LibraryQuery = {}): { items: LibraryItem[]; total: number; tags: { name: string; count: number }[] } {
    const all = this.store.read().items;
    const words = (q.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const wanted = (i: LibraryItem) => {
      if (q.ids && !q.ids.includes(i.id)) return false;
      if (!passes(i, q.filter)) return false;
      if ((q.provider && i.provider !== q.provider) || (q.tag && !i.tags?.includes(q.tag))) return false;
      const text = [i.name, i.prompt, ...(i.tags ?? [])].join('\n').toLowerCase();
      return words.every((w) => text.includes(w));
    };
    const direction = q.sort === 'oldest' ? 1 : -1;
    const items = all.filter(wanted).sort((a, b) => direction * (a.createdAt - b.createdAt));
    const counts = new Map<string, number>();
    for (const tag of all.flatMap((i) => i.tags ?? [])) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const offset = q.offset ?? 0;
    return {
      items: items.slice(offset, offset + (q.limit ?? 60)),
      total: items.length,
      tags: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    };
  }

  /** Files that are listed already are returned as they are. */
  add(entries: readonly NewItem[]): Promise<LibraryItem[]> {
    return this.store.update((index) => {
      const known = new Map(index.items.map((i) => [pathKey(i.path), i]));
      return entries.map(({ references, ...entry }) => {
        const file = path.resolve(entry.path);
        let item = known.get(pathKey(file));
        if (!item) {
          const from = (references ?? []).map((r) => known.get(pathKey(r))?.id).filter((id) => id !== undefined);
          item = { id: newId(), createdAt: Date.now(), name: displayName(file, entry.prompt), ...entry, path: file, ...(from.length ? { references: from } : {}) };
          index.items.push(item);
          known.set(pathKey(file), item);
        }
        return item;
      });
    });
  }

  /** Copy a file into the library folder. The same one is not stored twice. */
  async import(name: string, bytes: Buffer, outputDir: string): Promise<LibraryItem> {
    const ext = detectVideoExt(bytes) ?? detectImageExt(bytes);
    if (!ext || !(IMAGE_FILE.test('.' + ext) || VIDEO_FILE.test('.' + ext))) {
      throw new InvalidInputError(`「${name}」不是可用的图片或视频。支持 PNG、JPG、WebP、GIF、AVIF 和 MP4、MOV、WebM。`);
    }
    const twin = this.store.read().items.find((i) => {
      try {
        return i.bytes === bytes.length && fs.readFileSync(i.path).equals(bytes);
      } catch {
        return false;
      }
    });
    if (twin) return twin;
    const dir = path.join(outputDir, IMPORT_FOLDER);
    fs.mkdirSync(dir, { recursive: true });
    const file = writeUnique(dir, sanitizeBaseName(name), ext, bytes);
    const [item] = await this.add([{ path: file, source: 'imported', bytes: bytes.length, ...facts(bytes, bytes)! }]);
    return item;
  }

  update(ids: readonly string[], change: (item: LibraryItem) => void): Promise<LibraryItem[]> {
    return this.store.update((index) => {
      const items = index.items.filter((i) => ids.includes(i.id));
      items.forEach(change);
      return items;
    });
  }

  /** Take items out of the library; the files go to the recycle bin unless `keepFiles`. */
  async remove(ids: readonly string[], keepFiles = false): Promise<number> {
    const items = this.get(ids);
    if (!keepFiles) await moveToTrash(items.map((i) => i.path).filter((f) => fs.existsSync(f)));
    const gone = new Set(items.filter((i) => keepFiles || !fs.existsSync(i.path)).map((i) => i.id));
    await this.store.update((index) => {
      index.items = index.items.filter((i) => !gone.has(i.id));
    });
    if (gone.size < items.length) throw new InvalidInputError(`有 ${items.length - gone.size} 个文件没能移到回收站，可能正被其他程序使用。`);
    return gone.size;
  }

  /** Add images and videos that are in the folder but not in the library. */
  async scan(dir: string): Promise<number> {
    const known = new Set(this.store.read().items.map((i) => pathKey(i.path)));
    const found: NewItem[] = [];
    const walk = (folder: string, depth: number) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory() && depth < 3 && !entry.name.startsWith('.')) walk(file, depth + 1);
        if (found.length >= SCAN_LIMIT) return;
        if (!entry.isFile() || !(IMAGE_FILE.test(entry.name) || VIDEO_FILE.test(entry.name)) || known.has(pathKey(file))) continue;
        const { head, stat } = readHead(file);
        const about = facts(head, file);
        if (!about) continue;
        found.push({
          path: file,
          source: path.basename(folder) === IMPORT_FOLDER ? 'imported' : 'generated',
          createdAt: Math.round(stat.mtimeMs),
          bytes: stat.size,
          ...about,
          ...(AUTO_NAME.test(entry.name) ? { provider: AUTO_NAME.exec(entry.name)![1] as Channel } : {}),
        });
      }
    };
    if (fs.existsSync(dir)) walk(dir, 0);
    if (found.length) await this.add(found);
    return found.length;
  }

  /** Once: pick up the images made before the library existed. */
  async firstScan(dir: string): Promise<void> {
    if (this.store.read().scanned) return;
    await this.scan(dir);
    await this.store.update((index) => {
      index.scanned = true;
    });
  }
}

/** Called after every generation, whatever started it. */
export async function recordGenerated(result: RoutedResult, opts: GenerateOptions, library = new Library()): Promise<void> {
  const videos = (result.videos ?? []).map(({ durationSec, ...video }) => ({ ...video, kind: 'video' as const, ...(durationSec ? { durationSec } : {}) }));
  await library.add([...result.images, ...videos].map((file) => ({
    ...file,
    source: 'generated',
    prompt: opts.prompt,
    provider: result.actualProvider,
    ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
    references: opts.referenceImages,
  })));
}
