import { readFileSync } from 'node:fs';
import { exifBytes } from '../lib/exif.js';
import { basename, extname } from 'node:path';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, fmt } from '../lib/io.js';
import { sample } from '../lib/paths.js';
import {
  OUTPUT_FORMATS, type OutFormat, encode, extFor, fileSize, formatFromExt, getSharp, humanBytes, imageIn, imageOut,
  openImage, outputPathFor, parseColor, resolveImages, runBatch, saveFile,
} from '../lib/image.js';

const require = createRequire(import.meta.url);

const pct = (before: number, after: number) => (before ? `${after <= before ? '−' : '+'}${Math.abs(Math.round((1 - after / before) * 100))}%` : '');
const dims = (w?: number, h?: number) => `${w ?? '?'}×${h ?? '?'}`;
const quality = z.number().int().min(1).max(100).optional().describe('Quality for lossy formats (1–100). Defaults suit the web: JPEG 82, WebP 80, AVIF 55.');
const outFormat = z.enum(OUTPUT_FORMATS).optional().describe('Output format. Default: keep the input format.');

/** Pick the output format: explicit, else from output_file, else the input's (BMP/SVG/HEIC inputs become PNG/JPEG). */
function chooseFormat(input: string, explicit: OutFormat | undefined, outputFile?: string, fallback?: OutFormat): OutFormat {
  if (explicit) return explicit;
  if (outputFile && formatFromExt(outputFile)) return formatFromExt(outputFile)!;
  if (fallback) return fallback;
  const f = formatFromExt(input);
  if (!f || f === 'ico') return 'png';
  return f;
}

async function finish(input: string, buf: Buffer, path: string, overwrite: boolean, note = ''): Promise<string> {
  const before = fileSize(input);
  const out = saveFile(path, buf, overwrite);
  const m = await openImage(out, { orient: false }).then((i) => i.metadata()).catch(() => ({ width: undefined, height: undefined }));
  return `${basename(input)} → ${out} (${dims(m.width, m.height)}, ${humanBytes(before)} → ${humanBytes(buf.length)} ${pct(before, buf.length)})${note ? ` ${note}` : ''}`;
}

const sampleArgs = (tmp: string, extra: Record<string, unknown> = {}) => ({ file: sample('photo.jpg'), output_dir: tmp, ...extra });

// ---------------------------------------------------------------- convert

export const imageConvert = defineTool({
  name: 'image_convert',
  title: 'Convert image format',
  category: 'image',
  description:
    'Convert images between PNG, JPEG, WebP, AVIF, GIF, TIFF, HEIC, BMP and ICO (reads SVG too). Works on one file or many (globs). Animated GIFs stay animated when converted to WebP or GIF. Transparency is kept where the format allows it (PNG, WebP, AVIF, GIF, TIFF, BMP, ICO); JPEG gets `background` instead.',
  input: {
    ...imageIn,
    format: outFormat.describe('Target format. Required unless output_file has an extension.'),
    quality,
    lossless: z.boolean().default(false).describe('Lossless WebP/AVIF/HEIC.'),
    background: z.string().default('#ffffff').describe('Fill for transparent areas when the target has no alpha (JPEG).'),
    ...imageOut,
  },
  example: { files: ['~/Pictures/*.png'], format: 'webp', quality: 80, lossless: false, background: '#ffffff', overwrite: false },
  selftest: (tmp) => sampleArgs(tmp, { format: 'webp' }),
  async run(a) {
    const inputs = await resolveImages(a);
    if (!a.format && !(a.output_file && formatFromExt(a.output_file))) throw new Error('Give `format` (png, jpeg, webp, avif, gif, tiff, heif, bmp, ico).');
    return runBatch(inputs, async (input) => {
      const format = chooseFormat(input, a.format, a.output_file);
      const animated = ['.gif', '.webp'].includes(extname(input).toLowerCase()) && (format === 'gif' || format === 'webp');
      let img = await openImage(input, { animated });
      if (format === 'jpeg') img = img.flatten({ background: parseColor(a.background) });
      const buf = await encode(img, format, { quality: a.quality, lossless: a.lossless });
      return finish(input, buf, outputPathFor(input, a, { suffix: '', ext: extFor(format), multi: inputs.length > 1 }), a.overwrite);
    }, 'Converted');
  },
});

// ---------------------------------------------------------------- resize

export const imageResize = defineTool({
  name: 'image_resize',
  title: 'Resize images',
  category: 'image',
  description:
    'Resize one or many images by width and/or height, by percentage, or to fit a longest side. fit: inside (keep aspect, fit within the box; default), cover (fill and crop, with smart focus), contain (fit and pad with background), fill (stretch). Never enlarges unless allowed.',
  input: {
    ...imageIn,
    width: z.number().int().positive().max(20000).optional(),
    height: z.number().int().positive().max(20000).optional(),
    scale: z.number().positive().max(1000).optional().describe('Percentage, e.g. 50 for half size.'),
    max_side: z.number().int().positive().optional().describe('Longest side in pixels, e.g. 1920.'),
    fit: z.enum(['inside', 'cover', 'contain', 'fill', 'outside']).default('inside'),
    focus: z.enum(['center', 'attention', 'entropy', 'top', 'bottom', 'left', 'right']).default('attention').describe('cover: which part to keep. attention finds the most interesting area.'),
    background: z.string().default('#ffffff00').describe('contain: padding colour.'),
    enlarge: z.boolean().default(false).describe('Allow making images bigger.'),
    format: outFormat,
    quality,
    ...imageOut,
  },
  example: { files: ['~/Desktop/photos/*.jpg'], max_side: 1600, fit: 'inside', focus: 'attention', background: '#ffffff00', enlarge: false, quality: 82, output_dir: '~/Desktop/photos/resized', overwrite: false },
  selftest: (tmp) => sampleArgs(tmp, { width: 200 }),
  async run(a) {
    if (!a.width && !a.height && !a.scale && !a.max_side) throw new Error('Give width, height, scale or max_side.');
    const inputs = await resolveImages(a);
    const sharp = await getSharp();
    return runBatch(inputs, async (input) => {
      const format = chooseFormat(input, a.format, a.output_file);
      const base = await openImage(input);
      const raw = await base.toBuffer({ resolveWithObject: true });
      const { width: W, height: H } = raw.info;
      let w = a.width, h = a.height;
      if (a.scale) { w = Math.max(1, Math.round((W * a.scale) / 100)); h = Math.max(1, Math.round((H * a.scale) / 100)); }
      if (a.max_side) { const k = a.max_side / Math.max(W, H); w = Math.round(W * k); h = Math.round(H * k); }
      const pos = ({ center: 'centre', attention: sharp.strategy.attention, entropy: sharp.strategy.entropy } as Record<string, string | number>)[a.focus] ?? a.focus;
      const img = sharp(raw.data).resize({ width: w, height: h, fit: a.scale || a.max_side ? 'fill' : a.fit, position: pos, background: parseColor(a.background), withoutEnlargement: !a.enlarge });
      const buf = await encode(img, format, { quality: a.quality });
      const grew = (w ?? 0) > W || (h ?? 0) > H;
      return finish(input, buf, outputPathFor(input, a, { suffix: 'resized', ext: extFor(format), multi: inputs.length > 1 }), a.overwrite, `from ${W}×${H}${grew && !a.enlarge ? ' (not enlarged; pass enlarge: true to upscale)' : ''}`);
    }, 'Resized');
  },
});

// ---------------------------------------------------------------- crop

export const imageCrop = defineTool({
  name: 'image_crop',
  title: 'Crop images',
  category: 'image',
  description:
    'Crop images. box: exact rectangle (left, top, width, height in px or "%"). aspect: largest crop at a ratio like "16:9", "1:1", "4:5", keeping the most interesting area (focus). circle: round avatar with transparent corners (PNG/WebP). trim: remove plain borders automatically.',
  input: {
    ...imageIn,
    mode: z.enum(['box', 'aspect', 'circle', 'trim']).default('aspect'),
    left: z.union([z.number(), z.string()]).optional().describe('box: px, or a percentage like "10%".'),
    top: z.union([z.number(), z.string()]).optional(),
    width: z.union([z.number(), z.string()]).optional(),
    height: z.union([z.number(), z.string()]).optional(),
    aspect: z.string().default('1:1').describe('aspect/circle: ratio, e.g. 16:9, 4:3, 1:1, 9:16.'),
    focus: z.enum(['center', 'attention', 'entropy', 'top', 'bottom', 'left', 'right']).default('attention'),
    size: z.number().int().positive().optional().describe('aspect/circle: also resize to this width.'),
    threshold: z.number().min(0).max(255).default(10).describe('trim: colour tolerance.'),
    format: outFormat,
    quality,
    ...imageOut,
  },
  example: { file: '~/Pictures/me.jpg', mode: 'circle', aspect: '1:1', focus: 'attention', size: 512, threshold: 10, overwrite: false },
  selftest: (tmp) => sampleArgs(tmp, { mode: 'circle', size: 128 }),
  async run(a) {
    const inputs = await resolveImages(a);
    const sharp = await getSharp();
    return runBatch(inputs, async (input) => {
      const raw = await (await openImage(input)).toBuffer({ resolveWithObject: true });
      const { width: W, height: H } = raw.info;
      let img = sharp(raw.data);
      let format = chooseFormat(input, a.format, a.output_file);
      const px = (v: number | string | undefined, total: number, name: string) => {
        if (v === undefined) throw new Error(`box mode needs ${name}.`);
        const n = typeof v === 'string' && v.trim().endsWith('%') ? (parseFloat(v) / 100) * total : Number(v);
        if (!Number.isFinite(n) || n < 0) throw new Error(`Bad ${name}: ${v}`);
        return Math.round(n);
      };
      const ratio = () => {
        const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(a.aspect.trim());
        if (!m) throw new Error(`Cannot read aspect "${a.aspect}". Use e.g. 16:9.`);
        return Number(m[1]) / Number(m[2]);
      };
      const pos = ({ center: 'centre', attention: sharp.strategy.attention, entropy: sharp.strategy.entropy } as Record<string, string | number>)[a.focus] ?? a.focus;
      if (a.mode === 'box') {
        const l = px(a.left ?? 0, W, 'left'), t = px(a.top ?? 0, H, 'top');
        const w = Math.min(px(a.width, W, 'width'), W - l), h = Math.min(px(a.height, H, 'height'), H - t);
        if (w <= 0 || h <= 0) throw new Error(`The box is outside the ${W}×${H} image.`);
        img = img.extract({ left: l, top: t, width: w, height: h });
      } else if (a.mode === 'trim') {
        img = img.trim({ threshold: a.threshold });
      } else {
        const r = a.mode === 'circle' ? 1 : ratio();
        let cw = W, ch = Math.round(W / r);
        if (ch > H) { ch = H; cw = Math.round(H * r); }
        const out = a.size ? { width: a.size, height: Math.round(a.size / r) } : { width: cw, height: ch };
        img = sharp(await img.resize({ ...out, fit: 'cover', position: pos }).toBuffer());
        if (a.mode === 'circle') {
          const d = out.width;
          const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${d}" height="${d}"><circle cx="${d / 2}" cy="${d / 2}" r="${d / 2}"/></svg>`);
          img = sharp(await img.ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer());
          if (!['png', 'webp', 'avif', 'gif', 'tiff', 'heif'].includes(format)) format = 'png';
        }
      }
      const buf = await encode(img, format, { quality: a.quality });
      return finish(input, buf, outputPathFor(input, a, { suffix: a.mode === 'circle' ? 'circle' : 'cropped', ext: extFor(format), multi: inputs.length > 1 }), a.overwrite);
    }, 'Cropped');
  },
});

// ---------------------------------------------------------------- rotate

export const imageRotate = defineTool({
  name: 'image_rotate',
  title: 'Rotate and flip images',
  category: 'image',
  description:
    'Rotate by any angle (90, 180, 270 are lossless in quality; other angles fill corners with background), flip vertically, mirror horizontally. EXIF orientation is applied first, so photos from phones come out upright.',
  input: {
    ...imageIn,
    angle: z.number().default(0).describe('Degrees clockwise.'),
    flip: z.boolean().default(false).describe('Upside down (vertical flip).'),
    mirror: z.boolean().default(false).describe('Left-right mirror (horizontal flip).'),
    background: z.string().default('#ffffff00').describe('Corner fill for non-right angles.'),
    format: outFormat,
    quality,
    ...imageOut,
  },
  example: { file: '~/Pictures/scan.jpg', angle: 90, flip: false, mirror: false, background: '#ffffff00', overwrite: false },
  selftest: (tmp) => sampleArgs(tmp, { angle: 90, mirror: true }),
  async run(a) {
    if (!a.angle && !a.flip && !a.mirror) throw new Error('Give angle, flip or mirror.');
    const inputs = await resolveImages(a);
    const sharp = await getSharp();
    return runBatch(inputs, async (input) => {
      let format = chooseFormat(input, a.format, a.output_file);
      const raw = await (await openImage(input)).toBuffer();
      let img = sharp(raw);
      if (a.angle % 360) img = img.rotate(a.angle, { background: parseColor(a.background) });
      if (a.flip) img = img.flip();
      if (a.mirror) img = img.flop();
      if (a.angle % 90 && parseColor(a.background).alpha < 1 && format === 'jpeg') format = 'png';
      const buf = await encode(img, format, { quality: a.quality ?? 92 });
      return finish(input, buf, outputPathFor(input, a, { suffix: 'rotated', ext: extFor(format), multi: inputs.length > 1 }), a.overwrite);
    }, 'Rotated');
  },
});

// ---------------------------------------------------------------- compress

export const imageCompress = defineTool({
  name: 'image_compress',
  title: 'Compress images',
  category: 'image',
  description:
    'Make images smaller for the web or email: re-encode with a quality setting, hit a target size (target_kb, found by search), optionally cap the longest side and switch to WebP/AVIF. Metadata is removed. If the result would be larger than the original, the original is kept and nothing is written.',
  input: {
    ...imageIn,
    quality: z.number().int().min(1).max(100).optional().describe('Quality; ignored when target_kb is set.'),
    target_kb: z.number().positive().optional().describe('Aim for at most this many KB per image.'),
    max_side: z.number().int().positive().optional().describe('Also shrink so the longest side is at most this.'),
    format: z.enum(['keep', 'jpeg', 'webp', 'avif', 'png']).default('keep'),
    ...imageOut,
  },
  example: { files: ['~/Desktop/upload/*.jpg'], target_kb: 200, max_side: 2000, format: 'keep', output_dir: '~/Desktop/upload/small', overwrite: false },
  selftest: (tmp) => sampleArgs(tmp, { target_kb: 6 }),
  async run(a) {
    const inputs = await resolveImages(a);
    const sharp = await getSharp();
    return runBatch(inputs, async (input) => {
      const format: OutFormat = a.format === 'keep' ? chooseFormat(input, undefined, a.output_file) : a.format;
      let raw = await (await openImage(input, { animated: format === 'gif' || format === 'webp' })).toBuffer();
      if (a.max_side) raw = await sharp(raw).resize({ width: a.max_side, height: a.max_side, fit: 'inside', withoutEnlargement: true }).toBuffer();
      const enc = (q?: number, colors?: number, src = raw) => encode(sharp(src), format, { quality: q, colors });
      let buf: Buffer;
      let note = '';
      if (a.target_kb) {
        const limit = a.target_kb * 1024;
        if (['jpeg', 'webp', 'avif', 'heif'].includes(format)) {
          let lo = 5, hi = 95, best: Buffer | undefined;
          let src = raw;
          for (let shrink = 0; shrink < 6 && !best; shrink++) {
            lo = 5; hi = 95;
            while (lo <= hi) {
              const q = Math.floor((lo + hi) / 2);
              const b = await enc(q, undefined, src);
              if (b.length <= limit) { best = b; note = `quality ${q}${shrink ? `, scaled to ${Math.round(0.8 ** shrink * 100)}%` : ''}`; lo = q + 1; } else hi = q - 1;
            }
            if (!best) src = await sharp(src).resize({ width: Math.round(((await sharp(src).metadata()).width ?? 1000) * 0.8) }).toBuffer();
          }
          if (!best) throw new Error(`Could not get under ${a.target_kb} KB even at low quality and reduced size.`);
          buf = best;
        } else {
          let b = await enc(100);
          let src = raw;
          for (const colors of [256, 128, 64, 32, 16]) {
            if (b.length <= limit) break;
            b = await enc(undefined, colors, src);
            note = `${colors}-colour palette`;
          }
          for (let i = 0; i < 6 && b.length > limit; i++) {
            src = await sharp(src).resize({ width: Math.round(((await sharp(src).metadata()).width ?? 1000) * 0.8) }).toBuffer();
            b = await enc(undefined, 64, src);
            note = `64-colour palette, scaled down`;
          }
          buf = b;
        }
      } else {
        buf = await enc(a.quality ?? (format === 'png' ? 80 : undefined));
      }
      const before = fileSize(input);
      if (buf.length >= before && format === formatFromExt(input) && !a.max_side) return `${basename(input)}: already well compressed (${humanBytes(before)}); left unchanged.`;
      return finish(input, buf, outputPathFor(input, a, { suffix: 'min', ext: extFor(format), multi: inputs.length > 1 }), a.overwrite, note ? `[${note}]` : '');
    }, 'Compressed');
  },
});

// ---------------------------------------------------------------- metadata

/** Remove EXIF/XMP/IPTC/comments from a JPEG without re-encoding. */
function stripJpeg(buf: Buffer, keepIcc: boolean): Buffer {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('Not a JPEG.');
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) throw new Error('Unexpected JPEG structure.');
    const marker = buf[i + 1]!;
    if (marker === 0xda) { parts.push(buf.subarray(i)); break; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { parts.push(buf.subarray(i, i + 2)); i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    const seg = buf.subarray(i, i + 2 + len);
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keep = !isApp ? marker !== 0xfe : marker === 0xe0 || marker === 0xee || (marker === 0xe2 && keepIcc && seg.toString('latin1', 4, 15) === 'ICC_PROFILE');
    if (keep) parts.push(seg);
    i += 2 + len;
  }
  return Buffer.concat(parts);
}

/** Remove text/EXIF/time chunks from a PNG without re-encoding. */
function stripPng(buf: Buffer, keepIcc: boolean): Buffer {
  const sig = buf.subarray(0, 8);
  const parts: Buffer[] = [sig];
  let i = 8;
  while (i < buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    const chunk = buf.subarray(i, i + 12 + len);
    const drop = ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'].includes(type) || (type === 'iCCP' && !keepIcc);
    if (!drop) parts.push(chunk);
    i += 12 + len;
  }
  return Buffer.concat(parts);
}

function dms(v: unknown): string {
  return typeof v === 'number' ? fmt(v, 6) : String(v);
}

export const imageMetadata = defineTool({
  name: 'image_metadata',
  title: 'Read or remove image metadata',
  category: 'image',
  description:
    'read: format, size, colour space, DPI, camera, lens, exposure, date taken, GPS location (with a map link), software, copyright, ICC profile. strip: remove EXIF, GPS, XMP, IPTC and comments before sharing. JPEG and PNG are stripped without re-encoding (no quality loss); a rotated JPEG is re-encoded at quality 95 so it still displays upright.',
  input: {
    ...imageIn,
    op: z.enum(['read', 'strip']).default('read'),
    keep_icc: z.boolean().default(true).describe('strip: keep the colour profile (recommended).'),
    all: z.boolean().default(false).describe('read: list every tag, not just the useful ones.'),
    ...imageOut,
  },
  example: { file: '~/Pictures/IMG_2041.jpg', op: 'read', keep_icc: true, all: false, overwrite: false },
  selftest: (tmp) => ({ file: sample('photo.jpg'), op: 'read', output_dir: tmp }),
  async run(a) {
    const inputs = await resolveImages(a);
    const sharp = await getSharp();
    if (a.op === 'strip') {
      return runBatch(inputs, async (input) => {
        const src = readFileSync(input);
        const meta = await sharp(src).metadata();
        let buf: Buffer;
        let how = 'lossless';
        if (meta.format === 'jpeg' && (meta.orientation ?? 1) <= 1) buf = stripJpeg(src, a.keep_icc);
        else if (meta.format === 'png') buf = stripPng(src, a.keep_icc);
        else {
          const format = chooseFormat(input, undefined, a.output_file);
          let img = sharp(src).rotate();
          if (a.keep_icc) img = img.keepIccProfile();
          buf = await encode(img, format, { quality: 95 });
          how = meta.orientation && meta.orientation > 1 ? 're-encoded at quality 95 to keep it upright' : 're-encoded at quality 95';
        }
        const path = outputPathFor(input, a, { suffix: 'clean', multi: inputs.length > 1 });
        const out = saveFile(path, buf, a.overwrite);
        return `${basename(input)} → ${out}: metadata removed (${how}, ${humanBytes(src.length)} → ${humanBytes(buf.length)}).`;
      }, 'Stripped');
    }
    const exifr = (await import('exifr')).default;
    const reports: string[] = [];
    const data: Record<string, unknown>[] = [];
    for (const input of inputs) {
      const meta = await (extname(input).toLowerCase() === '.bmp' ? openImage(input) : Promise.resolve(sharp(input))).then((s) => s.metadata());
      let tags: Record<string, unknown> = {};
      try {
        tags = (await exifr.parse(await exifBytes(input), { tiff: true, exif: true, gps: true, xmp: true, iptc: true, icc: a.all, mergeOutput: true, translateValues: true, reviveValues: true })) ?? {};
      } catch { /* no metadata block */ }
      const lines = [`${basename(input)}: ${meta.format?.toUpperCase()} ${dims(meta.width, meta.height)}, ${humanBytes(fileSize(input))}, ${meta.space}${meta.hasAlpha ? ' + alpha' : ''}${meta.density ? `, ${meta.density} DPI` : ''}${meta.pages && meta.pages > 1 ? `, ${meta.pages} frames` : ''}`];
      const pick = (label: string, ...keys: string[]) => {
        const v = keys.map((k) => tags[k]).find((x) => x !== undefined && x !== '');
        if (v !== undefined) lines.push(`  ${label}: ${v instanceof Date ? v.toISOString().replace('T', ' ').slice(0, 19) : Array.isArray(v) ? v.join(', ') : String(v)}`);
      };
      pick('Camera', 'Model'); pick('Make', 'Make'); pick('Lens', 'LensModel', 'Lens');
      pick('Taken', 'DateTimeOriginal', 'CreateDate', 'DateTime', 'ModifyDate');
      if (tags.ExposureTime) lines.push(`  Exposure: ${Number(tags.ExposureTime) < 1 ? `1/${Math.round(1 / Number(tags.ExposureTime))}` : tags.ExposureTime} s${tags.FNumber ? `, f/${tags.FNumber}` : ''}${tags.ISO ? `, ISO ${tags.ISO}` : ''}${tags.FocalLength ? `, ${tags.FocalLength} mm` : ''}`);
      pick('Software', 'Software', 'CreatorTool'); pick('Artist', 'Artist', 'Creator', 'creator'); pick('Copyright', 'Copyright', 'rights'); pick('Title', 'Title', 'title', 'ImageDescription'); pick('Orientation', 'Orientation');
      if (typeof tags.latitude === 'number' && typeof tags.longitude === 'number') {
        lines.push(`  GPS: ${dms(tags.latitude)}, ${dms(tags.longitude)}${tags.GPSAltitude ? ` (altitude ${fmt(Number(tags.GPSAltitude), 1)} m)` : ''}  https://www.openstreetmap.org/?mlat=${fmt(tags.latitude, 6)}&mlon=${fmt(tags.longitude, 6)}`);
        lines.push('  ⚠ This image reveals where it was taken. Use op "strip" before sharing it publicly.');
      }
      if (meta.icc) lines.push(`  ICC profile: ${humanBytes(meta.icc.length)}`);
      if (!Object.keys(tags).length) lines.push('  No EXIF/XMP/IPTC metadata.');
      if (a.all) for (const [k, v] of Object.entries(tags)) if (!(v instanceof Uint8Array)) lines.push(`  · ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
      reports.push(lines.join('\n'));
      data.push({ file: input, width: meta.width, height: meta.height, format: meta.format, gps: tags.latitude !== undefined ? { lat: tags.latitude, lon: tags.longitude } : null });
    }
    return { text: reports.join('\n\n'), data: { images: data } };
  },
});

// ---------------------------------------------------------------- info, palette, base64, ascii

function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a; }
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** Dominant colours by k-means on a downscaled copy (seeded from a coarse histogram, so results are stable). */
export async function palette(input: string, k: number): Promise<{ hex: string; share: number }[]> {
  const { data } = await (await openImage(input)).resize(96, 96, { fit: 'inside' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const px: [number, number, number][] = [];
  for (let i = 0; i < data.length; i += 4) if (data[i + 3]! > 128) px.push([data[i]!, data[i + 1]!, data[i + 2]!]);
  if (!px.length) return [];
  const buckets = new Map<number, { n: number; s: [number, number, number] }>();
  for (const p of px) {
    const key = ((p[0] >> 4) << 8) | ((p[1] >> 4) << 4) | (p[2] >> 4);
    const b = buckets.get(key) ?? { n: 0, s: [0, 0, 0] };
    b.n++; b.s[0] += p[0]; b.s[1] += p[1]; b.s[2] += p[2];
    buckets.set(key, b);
  }
  const seeds = [...buckets.values()].sort((x, y) => y.n - x.n);
  const centers: [number, number, number][] = [];
  for (const b of seeds) {
    const c: [number, number, number] = [b.s[0] / b.n, b.s[1] / b.n, b.s[2] / b.n];
    if (centers.every((d) => (d[0] - c[0]) ** 2 + (d[1] - c[1]) ** 2 + (d[2] - c[2]) ** 2 > 900)) centers.push(c);
    if (centers.length === k) break;
  }
  const counts = new Array(centers.length).fill(0);
  for (let iter = 0; iter < 10; iter++) {
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (const p of px) {
      let best = 0, bd = Infinity;
      centers.forEach((c, j) => { const d = (c[0] - p[0]) ** 2 + (c[1] - p[1]) ** 2 + (c[2] - p[2]) ** 2; if (d < bd) { bd = d; best = j; } });
      const s = sums[best]!; s[0]! += p[0]; s[1]! += p[1]; s[2]! += p[2]; s[3]! += 1;
    }
    sums.forEach((s, j) => { if (s[3]) centers[j] = [s[0]! / s[3]!, s[1]! / s[3]!, s[2]! / s[3]!]; counts[j] = s[3]; });
  }
  return centers.map((c, j) => ({ hex: hex(...c), share: counts[j] / px.length })).filter((c) => c.share > 0).sort((x, y) => y.share - x.share);
}

export const imageInfo = defineTool({
  name: 'image_info',
  title: 'Image info, colours, Base64, ASCII art',
  category: 'image',
  description:
    'info: dimensions, aspect ratio, megapixels, format, file size, alpha, average colour. palette: the main colours as hex with their share. base64: a data URI for embedding in HTML/CSS (small images; use output_file for big ones). ascii: ASCII-art preview.',
  input: {
    ...imageIn,
    op: z.enum(['info', 'palette', 'base64', 'ascii']).default('info'),
    colors: z.number().int().min(1).max(16).default(6).describe('palette: how many colours.'),
    columns: z.number().int().min(10).max(300).default(80).describe('ascii: width in characters.'),
    output_file: z.string().optional().describe('base64/ascii: write the result here.'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Pictures/logo.png', op: 'palette', colors: 6, columns: 80, overwrite: false },
  selftest: () => ({ file: sample('logo.png'), op: 'palette', colors: 3 }),
  async run(a) {
    const inputs = await resolveImages(a);
    if (a.op === 'base64' || a.op === 'ascii') {
      if (inputs.length > 1) throw new Error(`${a.op} works on one image at a time.`);
      const input = inputs[0]!;
      if (a.op === 'base64') {
        const fmtName = formatFromExt(input) ?? (extname(input).toLowerCase() === '.svg' ? 'svg+xml' : 'png');
        const mime = `image/${fmtName === 'svg+xml' ? 'svg+xml' : fmtName === 'ico' ? 'x-icon' : fmtName}`;
        const uri = `data:${mime};base64,${readFileSync(input).toString('base64')}`;
        return deliver(uri, a, `${basename(input)} as a ${humanBytes(uri.length)} data URI. In CSS: url("data:…"); in HTML: <img src="data:…">.`);
      }
      const flat = await (await openImage(input)).flatten({ background: '#ffffff' }).grayscale().toBuffer({ resolveWithObject: true });
      // Characters are about twice as tall as wide, so halve the rows.
      const rowsN = Math.max(1, Math.round((a.columns * 0.5 * flat.info.height) / flat.info.width));
      const sharp = await getSharp();
      const { data, info } = await sharp(flat.data).resize(a.columns, rowsN, { fit: 'fill' }).grayscale().extractChannel(0).raw().toBuffer({ resolveWithObject: true });
      const ramp = '@%#*+=-:. ';
      const rows: string[] = [];
      for (let y = 0; y < info.height; y++) {
        let row = '';
        for (let x = 0; x < info.width; x++) row += ramp[Math.min(ramp.length - 1, Math.floor((data[y * info.width + x]! / 256) * ramp.length))];
        rows.push(row.replace(/\s+$/, ''));
      }
      return deliver(rows.join('\n'), a);
    }
    const out: string[] = [];
    const data: Record<string, unknown>[] = [];
    for (const input of inputs) {
      if (a.op === 'palette') {
        const p = await palette(input, a.colors);
        out.push(`${basename(input)}:\n${p.map((c) => `  ${c.hex}  ${Math.round(c.share * 100)}%`).join('\n')}`);
        data.push({ file: input, palette: p });
        continue;
      }
      const img = await openImage(input);
      const meta = await img.metadata();
      const stats = await (await openImage(input)).stats();
      // Average over visible pixels only, weighted by alpha.
      const px = await (await openImage(input)).resize(128, 128, { fit: 'inside' }).ensureAlpha().raw().toBuffer();
      let r = 0, g = 0, b = 0, wsum = 0;
      for (let i = 0; i < px.length; i += 4) { const w = px[i + 3]!; r += px[i]! * w; g += px[i + 1]! * w; b += px[i + 2]! * w; wsum += w; }
      if (wsum) { r /= wsum; g /= wsum; b /= wsum; }
      const w = meta.autoOrient?.width ?? meta.width ?? 0, h = meta.autoOrient?.height ?? meta.height ?? 0;
      const d = gcd(w, h) || 1;
      out.push(`${basename(input)}: ${w}×${h} (${w / d}:${h / d}, ${fmt((w * h) / 1e6, 2)} MP), ${(meta.format === 'raw' ? extname(input).slice(1) : meta.format ?? '?').toUpperCase()}, ${humanBytes(fileSize(input))}, ${meta.channels} channels${meta.hasAlpha ? ' with alpha' : ''}${stats.isOpaque ? '' : ' (has transparent pixels)'}, average colour ${hex(r, g, b)}, dominant ${hex(stats.dominant.r, stats.dominant.g, stats.dominant.b)}`);
      data.push({ file: input, width: w, height: h, format: meta.format, bytes: fileSize(input) });
    }
    return { text: out.join('\n'), data: { images: data } };
  },
});

// ---------------------------------------------------------------- scan (QR and barcodes)

let zxingReady: Promise<typeof import('zxing-wasm/reader')> | undefined;
function zxing() {
  zxingReady ??= (async () => {
    const z = await import('zxing-wasm/reader');
    // Load the WASM from the installed package, never from a CDN.
    const wasm = readFileSync(require.resolve('zxing-wasm/reader/zxing_reader.wasm'));
    z.prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer }, fireImmediately: true });
    return z;
  })();
  return zxingReady;
}

function explainPayload(text: string): string | undefined {
  if (text.startsWith('WIFI:')) {
    const f = Object.fromEntries([...text.slice(5).matchAll(/([TSPH]):((?:\\.|[^;])*);/g)].map((m) => [m[1], m[2]!.replace(/\\(.)/g, '$1')]));
    return `Wi-Fi network "${f.S}", security ${f.T || 'none'}${f.P ? `, password "${f.P}"` : ''}${f.H === 'true' ? ', hidden' : ''}`;
  }
  if (text.startsWith('otpauth://')) return 'Two-factor (TOTP) setup URI. Treat it like a password.';
  if (/^BEGIN:VCARD/i.test(text)) return `Contact card${/\nFN:(.*)/.exec(text)?.[1] ? ` for ${/\nFN:(.*)/.exec(text)![1]!.trim()}` : ''}`;
  if (/^https?:\/\//i.test(text)) return 'Web link. Check the domain before opening it.';
  if (/^(mailto|tel|smsto|geo):/i.test(text)) return `${text.split(':')[0]!.toLowerCase()} link`;
  return undefined;
}

export const imageScan = defineTool({
  name: 'image_scan',
  title: 'Read QR codes and barcodes from images',
  category: 'image',
  description:
    'Decode QR codes, Data Matrix, Aztec, PDF417 and 1D barcodes (EAN, UPC, Code 128, Code 39, ITF…) from photos or screenshots. Finds several codes per image and explains Wi-Fi, contact and 2FA payloads. Runs locally.',
  input: { ...imageIn },
  example: { file: '~/Desktop/screenshot.png' },
  selftest: () => ({ file: sample('qr.png') }),
  async run(a) {
    const inputs = await resolveImages(a);
    const z = await zxing();
    const sharp = await getSharp();
    const reports: string[] = [];
    const found: Record<string, unknown>[] = [];
    for (const input of inputs) {
      const base = await (await openImage(input)).flatten({ background: '#ffffff' }).extend({ top: 24, bottom: 24, left: 24, right: 24, background: '#ffffff' }).toBuffer();
      const meta = await sharp(base).metadata();
      const variants = [
        () => sharp(base),
        () => sharp(base).grayscale().normalize(),
        () => sharp(base).resize({ width: Math.min(4000, (meta.width ?? 500) * 2) }),
        () => sharp(base).resize({ width: Math.max(400, Math.round((meta.width ?? 500) / 2)) }),
        () => sharp(base).negate({ alpha: false }),
      ];
      let results: Awaited<ReturnType<typeof z.readBarcodes>> = [];
      for (const v of variants) {
        const { data, info } = await v().ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        results = (await z.readBarcodes({ data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height, colorSpace: 'srgb' }, { tryHarder: true, maxNumberOfSymbols: 16 })).filter((r) => r.isValid);
        if (results.length) break;
      }
      if (!results.length) {
        reports.push(`${basename(input)}: no QR code or barcode found. Try a sharper, closer, well-lit image.`);
        continue;
      }
      const lines = results.map((r, i) => {
        const why = explainPayload(r.text);
        found.push({ file: input, format: r.format, text: r.text });
        return `${results.length > 1 ? `${i + 1}. ` : ''}${r.format}: ${r.text}${why ? `\n   → ${why}` : ''}`;
      });
      reports.push(inputs.length > 1 ? `${basename(input)}:\n${lines.join('\n')}` : lines.join('\n'));
    }
    return { text: reports.join('\n\n'), data: { codes: found } };
  },
});

export const IMAGE_BASIC_TOOLS = [imageConvert, imageResize, imageCrop, imageRotate, imageCompress, imageMetadata, imageInfo, imageScan];
