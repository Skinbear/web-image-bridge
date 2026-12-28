/** Made-up media files: only their headers mean something. */
const u32 = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4));
  return b;
};
function box(type: string, ...parts: Buffer[]): Buffer {
  const size = parts.reduce((n, p) => n + p.length, 8);
  return Buffer.concat([u32(size), Buffer.from(type, 'latin1'), ...parts]);
}

export interface Clip {
  width?: number;
  height?: number;
  seconds?: number;
  /** Filmed with a phone held upright. */
  turned?: boolean;
  brand?: string;
  /** Header at the end of the file, as cameras write it. */
  headerLast?: boolean;
  /** Makes the bytes of one clip differ from another. */
  fill?: number;
  /** Of the pictures in it. */
  bytes?: number;
}

/** An MP4 with an audio track before the picture. */
export function mp4({ width = 1280, height = 720, seconds = 4, turned = false, brand = 'isom', headerLast = false, fill = 0, bytes = 20 * 1024 }: Clip = {}): Buffer {
  const one = 0x10000;
  const straight = [one, 0, 0, 0, one, 0, 0, 0, 0x40000000];
  const matrix = turned ? [0, one, 0, -one, 0, 0, height * one, 0, 0x40000000] : straight;
  const track = (w: number, h: number, m: number[]) => box('trak', box('tkhd', u32(7, 0, 0, 1, 0, seconds * 1000, 0, 0, 0, 0, ...m, w * one, h * one)));
  const moov = box('moov', box('mvhd', u32(0, 0, 0, 1000, seconds * 1000)), track(0, 0, straight), track(width, height, matrix));
  const mdat = box('mdat', Buffer.alloc(bytes, fill));
  const ftyp = box('ftyp', Buffer.from(brand, 'latin1'), u32(512), Buffer.from('isomiso2mp41', 'latin1'));
  return Buffer.concat([ftyp, ...(headerLast ? [mdat, moov] : [moov, mdat])]);
}
