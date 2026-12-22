/** Scaled copies for the pages, kept in ~/.web-image-bridge/studio/previews. */
import fs from 'node:fs';
import path from 'node:path';
import type { Preview } from '../runner.js';
import { createLogger } from '../utils/logger.js';
import type { ImageSize, LibraryItem } from './types.js';

const log = createLogger('previews');

type Scaled = Exclude<ImageSize, 'full'>;
const MAX_SIDE: Record<Scaled, number> = { thumb: 400, view: 1600 };
type Item = Pick<LibraryItem, 'id' | 'path'>;
/** Made in one go. Pictures that somebody waits for go into the next group. */
const GROUP = 24;

interface Wanted {
  item: Item;
  file: string;
  done: Promise<void>;
  finish: () => void;
}

/** `each` is called for every picture as soon as it is ready, for those that support it. */
export type MakePreviews = (files: string[], maxSide: number, each: (index: number, preview: Preview | null) => void) => Promise<(Preview | null)[]>;

export class Previews {
  /** Per size: what somebody waits for, and what may be asked for next. */
  private readonly queues: Record<Scaled, { now: Map<string, Wanted>; later: Map<string, Wanted>; running: boolean }>;
  /** Not an image the browser can show: do not try again. */
  private readonly failed = new Set<string>();

  constructor(private readonly dir: string, private readonly make: MakePreviews) {
    const queue = () => ({ now: new Map<string, Wanted>(), later: new Map<string, Wanted>(), running: false });
    this.queues = { thumb: queue(), view: queue() };
  }

  private file(id: string, size: Scaled): string {
    return path.join(this.dir, `${id}-${size}.jpg`);
  }

  /** null means unscalable, undefined means not ready. A page retries, MCP waits. */
  async get(item: Item, size: Scaled, wait = true): Promise<string | null | undefined> {
    const file = this.file(item.id, size);
    if (fs.existsSync(file)) return file;
    if (this.failed.has(file)) return null;
    const { done } = this.want(item, size, 'now');
    if (!wait) return undefined;
    await done;
    return fs.existsSync(file) ? file : this.failed.has(file) ? null : undefined;
  }

  /** Have these ready before a page asks for them. */
  prepare(items: readonly Item[], size: Scaled): void {
    for (const item of items) {
      const file = this.file(item.id, size);
      if (!this.failed.has(file) && !fs.existsSync(file)) this.want(item, size, 'later');
    }
  }

  private want(item: Item, size: Scaled, when: 'now' | 'later'): Wanted {
    const queue = this.queues[size];
    const known = queue.now.get(item.id) ?? queue.later.get(item.id);
    if (known) {
      if (when === 'now' && queue.later.delete(item.id)) queue.now.set(item.id, known);
      return known;
    }
    let finish = () => {};
    const done = new Promise<void>((resolve) => (finish = resolve));
    const wanted = { item, file: this.file(item.id, size), done, finish };
    queue[when].set(item.id, wanted);
    if (!queue.running) void this.work(size);
    return wanted;
  }

  private async work(size: Scaled): Promise<void> {
    const queue = this.queues[size];
    queue.running = true;
    // Requests of one moment share one page of the browser.
    await new Promise((resolve) => setTimeout(resolve, 40));
    for (;;) {
      const group = [...queue.now.values(), ...queue.later.values()].slice(0, GROUP);
      if (!group.length) break;
      const store = (i: number, preview: Preview | null) => {
        const wanted = group[i];
        const id = wanted.item.id;
        // Already delivered by `each`, or removed while the browser decoded it.
        if ((queue.now.get(id) ?? queue.later.get(id)) !== wanted) return;
        if (preview) {
          fs.mkdirSync(this.dir, { recursive: true });
          fs.writeFileSync(wanted.file, preview.data, 'base64');
        } else this.failed.add(wanted.file);
        this.finish(wanted, size);
      };
      try {
        (await this.make(group.map((w) => w.item.path), MAX_SIDE[size], store)).forEach((p, i) => store(i, p));
      } catch (e) {
        // The browser is busy or missing. The next request tries again, the others would fail, too.
        log.warn(`could not make ${size} previews`, e);
        for (const w of [...queue.now.values(), ...queue.later.values()]) this.finish(w, size);
      }
    }
    queue.running = false;
  }

  private finish(wanted: Wanted, size: Scaled): void {
    this.queues[size].now.delete(wanted.item.id);
    this.queues[size].later.delete(wanted.item.id);
    wanted.finish();
  }

  remove(ids: readonly string[]): void {
    for (const size of Object.keys(MAX_SIDE) as Scaled[]) {
      const queue = this.queues[size];
      for (const id of ids) {
        const wanted = queue.now.get(id) ?? queue.later.get(id);
        if (wanted) this.finish(wanted, size);
        const file = this.file(id, size);
        this.failed.delete(file);
        fs.rmSync(file, { force: true });
      }
    }
  }
}
