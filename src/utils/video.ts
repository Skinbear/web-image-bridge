/** Video files: detection, and size and length from their header. Naming and saving are shared with images. */
import fs from 'node:fs';
import { detectImageExt, Saver } from './image.js';

const MIN_VIDEO_BYTES = 10 * 1024;
export const VIDEO_FILE = /\.(mp4|webm|mov|m4v)$/i;

export interface SavedVideo {
  path: string;
  width: number | null;
  height: number | null;
  bytes: number;
  durationSec: number | null;
}

export type VideoInfo = Pick<SavedVideo, 'width' | 'height' | 'durationSec'>;

export function detectVideoExt(head: Buffer): 'mp4' | 'mov' | 'webm' | null {
  if (head.length < 12) return null;
  // AVIF and HEIC pictures use the same container.
  if (head.toString('latin1', 4, 8) === 'ftyp') return detectImageExt(head) ? null : head.toString('latin1', 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  if (head.readUInt32BE(0) === 0x1a45dfa3 && head.toString('latin1', 0, 64).includes('webm')) return 'webm';
  return null;
}

type Read = (offset: number, length: number) => Buffer;

interface Box {
  type: string;
  start: number;
  end: number;
}

function* boxes(read: Read, from: number, to: number): Generator<Box> {
  for (let at = from; at + 8 <= to; ) {
    const head = read(at, 16);
    if (head.length < 8) return;
    let size = head.readUInt32BE(0);
    let header = 8;
    if (size === 1 && head.length === 16) {
      size = Number(head.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header) return;
    yield { type: head.toString('latin1', 4, 8), start: at + header, end: Math.min(to, at + size) };
    at += size;
  }
}

/** Reads the `moov` box, which may be at the end of the file. Nothing is known about WebM. */
function readInfo(read: Read, size: number): VideoInfo {
  const info: VideoInfo = { width: null, height: null, durationSec: null };
  try {
    const moov = [...boxes(read, 0, size)].find((b) => b.type === 'moov');
    if (!moov) return info;
    for (const box of boxes(read, moov.start, moov.end)) {
      if (box.type === 'mvhd') {
        const b = read(box.start, 32);
        const long = b[0] === 1;
        const scale = b.readUInt32BE(long ? 20 : 12);
        const units = long ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
        if (scale && units) info.durationSec = Math.round((units / scale) * 100) / 100;
      }
      if (box.type !== 'trak' || info.width) continue;
      const track = [...boxes(read, box.start, box.end)].find((b) => b.type === 'tkhd');
      if (!track) continue;
      const b = read(track.start, track.end - track.start);
      const matrix = b[0] === 1 ? 52 : 40;
      const [width, height] = [b.readUInt32BE(matrix + 36) >>> 16, b.readUInt32BE(matrix + 40) >>> 16];
      if (!width || !height) continue; // an audio track
      // A phone held upright stores a lying picture that is turned by 90 degrees.
      const turned = b.readInt32BE(matrix) === 0 && b.readInt32BE(matrix + 16) === 0;
      [info.width, info.height] = turned ? [height, width] : [width, height];
    }
  } catch {
    /* cut off or unusual: the file may play all the same */
  }
  return info;
}

export function videoInfo(source: Buffer | string): VideoInfo {
  if (typeof source !== 'string') return readInfo((at, length) => source.subarray(at, at + length), source.length);
  const fd = fs.openSync(source, 'r');
  try {
    return readInfo((at, length) => {
      const b = Buffer.alloc(length);
      return b.subarray(0, fs.readSync(fd, b, 0, length, at));
    }, fs.fstatSync(fd).size);
  } finally {
    fs.closeSync(fd);
  }
}

export function validateVideo(buf: Buffer): { ok: true; ext: string } | { ok: false; reason: string } {
  if (buf.length < MIN_VIDEO_BYTES) return { ok: false, reason: `too small (${buf.length} bytes)` };
  const ext = detectVideoExt(buf);
  return ext ? { ok: true, ext } : { ok: false, reason: 'unknown video signature' };
}

export class VideoSaver extends Saver<SavedVideo> {
  protected check(buf: Buffer): string {
    const v = validateVideo(buf);
    if (!v.ok) throw new Error(`Invalid video data: ${v.reason}`);
    return v.ext;
  }

  protected describe(file: string, buf: Buffer): SavedVideo {
    return { path: file, bytes: buf.length, ...videoInfo(buf) };
  }
}
