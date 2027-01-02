/**
 * The library: ~/.web-image-bridge/studio/library.json lists generated and imported images and
 * videos. It is only an index, the files stay in the user's folders. CLI and MCP server add what
 * they generate (recordGenerated), the studio service does everything else.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RoutedResult } from '../providers/router.js';
import { PROVIDERS, type GenerateOptions } from '../providers/types.js';
import { detectImageExt, imageSize, sanitizeBaseName, writeUnique } from '../utils/image.js';
import { InvalidInputError } from '../utils/input.js';
import { APP_HOME, createLogger } from '../utils/logger.js';
import { detectVideoExt, videoInfo, VIDEO_FILE } from '../utils/video.js';
import { moveToTrash } from './shell.js';
import { JsonStore } from './store.js';
import type { Channel, LibraryItem, LibraryQuery } from './types.js';

const log = createLogger('library');
export const STUDIO_DIR = path.join(APP_HOME, 'studio');
/** Imported files are copied into this subfolder of the output folder. */
const IMPORT_FOLDER = 'imported';
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|avif)$/i;
/** File names chosen by Saver. */
const AUTO_NAME = new RegExp(`^(${PROVIDERS.join('|')})-\\d{8}-\\d{6}-`);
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
    // Most sizes are in the first few bytes. Only JPEG can have a long block of metadata first.
    const first = Buffer.allocUnsafe(Math.min(stat.size, 1024));
    const head = first.subarray(0, fs.readSync(fd, first));
    if (head.length >= stat.size || detectImageExt(head) !== 'jpg' || imageSize(head)) return { head, stat };
    const longer = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
    head.copy(longer);
    const read = fs.readSync(fd, longer.subarray(head.length));
    return { head: longer.subarray(0, head.length + read), stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** Compare in chunks: a clip can be 100 MB. A missing file is never a duplicate. */
function sameFile(file: string, bytes: Buffer): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      if (fs.fstatSync(fd).size !== bytes.length) return false;
      const chunk = Buffer.allocUnsafe(Math.min(bytes.length, 256 * 1024));
      for (let start = 0; start < bytes.length;) {
        const n = fs.readSync(fd, chunk);
        if (!n || !chunk.subarray(0, n).equals(bytes.subarray(start, start + n))) return false;
        start += n;
      }
      return true;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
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
  private lookup?: { items: LibraryItem[]; byId: Map<string, LibraryItem> };

  constructor(dir = STUDIO_DIR) {
    this.store = new JsonStore<Index>(path.join(dir, 'library.json'), { items: [] });
  }

  stamp = () => this.store.stamp();

  get size(): number {
    return this.store.read().items.length;
  }

  /** Known items in the order of `ids`. */
  get(ids: readonly string[]): LibraryItem[] {
    if (!ids.length) return [];
    // One index per cached document, shared by all thumbnail requests. External writes replace the document.
    const { items } = this.store.read();
    if (this.lookup?.items !== items) this.lookup = { items, byId: new Map(items.map((i) => [i.id, i])) };
    const { byId } = this.lookup;
    return [...new Set(ids)].map((id) => byId.get(id)).filter((i) => i !== undefined);
  }

  byPath(files: readonly string[]): LibraryItem[] {
    const byPath = new Map(this.store.read().items.map((i) => [pathKey(i.path), i]));
    return files.map((f) => byPath.get(pathKey(f))).filter((i) => i !== undefined);
  }

  list(q: LibraryQuery = {}): { items: LibraryItem[]; total: number; tags: { name: string; count: number }[] } {
    const all = this.store.read().items;
    const source = q.ids ? this.get(q.ids) : all;
    const words = (q.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const wanted = (i: LibraryItem) => {
      if (!passes(i, q.filter)) return false;
      if ((q.provider && i.provider !== q.provider) || (q.tag && !i.tags?.includes(q.tag))) return false;
      if (!words.length) return true;
      const text = [i.name, i.prompt, ...(i.tags ?? [])].join('\n').toLowerCase();
      return words.every((w) => text.includes(w));
    };
    const direction = q.sort === 'oldest' ? 1 : -1;
    const items = source.filter(wanted).sort((a, b) => direction * (a.createdAt - b.createdAt));
    const counts = new Map<string, number>();
    for (const item of all) for (const tag of item.tags ?? []) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const offset = q.offset ?? 0;
    return {
      items: items.slice(offset, offset + (q.limit ?? 60)),
      total: items.length,
      tags: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    };
  }

  /** A file that is listed already is returned as it is. One of another size has taken the place of a deleted one: it gets an item of its own. */
  add(entries: readonly NewItem[]): Promise<LibraryItem[]> {
    return this.store.update((index) => {
      const known = new Map(index.items.map((i) => [pathKey(i.path), i]));
      return entries.map(({ references, ...entry }) => {
        const file = path.resolve(entry.path);
        const listed = known.get(pathKey(file));
        if (listed?.bytes === entry.bytes) return listed;
        const from = (references ?? []).map((r) => known.get(pathKey(r))?.id).filter((id) => id !== undefined);
        const item: LibraryItem = { id: newId(), createdAt: Date.now(), name: displayName(file, entry.prompt), ...entry, path: file, ...(from.length ? { references: from } : {}) };
        if (listed) index.items.splice(index.items.indexOf(listed), 1);
        index.items.push(item);
        known.set(pathKey(file), item);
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
    // A page can upload several files concurrently. Decide and reserve inside one index write.
    let twin: LibraryItem | undefined;
    const added = await this.store.update(({ items }) => {
      twin = items.find((i) => i.bytes === bytes.length && sameFile(i.path, bytes));
      if (twin) return false;
      const dir = path.join(outputDir, IMPORT_FOLDER);
      fs.mkdirSync(dir, { recursive: true });
      // A missing item may still be a reference in someone's draft.
      const reserved = new Set(items.map((i) => pathKey(i.path)));
      const file = writeUnique(dir, sanitizeBaseName(name), ext, bytes, (f) => reserved.has(pathKey(f)));
      const item: LibraryItem = {
        id: newId(), createdAt: Date.now(), name: displayName(file), path: file,
        source: 'imported', bytes: bytes.length, ...facts(bytes, bytes)!,
      };
      items.push(item);
      return item;
    });
    return added || twin!;
  }

  update(ids: readonly string[], change: (item: LibraryItem) => void): Promise<LibraryItem[]> {
    const wanted = new Set(ids);
    return this.store.update((index) => {
      const items = index.items.filter((i) => wanted.has(i.id));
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
    const walk = async (folder: string, depth: number): Promise<void> => {
      // opendir streams batches, letting the service answer clicks between them.
      const entries = await fs.promises.opendir(folder).catch((e) => {
        // Further down some are only for the system, for example when a whole drive was chosen.
        if (!depth && e.code !== 'ENOENT') throw e;
      });
      if (!entries) return;
      for await (const entry of entries) {
        if (found.length >= SCAN_LIMIT) return;
        const file = path.join(folder, entry.name);
        // Not in hidden folders, and not in $RECYCLE.BIN.
        if (entry.isDirectory() && depth < 3 && !/^[.$]/.test(entry.name)) await walk(file, depth + 1);
        if (!entry.isFile() || !(IMAGE_FILE.test(entry.name) || VIDEO_FILE.test(entry.name)) || known.has(pathKey(file))) continue;
        try {
          const { head, stat } = readHead(file);
          const about = facts(head, file);
          if (!about) continue;
          const provider = AUTO_NAME.exec(entry.name)?.[1] as Channel | undefined;
          found.push({
            path: file,
            source: path.basename(folder) === IMPORT_FOLDER ? 'imported' : 'generated',
            createdAt: Math.round(stat.mtimeMs),
            bytes: stat.size,
            ...about,
            ...(provider ? { provider } : {}),
          });
        } catch (e) {
          // Moved since the directory was read, or held by another program: that must not keep out the others.
          log.warn(`not added to the library: ${file}`, e);
        }
      }
    };
    await walk(dir, 0);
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
