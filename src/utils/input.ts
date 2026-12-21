/** Validate local inputs once, before opening a browser or submitting a paid request. */
import fs from 'node:fs';
import path from 'node:path';
import { detectImageExt } from './image.js';

export const ASPECT_RATIO = /^[1-9]\d?:[1-9]\d?$/;

export class InvalidInputError extends Error {}

function isReferenceImage(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    const fd = fs.openSync(file, 'r');
    try {
      // Tiny references are valid. The minimum size for downloaded results does not apply.
      const head = Buffer.alloc(1024);
      const bytes = head.subarray(0, fs.readSync(fd, head));
      if (detectImageExt(bytes)) return true;
      return /^(BM|II\x2a\x00|MM\x00\x2a)/.test(bytes.toString('latin1', 0, 4)) ||
        /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString('utf-8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function referencePaths(files: readonly string[]): string[] {
  const paths = files.map((file) => path.resolve(file));
  const invalid = paths.filter((file) => !isReferenceImage(file));
  if (invalid.length) throw new InvalidInputError('参考图不存在、无法读取或没有可识别的图片文件头。请检查路径和格式。' + invalid.join('、'));
  return paths;
}

/** A missing directory can be created by ImageSaver. An existing file in the path cannot. */
export function outputPath(dir: string): string {
  const absolute = path.resolve(dir);
  let ancestor = absolute;
  for (;;) {
    try {
      if (!fs.statSync(ancestor).isDirectory()) break;
      fs.accessSync(ancestor, fs.constants.W_OK);
      return absolute;
    } catch (e) {
      const parent = path.dirname(ancestor);
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) break;
      ancestor = parent;
    }
  }
  throw new InvalidInputError('无法写入输出目录，请检查目录路径和写入权限。' + absolute);
}
