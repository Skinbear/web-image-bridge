/** One JSON document shared by several processes: cached reads, locked read-modify-write. */
import fs from 'node:fs';
import { withFileLock } from '../utils/file-lock.js';
import { InvalidInputError } from '../utils/input.js';
import { readJson, writeJsonAtomic } from '../utils/json.js';

/** Changes whenever any process writes the file (writeJsonAtomic creates a new one each time). */
export function fileStamp(file: string): string {
  const s = fs.statSync(file, { throwIfNoEntry: false });
  return s ? `${s.ino}-${s.mtimeMs}-${s.size}` : '';
}

export class JsonStore<T extends object> {
  private cache?: { stamp: string; value: T };

  constructor(readonly file: string, private readonly empty: T) {}

  stamp(): string {
    return fileStamp(this.file);
  }

  /** Do not modify the result: it is the cached value. */
  read(): Readonly<T> {
    const stamp = this.stamp();
    if (!stamp) return this.empty;
    if (this.cache?.stamp !== stamp) this.cache = { stamp, value: this.load() };
    return this.cache.value;
  }

  private load(): T {
    try {
      const value = readJson(this.file);
      if (value && typeof value === 'object' && Array.isArray(value) === Array.isArray(this.empty)) return value as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(this.empty);
    }
    throw new InvalidInputError(`无法读取 ${this.file}，已保留原文件。请检查它的 JSON 格式和读取权限。`);
  }

  /** `fn` changes the value in place; return false to skip the write. */
  update<R>(fn: (value: T) => R): Promise<R> {
    return withFileLock(this.file + '.lock', async () => {
      const value = this.load();
      const result = fn(value);
      if (result !== false) {
        writeJsonAtomic(this.file, value);
        this.cache = { stamp: this.stamp(), value };
      }
      return result;
    }, 10_000);
  }
}
