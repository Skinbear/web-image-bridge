/** Image persistence: validation, extension detection, collision-free naming, de-duplication. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MIN_IMAGE_BYTES = 2048;

export function defaultOutputDir(): string {
  return process.env.WEB_IMAGE_OUTPUT_DIR || process.env.WIB_OUTPUT_DIR || path.join(os.homedir(), 'Pictures', 'web-image-bridge');
}

export function detectImageExt(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'gif';
  if (buf.toString('ascii', 4, 12).match(/ftyp(avif|heic|mif1)/)) return 'avif';
  return null;
}

export function validateImage(buf: Buffer): { ok: true; ext: string } | { ok: false; reason: string } {
  if (buf.length < MIN_IMAGE_BYTES) return { ok: false, reason: `too small (${buf.length} bytes)` };
  const ext = detectImageExt(buf);
  if (!ext) return { ok: false, reason: 'unknown image signature' };
  return { ok: true, ext };
}

export function sanitizeBaseName(name: string): string {
  const cleaned = name
    .replace(/\.(png|jpe?g|webp|gif|avif|bmp)$/i, '') // extension comes from the actual bytes
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  return cleaned || 'image';
}

export function slugFromPrompt(prompt: string): string {
  const s = prompt.trim().slice(0, 24).replace(/[\s\p{P}]+/gu, '_');
  return sanitizeBaseName(s || 'image');
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function uniquePath(dir: string, base: string, ext: string): string {
  let candidate = path.join(dir, `${base}.${ext}`);
  let i = 1;
  while (fs.existsSync(candidate)) candidate = path.join(dir, `${base}-${i++}.${ext}`);
  return candidate;
}

export class ImageSaver {
  private seen = new Set<string>();
  private count = 0;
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

  /** Returns the absolute saved path, or null when the buffer is a duplicate. Throws on invalid data. */
  save(buf: Buffer): string | null {
    const v = validateImage(buf);
    if (!v.ok) throw new Error(`Invalid image data: ${v.reason}`);
    const hash = crypto.createHash('sha1').update(buf).digest('hex');
    if (this.seen.has(hash)) return null;
    this.seen.add(hash);
    this.count++;
    const name = this.count === 1 ? this.base : `${this.base}_${this.count}`;
    const file = uniquePath(this.outputDir, name, v.ext);
    fs.writeFileSync(file, buf);
    return path.resolve(file);
  }
}

export function assertReadableFiles(files: string[]): string[] {
  return files.map((f) => {
    const abs = path.resolve(f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`Reference image not found: ${abs}`);
    return abs;
  });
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
