/** Video files: detection, whether they are whole, and size and length. Naming and saving are shared with images. */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SavedVideo, VideoMeta } from '../providers/types.js';
import { detectImageExt, Saver } from './image.js';
import { createLogger } from './logger.js';

const log = createLogger('video');
const MIN_VIDEO_BYTES = 10 * 1024;
/** Not even the shortest clip that costs credits is as small as this. */
const MIN_MP4_BYTES = 50 * 1024;
export const VIDEO_FILE = /\.(mp4|webm|mov|m4v)$/i;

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
  /** It ends before the file does, as it says itself. */
  whole: boolean;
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
    yield { type: head.toString('latin1', 4, 8), start: at + header, end: Math.min(to, at + size), whole: at + size <= to };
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

/**
 * What is wrong with an MP4, or undefined. A player loads a clip in pieces, and the first piece begins like the whole
 * file: only the lengths in it tell that something is missing.
 */
export function mp4Problem(buf: Buffer): string | undefined {
  if (buf.length <= MIN_MP4_BYTES) return `too small (${buf.length} bytes)`;
  const ext = detectVideoExt(buf);
  if (ext !== 'mp4' && ext !== 'mov') return 'not an MP4 file';
  const parts = [...boxes((at, length) => buf.subarray(at, at + length), 0, buf.length)];
  const has = (...types: string[]) => parts.some((b) => b.whole && types.includes(b.type));
  // Its header, and the pictures, in one piece or in many.
  return parts.every((b) => b.whole) && has('moov') && has('mdat', 'moof') ? undefined : `cut off after ${buf.length} bytes`;
}

/** What is wrong with the answer of a server that was asked for a whole file, or undefined. */
export function pieceProblem(status: number, headers: Record<string, string>, bytes: number): string | undefined {
  const range = headers['content-range'];
  if (status !== 200 || range) return `HTTP ${status}${range ? `, ${range}` : ''}`;
  // An answer that was compressed on its way is longer than that.
  const length = headers['content-encoding'] ? undefined : headers['content-length'];
  return length === undefined || Number(length) === bytes ? undefined : `${bytes} of ${length} bytes`;
}

/** The full path of a program. Windows would also start one from the current folder, whoever has put it there. */
function onPath(program: string): string | undefined {
  const name = process.platform === 'win32' ? `${program}.exe` : program;
  return (process.env.PATH ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));
}

interface Probed {
  streams?: { codec_type?: string; avg_frame_rate?: string }[];
  format?: { duration?: string };
}

/** What is known about a saved clip: from its header, and from ffprobe where that is installed. */
export async function probeVideo(file: string): Promise<VideoMeta> {
  const { width, height, durationSec } = videoInfo(file);
  const meta: VideoMeta = { bytes: fs.statSync(file).size, ...(width && height ? { width, height } : {}), ...(durationSec ? { durationSec } : {}) };
  const ffprobe = onPath('ffprobe');
  if (!ffprobe) return meta;
  try {
    const { stdout } = await promisify(execFile)(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
      encoding: 'utf-8', timeout: 15_000, windowsHide: true,
    });
    const { streams = [], format } = JSON.parse(stdout) as Probed;
    const [frames, seconds] = (streams.find((s) => s.codec_type === 'video')?.avg_frame_rate ?? '').split('/').map(Number);
    const length = Number(format?.duration);
    if (frames && seconds) meta.fps = Math.round((frames / seconds) * 100) / 100;
    if (length > 0) meta.durationSec = Math.round(length * 100) / 100;
    if (streams.length) meta.hasAudio = streams.some((s) => s.codec_type === 'audio');
  } catch (e) {
    log.warn('ffprobe could not read the clip, using its header', e);
  }
  return meta;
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

/** For clips that have cost credits: only a whole MP4 is saved, byte for byte, with the watermark (SynthID) in it. */
export class Mp4Saver extends VideoSaver {
  protected override check(buf: Buffer): string {
    const problem = mp4Problem(buf);
    if (problem) throw new Error(`Invalid video data: ${problem}`);
    return super.check(buf);
  }
}
