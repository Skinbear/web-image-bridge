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

interface Batch {
  items: Map<string, Item>;
  done: Promise<void>;
}

export class Previews {
  /** Requests of one moment share one page of the browser. */
  private readonly next = new Map<Scaled, Batch>();
  private readonly failed = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly make: (files: string[], maxSide: number) => Promise<(Preview | null)[]>,
  ) {}

  private file(id: string, size: Scaled): string {
    return path.join(this.dir, `${id}-${size}.jpg`);
  }

  /** Path of the scaled copy, or null when there is none and it cannot be made now. */
  async get(item: Item, size: Scaled): Promise<string | null> {
    const file = this.file(item.id, size);
    if (!fs.existsSync(file) && !this.failed.has(file)) await this.request(item, size);
    return fs.existsSync(file) ? file : null;
  }

  private request(item: Item, size: Scaled): Promise<void> {
    let batch = this.next.get(size);
    if (!batch) {
      const items = new Map<string, Item>();
      const done = new Promise<void>((resolve) => setTimeout(resolve, 40)).then(() => {
        this.next.delete(size);
        return this.run([...items.values()], size);
      });
      batch = { items, done };
      this.next.set(size, batch);
    }
    batch.items.set(item.id, item);
    return batch.done;
  }

  private async run(items: Item[], size: Scaled): Promise<void> {
    try {
      const previews = await this.make(items.map((i) => i.path), MAX_SIDE[size]);
      fs.mkdirSync(this.dir, { recursive: true });
      previews.forEach((p, i) => {
        const file = this.file(items[i].id, size);
        if (p) fs.writeFileSync(file, p.data, 'base64');
        else this.failed.add(file); // Not an image the browser can show: do not try again.
      });
    } catch (e) {
      // The browser is busy or missing. The next request tries again.
      log.warn(`could not make ${items.length} preview(s)`, e);
    }
  }

  remove(ids: readonly string[]): void {
    for (const id of ids) for (const size of Object.keys(MAX_SIDE) as Scaled[]) fs.rmSync(this.file(id, size), { force: true });
  }
}
