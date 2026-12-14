// Just enough PNG for mask repairs (Dec 14): read a painting's size, decode 8-bit RGB/RGBA/gray
// pixels, and write plain RGB or grayscale PNGs. No image library is bundled with the functions,
// and node:zlib does the compression. Anything unusual (palette, 16-bit, interlaced) decodes to
// null, and the caller falls back to the whole-painting repaint.
import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type Pixels = { w: number; h: number; /** RGB, 3 bytes a pixel, rows top to bottom. */ rgb: Uint8Array };

/** Width and height from the header, or null if this isn't a PNG. */
export function pngSize(bytes: Uint8Array): { w: number; h: number } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 24 || !b.subarray(0, 8).equals(SIGNATURE) || b.toString("latin1", 12, 16) !== "IHDR") return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

/** Decodes an 8-bit, non-interlaced gray, gray+alpha, RGB or RGBA PNG to RGB (alpha dropped). Null otherwise. */
export function decodePng(bytes: Uint8Array): Pixels | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = pngSize(b);
  if (!size) return null;
  const depth = b[24];
  const type = b[25];
  const interlace = b[28];
  const channels = type === 0 ? 1 : type === 4 ? 2 : type === 2 ? 3 : type === 6 ? 4 : 0;
  if (depth !== 8 || !channels || interlace !== 0) return null;
  const idat: Buffer[] = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at);
    const kind = b.toString("latin1", at + 4, at + 8);
    if (kind === "IDAT") idat.push(b.subarray(at + 8, at + 8 + len));
    if (kind === "IEND") break;
    at += 12 + len;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const { w, h } = size;
  const stride = w * channels;
  if (raw.length < h * (stride + 1)) return null;
  const out = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x]!;
      const a = x >= channels ? out[row + x - channels]! : 0;
      const up = y > 0 ? out[prev + x]! : 0;
      const c = y > 0 && x >= channels ? out[prev + x - channels]! : 0;
      let p: number;
      if (filter === 0) p = v;
      else if (filter === 1) p = v + a;
      else if (filter === 2) p = v + up;
      else if (filter === 3) p = v + ((a + up) >> 1);
      else if (filter === 4) {
        const e = a + up - c;
        const pa = Math.abs(e - a), pb = Math.abs(e - up), pc = Math.abs(e - c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c);
      } else return null;
      out[row + x] = p & 0xff;
    }
  }
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < w * h; i++, j += channels) {
    const gray = channels <= 2;
    rgb[i * 3] = out[j]!;
    rgb[i * 3 + 1] = gray ? out[j]! : out[j + 1]!;
    rgb[i * 3 + 2] = gray ? out[j]! : out[j + 2]!;
  }
  return { w, h, rgb };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A lossless PNG: 1 channel (grayscale) or 3 (RGB), 8 bits each. */
export function encodePng(w: number, h: number, pixels: Uint8Array, channels: 1 | 3): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : 2;
  const stride = w * channels;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
