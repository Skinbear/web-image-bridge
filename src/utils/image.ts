/** Results on disk: validation, extension detection, collision-free naming, de-duplication. Videos: video.ts. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SavedImage } from '../providers/types.js';

const MIN_IMAGE_BYTES = 2048;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);

export function detectImageExt(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'gif';
  const brand = buf.toString('latin1', 4, 12);
  if (/^ftyp(avi[fs]|heic|heix|mif1)$/.test(brand)) {
    if (/heic|heix/.test(brand)) return 'heic';
    if (brand === 'ftypmif1' && !buf.toString('latin1', 16, Math.min(buf.readUInt32BE(0), 96)).includes('avif')) return 'heif';
    return 'avif';
  }
  return null;
}

export function validateImage(buf: Buffer): { ok: true; ext: string } | { ok: false; reason: string } {
  if (buf.length < MIN_IMAGE_BYTES) return { ok: false, reason: `too small (${buf.length} bytes)` };
  const ext = detectImageExt(buf);
  if (!ext) return { ok: false, reason: 'unknown image signature' };
  return { ok: true, ext };
}

/**
 * Ready-made Markdown that shows a saved image in a chat. Chat models get the address wrong when they
 * write it themselves: "/D:/x.png" does not exist, and "D:\\_x.png" loses its backslash (an escape).
 */
export function imageMarkdown(file: string, alt: string): string {
  const address = (path.sep === '\\' ? file.replaceAll('\\', '/') : file).replace(/[%#?<>]/g, encodeURIComponent);
  const text = Array.from(alt.replace(/[[\]\\`*_~<>!|]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 40).join('');
  return `![${text || path.parse(file).name.replace(/[[\]\\]/g, '')}](<${address}>)`;
}

/** Chats do not play local videos: a link opens the file. */
export const videoMarkdown = (file: string, alt: string): string => imageMarkdown(file, alt).slice(1);

export function sanitizeBaseName(name: string): string {
  const cleaned = name
    .replace(/\.(png|jpe?g|webp|gif|avif|bmp|heic|heif|mp4|webm|mov|m4v)$/i, '') // extension comes from the actual bytes
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$|\.+$/g, '');
  // Windows reserves device names even when they have an extension.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)) return '_' + cleaned;
  return cleaned || 'image';
}

function slugFromPrompt(prompt: string): string {
  const s = prompt.trim().slice(0, 24).replace(/[\s\p{P}]+/gu, '_');
  return sanitizeBaseName(s || 'image');
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Reserve and write in one operation. Another provider or process may use the same base. */
export function writeUnique(dir: string, base: string, ext: string, buf: Buffer, reserved?: (file: string) => boolean): string {
  for (let i = 0; ; i++) {
    const file = path.resolve(dir, base + (i ? '-' + i : '') + '.' + ext);
    if (reserved?.(file)) continue;
    let fd: number;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    try {
      try {
        fs.writeFileSync(fd, buf);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
    return file;
  }
}

/** Saves the results of one task under one name. */
export abstract class Saver<T extends { path: string }> {
  readonly saved: T[] = [];
  private readonly seen = new Set<string>();
  private readonly base: string;

  constructor(
    private readonly outputDir: string,
    provider: string,
    prompt: string,
    filename?: string,
  ) {
    fs.mkdirSync(outputDir, { recursive: true });
    this.base = filename ? sanitizeBaseName(filename) : `${provider}-${timestamp()}-${slugFromPrompt(prompt)}`;
  }

  /** The file extension. Throws on invalid data. */
  protected abstract check(buf: Buffer): string;
  protected abstract describe(file: string, buf: Buffer): T;

  /** Returns the absolute saved path, or null when the buffer is a duplicate. Throws on invalid data. */
  save(buf: Buffer): string | null {
    const ext = this.check(buf);
    const hash = crypto.createHash('sha1').update(buf).digest('hex');
    if (this.seen.has(hash)) return null;
    const name = this.saved.length ? this.base + '_' + (this.saved.length + 1) : this.base;
    const file = writeUnique(this.outputDir, name, ext, buf);
    this.saved.push(this.describe(file, buf));
    this.seen.add(hash);
    return file;
  }
}

export class ImageSaver extends Saver<SavedImage> {
  protected check(buf: Buffer): string {
    const v = validateImage(buf);
    if (!v.ok) throw new Error(`Invalid image data: ${v.reason}`);
    return v.ext;
  }

  protected describe(file: string, buf: Buffer): SavedImage {
    const size = imageSize(buf);
    return { path: file, width: size?.width ?? null, height: size?.height ?? null, bytes: buf.length };
  }
}

/** Pixel size from the image header (png / jpeg / gif / webp); null when unknown. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  try {
    const ext = detectImageExt(buf);
    if (ext === 'png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (ext === 'gif') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (ext === 'jpg') {
      let i = 2;
      while (i + 9 < buf.length && buf[i] === 0xff) {
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
    }
    if (ext === 'webp') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  } catch {
    /* truncated header */
  }
  return null;
}
