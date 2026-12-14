import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import type { Sharp } from 'sharp';
import type { ToolResult } from '../registry.js';
import { expandPath, resolveInputPath, writeOutputFile } from './io.js';

export type SharpFn = (typeof import('sharp'))['default'];
let sharpMod: SharpFn | undefined;
/** sharp is loaded on first use so that the server starts fast. */
export async function getSharp(): Promise<SharpFn> {
  if (!sharpMod) {
    sharpMod = (await import('sharp')).default;
    sharpMod.cache(false);
  }
  return sharpMod;
}

export const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.tif', '.tiff', '.heic', '.heif', '.bmp', '.svg', '.ico'];
export const MAX_BATCH = 500;

/** Input fields: one image, or several (paths or globs). */
export const imageIn = {
  file: z.string().optional().describe('Path of the image.'),
  files: z.array(z.string()).optional().describe('Several images, or glob patterns such as "~/Pictures/*.jpg", to process in one call.'),
};

/** Output fields shared by image tools. */
export const imageOut = {
  output_file: z.string().optional().describe('Where to save the result (one input). Default: next to the input, with a suffix.'),
  output_dir: z.string().optional().describe('Folder for the results (handy for batches). Created if missing.'),
  overwrite: z.boolean().default(false).describe('Allow replacing existing files.'),
};

export interface InArgs { file?: string; files?: string[] }
export interface OutArgs { output_file?: string; output_dir?: string; overwrite: boolean }

const hasGlob = (s: string) => /[*?[\]{}]/.test(s);

/** Expand `file` and `files` (with globs) into existing image paths. */
export async function resolveImages(args: InArgs, opts: { allowNone?: boolean } = {}): Promise<string[]> {
  const specs = [...(args.file ? [args.file] : []), ...(args.files ?? [])];
  if (!specs.length) {
    if (opts.allowNone) return [];
    throw new Error('Give `file` (one image) or `files` (paths or globs).');
  }
  const out: string[] = [];
  for (const spec of specs) {
    if (hasGlob(spec)) {
      const { glob } = await import('tinyglobby');
      const hits = await glob(expandPath(spec).replace(/\\/g, '/'), { absolute: true, onlyFiles: true, caseSensitiveMatch: false });
      const imgs = hits.filter((h) => IMAGE_EXTS.includes(extname(h).toLowerCase())).sort();
      if (!imgs.length) throw new Error(`No images match ${spec}.`);
      out.push(...imgs);
    } else out.push(resolveInputPath(spec));
  }
  const unique = [...new Set(out)];
  if (unique.length > MAX_BATCH) throw new Error(`That is ${unique.length} images; the limit is ${MAX_BATCH} per call.`);
  return unique;
}

/** Where to write the result for `input`. `ext` includes the dot. */
export function outputPathFor(input: string, args: OutArgs, o: { suffix: string; ext?: string; multi: boolean }): string {
  const ext = o.ext ?? extname(input);
  if (args.output_file) {
    if (o.multi) throw new Error('output_file is for a single image. Use output_dir for several.');
    const p = expandPath(args.output_file);
    return extname(p) ? p : `${p}${ext}`;
  }
  const dir = args.output_dir ? expandPath(args.output_dir) : dirname(input);
  const stem = basename(input, extname(input));
  let p = join(dir, `${stem}${args.output_dir || !o.suffix ? '' : `-${o.suffix}`}${ext}`);
  if (p === input && !args.overwrite) p = join(dir, `${stem}-${o.suffix || 'converted'}${ext}`);
  // A name getmcp picked never replaces an existing file: number it instead.
  if (!args.overwrite && existsSync(p)) {
    const base = p.slice(0, -ext.length || undefined);
    for (let n = 2; existsSync(p); n++) p = `${base}-${n}${ext}`;
  }
  return p;
}

export function saveFile(path: string, data: Buffer | Uint8Array | string, overwrite: boolean): string {
  return writeOutputFile(path, data, overwrite);
}

export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export const fileSize = (p: string) => (existsSync(p) ? statSync(p).size : 0);

/**
 * Run `work` on each input. One input: its line is the result. Several: a summary plus a line
 * each; a failing file is reported without stopping the batch.
 */
export async function runBatch(inputs: string[], work: (input: string) => Promise<string>, verb = 'Processed'): Promise<ToolResult> {
  if (inputs.length === 1) {
    const line = await work(inputs[0]!);
    return { text: line, data: { results: [line] } };
  }
  const lines: string[] = [];
  const errors: string[] = [];
  for (const input of inputs) {
    try {
      lines.push(`✓ ${await work(input)}`);
    } catch (e) {
      errors.push(`✗ ${basename(input)}: ${(e as Error).message}`);
    }
  }
  if (!lines.length) throw new Error(`All ${inputs.length} images failed:\n${errors.join('\n')}`);
  return {
    text: [`${verb} ${lines.length} of ${inputs.length} images${errors.length ? ` (${errors.length} failed)` : ''}.`, ...lines, ...errors].join('\n'),
    data: { ok: lines.length, failed: errors.length },
  };
}

// ---------------------------------------------------------------- formats

export const OUTPUT_FORMATS = ['png', 'jpeg', 'webp', 'avif', 'gif', 'tiff', 'heif', 'bmp', 'ico'] as const;
export type OutFormat = (typeof OUTPUT_FORMATS)[number];

export function formatFromExt(p: string): OutFormat | undefined {
  const e = extname(p).toLowerCase().slice(1);
  const map: Record<string, OutFormat> = { jpg: 'jpeg', jpeg: 'jpeg', png: 'png', webp: 'webp', avif: 'avif', gif: 'gif', tif: 'tiff', tiff: 'tiff', heic: 'heif', heif: 'heif', bmp: 'bmp', ico: 'ico' };
  return map[e];
}

export const extFor = (f: OutFormat) => ({ jpeg: '.jpg', tiff: '.tif', heif: '.heic' } as Record<string, string>)[f] ?? `.${f}`;

/** Open an image with sharp, decoding BMP (which libvips cannot read) by hand, and apply EXIF orientation. */
export async function openImage(input: string | Buffer, opts: { animated?: boolean; orient?: boolean; density?: number } = {}): Promise<Sharp> {
  const sharp = await getSharp();
  if (typeof input === 'string' && extname(input).toLowerCase() === '.bmp') {
    const { data, width, height } = decodeBmp(readFileSync(input));
    return sharp(data, { raw: { width, height, channels: 4 } });
  }
  if (typeof input === 'string' && extname(input).toLowerCase() === '.ico') {
    return sharp(largestIcoImage(readFileSync(input)), { failOn: 'none' });
  }
  const img = sharp(input, { failOn: 'none', animated: opts.animated ?? false, density: opts.density, limitInputPixels: 0x3fff * 0x3fff });
  return opts.orient === false ? img : img.rotate();
}

export interface EncodeOpts { quality?: number; lossless?: boolean; effort?: number; progressive?: boolean; colors?: number }

/** Encode to any OUTPUT_FORMATS entry. */
export async function encode(img: Sharp, format: OutFormat, o: EncodeOpts = {}): Promise<Buffer> {
  const q = o.quality;
  switch (format) {
    case 'jpeg': return img.flatten({ background: '#ffffff' }).jpeg({ quality: q ?? 82, mozjpeg: true, progressive: o.progressive ?? true }).toBuffer();
    case 'png': return img.png({ compressionLevel: 9, effort: o.effort ?? 7, palette: o.colors !== undefined || (q !== undefined && q < 100), quality: q ?? 100, colours: o.colors }).toBuffer();
    case 'webp': return img.webp({ quality: q ?? 80, lossless: o.lossless ?? false, effort: o.effort ?? 4 }).toBuffer();
    case 'avif': return img.avif({ quality: q ?? 55, lossless: o.lossless ?? false, effort: o.effort ?? 4 }).toBuffer();
    case 'heif': return img.heif({ quality: q ?? 60, compression: 'av1', lossless: o.lossless ?? false }).toBuffer();
    case 'gif': return img.gif({ colours: o.colors ?? 256, effort: o.effort ?? 7 }).toBuffer();
    case 'tiff': return img.tiff({ quality: q ?? 90, compression: o.lossless === false ? 'jpeg' : 'lzw' }).toBuffer();
    case 'bmp': {
      const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return encodeBmp(data, info.width, info.height);
    }
    case 'ico': {
      const sharp = await getSharp();
      const base = await img.png().toBuffer();
      const meta = await sharp(base).metadata();
      const sizes = [16, 32, 48, 64, 128, 256].filter((s) => s <= Math.max(meta.width ?? 256, 16));
      const pngs = await Promise.all(sizes.map(async (s) => ({ size: s, png: await sharp(base).resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer() })));
      return encodeIco(pngs);
    }
  }
}

/** 32-bit BMP (BITMAPV4 header with alpha masks), bottom-up. */
export function encodeBmp(rgba: Buffer, width: number, height: number): Buffer {
  const rowBytes = width * 4;
  const header = 14 + 108;
  const buf = Buffer.alloc(header + rowBytes * height);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(header, 10);
  buf.writeUInt32LE(108, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(32, 28);
  buf.writeUInt32LE(3, 30); // BI_BITFIELDS
  buf.writeUInt32LE(rowBytes * height, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0x00ff0000, 54); // R
  buf.writeUInt32LE(0x0000ff00, 58); // G
  buf.writeUInt32LE(0x000000ff, 62); // B
  buf.writeUInt32LE(0xff000000, 66); // A
  buf.write('BGRs', 70, 'ascii'); // LCS_sRGB, stored little-endian
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * rowBytes;
    const dst = header + y * rowBytes;
    for (let x = 0; x < width; x++) {
      const s = src + x * 4, d = dst + x * 4;
      buf[d] = rgba[s + 2]!; buf[d + 1] = rgba[s + 1]!; buf[d + 2] = rgba[s]!; buf[d + 3] = rgba[s + 3]!;
    }
  }
  return buf;
}

/** Decode uncompressed 24/32-bit BMPs (the kind nearly every tool writes). */
export function decodeBmp(buf: Buffer): { data: Buffer; width: number; height: number } {
  if (buf.toString('ascii', 0, 2) !== 'BM') throw new Error('Not a BMP file.');
  const off = buf.readUInt32LE(10);
  const width = buf.readInt32LE(18);
  const rawH = buf.readInt32LE(22);
  const height = Math.abs(rawH);
  const bpp = buf.readUInt16LE(28);
  const comp = buf.readUInt32LE(30);
  if (![24, 32].includes(bpp) || ![0, 3].includes(comp)) throw new Error(`Only uncompressed 24- or 32-bit BMPs are supported (this one is ${bpp}-bit, compression ${comp}).`);
  const rowBytes = Math.ceil((width * bpp) / 32) * 4;
  const out = Buffer.alloc(width * height * 4);
  const hasAlpha = bpp === 32 && (comp === 3 ? buf.readUInt32LE(14) >= 56 && buf.readUInt32LE(66) !== 0 : true);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const srcRow = off + (rawH > 0 ? height - 1 - y : y) * rowBytes;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * (bpp / 8), d = (y * width + x) * 4;
      out[d] = buf[s + 2]!; out[d + 1] = buf[s + 1]!; out[d + 2] = buf[s]!;
      const a = bpp === 32 && hasAlpha ? buf[s + 3]! : 255;
      out[d + 3] = a;
      if (a) anyAlpha = true;
    }
  }
  if (!anyAlpha) for (let i = 3; i < out.length; i += 4) out[i] = 255; // all-zero alpha means "no alpha"
  return { data: out, width, height };
}

/** ICO with PNG-compressed entries (supported by every current OS and browser). */
export function encodeIco(entries: { size: number; png: Buffer }[]): Buffer {
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach((e, i) => {
    const o = 6 + i * 16;
    head[o] = e.size >= 256 ? 0 : e.size;
    head[o + 1] = e.size >= 256 ? 0 : e.size;
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(e.png.length, o + 8);
    head.writeUInt32LE(offset, o + 12);
    offset += e.png.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e.png)]);
}

/** The largest PNG entry in an ICO file (BMP-style entries are not supported). */
function largestIcoImage(buf: Buffer): Buffer {
  const n = buf.readUInt16LE(4);
  let best: Buffer | undefined, bestSize = -1;
  for (let i = 0; i < n; i++) {
    const o = 6 + i * 16;
    const size = buf[o] || 256;
    const len = buf.readUInt32LE(o + 8), at = buf.readUInt32LE(o + 12);
    const data = buf.subarray(at, at + len);
    if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) && size > bestSize) {
      best = data;
      bestSize = size;
    }
  }
  if (!best) throw new Error('This ICO has no PNG-compressed images, which is all getmcp can read.');
  return best;
}

/** Parse "#rgb", "#rrggbb", "#rrggbbaa", "transparent" or a CSS name into sharp's colour object. */
export function parseColor(c: string): { r: number; g: number; b: number; alpha: number } {
  const s = c.trim().toLowerCase();
  if (s === 'transparent' || s === 'none') return { r: 0, g: 0, b: 0, alpha: 0 };
  const names: Record<string, string> = { white: '#ffffff', black: '#000000', red: '#ff0000', green: '#00ff00', blue: '#0000ff', gray: '#808080', grey: '#808080', yellow: '#ffff00' };
  let hex = names[s] ?? s;
  if (!hex.startsWith('#')) hex = `#${hex}`;
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(hex);
  if (!m) throw new Error(`Cannot read the colour "${c}". Use hex like #ff8800, #ff880080, or "transparent".`);
  let h = m[1]!;
  if (h.length <= 4) h = [...h].map((x) => x + x).join('');
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), alpha: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
}
