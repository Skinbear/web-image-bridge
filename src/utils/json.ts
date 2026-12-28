import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
}

/** Longer than Windows lets a process wait for its turn when all processors are busy: about four seconds. */
const REPLACE_MS = 10_000;
const nobody = new Int32Array(new SharedArrayBuffer(4));

/**
 * Windows refuses to replace a file while somebody reads it. That takes a fraction of a millisecond, but on a busy
 * computer the reader can be stopped in the middle of it, for seconds. A timer alone is no way to wait: those of all
 * processes end in step, so that writer and reader would meet again every time.
 */
function replace(tmp: string, file: string): void {
  for (const start = performance.now(); ; ) {
    try {
      return fs.renameSync(tmp, file);
    } catch (e) {
      const busy = process.platform === 'win32' && /^(EPERM|EACCES|EBUSY)$/.test((e as NodeJS.ErrnoException).code ?? '');
      if (!busy || performance.now() - start > REPLACE_MS) throw e;
    }
    // The reader needs a processor to get on with it.
    if (performance.now() - start > 50) Atomics.wait(nobody, 0, 0, 10);
    for (const go = performance.now() + Math.random() * 6; performance.now() < go; );
  }
}

/**
 * Readers see either the old file or the entire new file, never a partial JSON document. `flush`: it is on the disk when
 * this returns, whatever happens to the computer afterwards.
 */
export function writeJsonAtomic(file: string, value: unknown, mode?: number, flush = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf-8', flag: 'wx', mode, flush });
    replace(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
