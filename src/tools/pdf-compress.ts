import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { z } from 'zod';
import type { PDFDict, PDFDocument, PDFObject, PDFRawStream, PDFRef } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { loadPdf, pdfIn, pdfLib, pdfOut, resolvePdfs, serializePdf, writePdfBytes } from '../lib/pdf.js';

type Lib = Awaited<ReturnType<typeof pdfLib>>;

const PRESETS = {
  low: { lossy: false, maxPx: 0, quality: 0 },
  medium: { lossy: true, maxPx: 1600, quality: 72 },
  high: { lossy: true, maxPx: 1100, quality: 55 },
} as const;

interface Stats {
  recompressed: number; downscaled: number; grayscaled: number; merged: number; deflated: number;
  removed: number; thumbs: number; skipped: Record<string, number>; imageBytesBefore: number; imageBytesAfter: number;
}

export const pdfCompress = defineTool({
  name: 'pdf_compress',
  title: 'Make a PDF smaller',
  category: 'pdf',
  description:
    'Shrink PDFs. low: lossless only (merges duplicate images and fonts, compresses uncompressed streams, drops thumbnails, editor data and unused objects). medium (default): also recompresses photos as JPEG and limits them to 1600 px. high: 1100 px and stronger JPEG compression, for email. Text and vector graphics are never rasterized. Writes nothing when the file cannot be made meaningfully smaller.',
  input: {
    ...pdfIn,
    preset: z.enum(['low', 'medium', 'high']).default('medium'),
    max_px: z.number().int().min(200).max(20000).optional().describe('Longest side for images, in pixels (overrides the preset).'),
    quality: z.number().int().min(10).max(95).optional().describe('JPEG quality for photos (overrides the preset).'),
    grayscale: z.boolean().default(false).describe('Convert images to grayscale.'),
    strip_metadata: z.boolean().default(false).describe('Also remove title, author, dates and XMP metadata.'),
    ...pdfOut,
  },
  example: { file: '~/Documents/scan.pdf', preset: 'medium', grayscale: false, strip_metadata: false, overwrite: false, keep_protection: true },
  selftest: (dir) => ({ file: sample('sample.pdf'), preset: 'high', output_file: `${dir}/compressed.pdf`, overwrite: true }),
  async run(a) {
    const paths = await resolvePdfs(a);
    const multi = paths.length > 1;
    const lines: string[] = [];
    const results: { file: string; output_file?: string; before: number; after: number }[] = [];
    let saved = 0;
    for (const path of paths) {
      const before = statSync(path).size;
      const doc = await loadPdf(path, a.password);
      const L = await pdfLib();
      const p = PRESETS[a.preset];
      const opts = { lossy: p.lossy || a.quality !== undefined || a.max_px !== undefined, maxPx: a.max_px ?? p.maxPx, quality: a.quality ?? (p.quality || 75), grayscale: a.grayscale };
      const st: Stats = { recompressed: 0, downscaled: 0, grayscaled: 0, merged: 0, deflated: 0, removed: 0, thumbs: 0, skipped: {}, imageBytesBefore: 0, imageBytesAfter: 0 };

      dropExtras(L, doc, st, a.strip_metadata);
      mergeDuplicates(L, doc, st); // first, so each distinct image is recompressed once
      await recompressImages(L, doc, st, opts);
      deflateRawStreams(L, doc, st);
      mergeDuplicates(L, doc, st);
      st.removed = collectGarbage(L, doc);

      const out = outputPathFor(path, a, { suffix: 'compressed', ext: '.pdf', multi });
      const bytes = await serializePdf(doc);
      const after = bytes.length;
      const details = describe(st);
      if (after >= before * 0.97) {
        lines.push(`${path}: already compact (${humanBytes(before)}; the best result was ${humanBytes(after)}). Nothing written.${details ? `\n  ${details}` : ''}${!opts.lossy ? '\n  Try preset "medium" or "high" to recompress images.' : ''}`);
        results.push({ file: path, before, after: before });
        continue;
      }
      const r = writePdfBytes(bytes, out, a.overwrite);
      saved += before - r.bytes;
      lines.push(`${path} → ${r.out}: ${humanBytes(before)} → ${humanBytes(r.bytes)} (−${pct(1 - r.bytes / before)})${details ? `\n  ${details}` : ''}`);
      results.push({ file: path, output_file: r.out, before, after: r.bytes });
    }
    if (multi) lines.push(`Total saved: ${humanBytes(Math.max(0, saved))} across ${results.filter((r) => r.output_file).length} of ${paths.length} files.`);
    if (a.password && a.keep_protection === false) lines.push('Note: the output is not password-protected. Use pdf_security protect to lock it again.');
    return { text: lines.join('\n'), data: { results } };
  },
});

const pct = (f: number) => (f >= 0.995 ? `${(f * 100).toFixed(1)}%` : `${Math.round(f * 100)}%`);

function describe(st: Stats): string {
  const parts: string[] = [];
  if (st.recompressed) parts.push(`recompressed ${st.recompressed} image${st.recompressed === 1 ? '' : 's'} (${humanBytes(st.imageBytesBefore)} → ${humanBytes(st.imageBytesAfter)})`);
  if (st.downscaled) parts.push(`downscaled ${st.downscaled}`);
  if (st.grayscaled) parts.push(`${st.grayscaled} made grayscale`);
  if (st.merged) parts.push(`merged ${st.merged} duplicate object${st.merged === 1 ? '' : 's'}`);
  if (st.deflated) parts.push(`compressed ${st.deflated} uncompressed stream${st.deflated === 1 ? '' : 's'}`);
  if (st.thumbs) parts.push(`dropped ${st.thumbs} thumbnail/editor-data entr${st.thumbs === 1 ? 'y' : 'ies'}`);
  if (st.removed) parts.push(`removed ${st.removed} unused object${st.removed === 1 ? '' : 's'}`);
  const sk = Object.entries(st.skipped).map(([k, n]) => `${n} ${k}`);
  if (sk.length) parts.push(`left as is: ${sk.join(', ')}`);
  return parts.length ? parts.join('; ') + '.' : '';
}

/** Page thumbnails, application private data (PieceInfo) and, optionally, metadata. */
function dropExtras(L: Lib, doc: PDFDocument, st: Stats, stripMeta: boolean) {
  for (const page of doc.getPages()) {
    for (const k of ['Thumb', 'PieceInfo']) if (page.node.has(L.PDFName.of(k))) { page.node.delete(L.PDFName.of(k)); st.thumbs++; }
  }
  if (doc.catalog.has(L.PDFName.of('PieceInfo'))) { doc.catalog.delete(L.PDFName.of('PieceInfo')); st.thumbs++; }
  if (stripMeta) {
    doc.catalog.delete(L.PDFName.of('Metadata'));
    const info = doc.context.lookup(doc.context.trailerInfo.Info) as PDFDict | undefined;
    if (info) for (const k of info.keys()) info.delete(k);
  }
}

export function filters(L: Lib, d: PDFDict): string[] {
  const f = d.lookup(L.PDFName.of('Filter'));
  if (!f) return [];
  if (f instanceof L.PDFName) return [f.decodeText()];
  if (f instanceof L.PDFArray) return f.asArray().map((x) => (x instanceof L.PDFName ? x.decodeText() : '?'));
  return ['?'];
}
export const num = (L: Lib, d: PDFDict | undefined, k: string): number | undefined => {
  const v = d?.lookup(L.PDFName.of(k));
  return v instanceof L.PDFNumber ? v.asNumber() : undefined;
};

/** Device colour components of an image's colour space, or undefined if we should not touch it. */
export function components(L: Lib, d: PDFDict): 1 | 3 | 4 | undefined {
  const cs = d.lookup(L.PDFName.of('ColorSpace'));
  if (cs instanceof L.PDFName) return ({ DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 } as Record<string, 1 | 3 | 4>)[cs.decodeText()];
  if (cs instanceof L.PDFArray && cs.size() === 2) {
    const kind = cs.lookup(0);
    const icc = cs.lookup(1);
    if (kind instanceof L.PDFName && kind.decodeText() === 'ICCBased' && icc instanceof L.PDFRawStream) {
      const n = num(L, icc.dict, 'N');
      return n === 1 || n === 3 || n === 4 ? n : undefined;
    }
  }
  return undefined;
}

/** Undo PNG row predictors (DecodeParms /Predictor 10–15). */
export function unpredict(data: Buffer, columns: number, bpp: number): Buffer {
  const stride = columns * bpp;
  const rows = Math.floor(data.length / (stride + 1));
  const out = Buffer.alloc(rows * stride);
  for (let y = 0; y < rows; y++) {
    const ft = data[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = data[src + x]!;
      const left = x >= bpp ? out[dst + x - bpp]! : 0;
      const up = y > 0 ? out[dst - stride + x]! : 0;
      const ul = y > 0 && x >= bpp ? out[dst - stride + x - bpp]! : 0;
      let v: number;
      if (ft === 0) v = raw;
      else if (ft === 1) v = raw + left;
      else if (ft === 2) v = raw + up;
      else if (ft === 3) v = raw + ((left + up) >> 1);
      else if (ft === 4) { const pa = Math.abs(up - ul), pb = Math.abs(left - ul), pc = Math.abs(left + up - 2 * ul); v = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul); }
      else throw new Error(`bad PNG filter ${ft}`);
      out[dst + x] = v & 255;
    }
  }
  return out;
}

async function recompressImages(L: Lib, doc: PDFDocument, st: Stats, o: { lossy: boolean; maxPx: number; quality: number; grayscale: boolean }) {
  const sharp = await getSharp();
  const skip = (why: string) => { st.skipped[why] = (st.skipped[why] ?? 0) + 1; };
  // Soft masks and stencil masks are referenced from other images; keep them exact.
  const maskRefs = new Set<string>();
  const images: [PDFRef, PDFRawStream][] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFRawStream) || obj.dict.get(L.PDFName.of('Subtype')) !== L.PDFName.of('Image')) continue;
    images.push([ref, obj]);
    for (const k of ['SMask', 'Mask']) { const m = obj.dict.get(L.PDFName.of(k)); if (m instanceof L.PDFRef) maskRefs.add(m.toString()); }
  }
  if (!o.lossy && !o.grayscale) return;
  for (const [ref, s] of images) {
    const d = s.dict;
    if (maskRefs.has(ref.toString()) || d.lookup(L.PDFName.of('ImageMask')) === L.PDFBool.True) { skip('mask image(s)'); continue; }
    const f = filters(L, d);
    const w = num(L, d, 'Width'), h = num(L, d, 'Height'), bpc = num(L, d, 'BitsPerComponent');
    const comps = components(L, d);
    if (!w || !h || !comps) { skip('image(s) in special colour spaces'); continue; }
    if (comps === 4) { skip('CMYK image(s)'); continue; }
    if (d.lookup(L.PDFName.of('Mask')) instanceof L.PDFArray) { skip('colour-keyed image(s)'); continue; }
    const scale = o.maxPx && Math.max(w, h) > o.maxPx ? o.maxPx / Math.max(w, h) : 1;
    let img: import('sharp').Sharp;
    let photo = true;
    try {
      if (f.length === 1 && f[0] === 'DCTDecode') {
        img = sharp(Buffer.from(s.contents));
      } else if (f.length === 1 && f[0] === 'FlateDecode' && bpc === 8) {
        let raw: Buffer = inflateSync(Buffer.from(s.contents));
        const dp = d.lookup(L.PDFName.of('DecodeParms'));
        const pred = dp instanceof L.PDFDict ? num(L, dp, 'Predictor') ?? 1 : 1;
        if (pred >= 10) raw = unpredict(raw, w, comps);
        else if (pred !== 1) { skip('image(s) with TIFF predictors'); continue; }
        if (raw.length < w * h * comps) { skip('damaged image(s)'); continue; }
        img = sharp(raw.subarray(0, w * h * comps), { raw: { width: w, height: h, channels: comps as 1 | 3 } });
        photo = await looksLikePhoto(sharp, raw, w, h, comps);
      } else {
        skip(f.includes('JPXDecode') ? 'JPEG 2000 image(s)' : f.includes('JBIG2Decode') || f.includes('CCITTFaxDecode') ? 'black-and-white scan image(s)' : 'image(s) with other encodings');
        continue;
      }
      if (scale < 1) img = img.resize(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), { kernel: 'lanczos3' });
      const gray = o.grayscale || comps === 1;
      img = gray ? img.toColourspace('b-w') : img.toColourspace('srgb');
      let data: Buffer<ArrayBufferLike>, info: { width: number; height: number; channels: number };
      let filter: 'DCTDecode' | 'FlateDecode';
      if (photo && o.lossy) {
        ({ data, info } = await img.jpeg({ quality: o.quality, mozjpeg: true, chromaSubsampling: o.quality >= 85 ? '4:4:4' : '4:2:0' }).toBuffer({ resolveWithObject: true }));
        filter = 'DCTDecode';
      } else {
        const r = await img.raw().toBuffer({ resolveWithObject: true });
        data = deflateSync(r.data, { level: 9 });
        info = r.info;
        filter = 'FlateDecode';
      }
      if (data.length >= s.contents.length * 0.95 && scale === 1 && !(o.grayscale && comps !== 1)) { skip('image(s) already compact'); continue; }
      const nd = d.clone(doc.context);
      nd.set(L.PDFName.of('Width'), L.PDFNumber.of(info.width));
      nd.set(L.PDFName.of('Height'), L.PDFNumber.of(info.height));
      nd.set(L.PDFName.of('BitsPerComponent'), L.PDFNumber.of(8));
      nd.set(L.PDFName.of('ColorSpace'), L.PDFName.of(info.channels === 1 ? 'DeviceGray' : 'DeviceRGB'));
      nd.set(L.PDFName.of('Filter'), L.PDFName.of(filter));
      for (const k of ['DecodeParms', 'Decode', 'Length']) nd.delete(L.PDFName.of(k));
      doc.context.assign(ref, L.PDFRawStream.of(nd, data));
      st.recompressed++;
      st.imageBytesBefore += s.contents.length;
      st.imageBytesAfter += data.length;
      if (scale < 1) st.downscaled++;
      if (o.grayscale && comps !== 1) st.grayscaled++;
    } catch {
      skip('image(s) that could not be decoded');
    }
  }
}

/** Many colours in a downsampled copy means a photo (JPEG is fine); few means a diagram or screenshot (keep lossless). */
async function looksLikePhoto(sharp: Awaited<ReturnType<typeof getSharp>>, raw: Buffer, w: number, h: number, c: number): Promise<boolean> {
  const small = await sharp(raw.subarray(0, w * h * c), { raw: { width: w, height: h, channels: c as 1 | 3 } }).resize(64, 64, { fit: 'fill' }).raw().toBuffer();
  const seen = new Set<number>();
  for (let i = 0; i < small.length; i += c) seen.add(c === 1 ? small[i]! : (small[i]! << 16) | (small[i + 1]! << 8) | small[i + 2]!);
  return seen.size > 600;
}

/** Streams with no filter at all (often from simple generators): Flate them. */
function deflateRawStreams(L: Lib, doc: PDFDocument, st: Stats) {
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFRawStream) || obj.dict.has(L.PDFName.of('Filter'))) continue;
    if (obj.dict.get(L.PDFName.of('Type')) === L.PDFName.of('Metadata') || obj.contents.length < 256) continue;
    const z = deflateSync(Buffer.from(obj.contents), { level: 9 });
    if (z.length >= obj.contents.length * 0.9) continue;
    const nd = obj.dict.clone(doc.context);
    nd.set(L.PDFName.of('Filter'), L.PDFName.of('FlateDecode'));
    nd.delete(L.PDFName.of('Length'));
    doc.context.assign(ref, L.PDFRawStream.of(nd, z));
    st.deflated++;
  }
}

/** Identical streams (the same image or font embedded on every page, or merged files) become one object. */
function mergeDuplicates(L: Lib, doc: PDFDocument, st: Stats) {
  const canon = new Map<string, PDFRef>();
  const remap = new Map<string, PDFRef>();
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFRawStream) || obj.contents.length < 64) continue;
    const dict = obj.dict.clone(doc.context);
    dict.delete(L.PDFName.of('Length'));
    const key = createHash('sha256').update(dict.toString()).update(obj.contents).digest('hex');
    const first = canon.get(key);
    if (first) remap.set(ref.toString(), first);
    else canon.set(key, ref);
  }
  if (!remap.size) return;
  const fix = (o: PDFObject | undefined): PDFObject | undefined => {
    if (o instanceof L.PDFRef) return remap.get(o.toString());
    if (o instanceof L.PDFDict) { for (const [k, v] of o.entries()) { const n = fix(v); if (n) o.set(k, n); } }
    else if (o instanceof L.PDFArray) { o.asArray().forEach((v, i) => { const n = fix(v); if (n) o.set(i, n); }); }
    else if (o instanceof L.PDFRawStream) fix(o.dict);
    return undefined;
  };
  for (const [, obj] of doc.context.enumerateIndirectObjects()) fix(obj);
  fix(doc.context.trailerInfo.Root);
  for (const r of remap.keys()) {
    const [n, g] = r.split(' ').map(Number);
    doc.context.delete(L.PDFRef.of(n!, g));
  }
  st.merged += remap.size;
}

/** pdf-lib writes every object it holds; drop those nothing points to any more. */
function collectGarbage(L: Lib, doc: PDFDocument): number {
  const seen = new Set<string>();
  const stack: PDFObject[] = [];
  const t = doc.context.trailerInfo;
  for (const r of [t.Root, t.Info]) if (r) stack.push(r as PDFObject);
  while (stack.length) {
    const o = stack.pop()!;
    if (o instanceof L.PDFRef) {
      const k = o.toString();
      if (seen.has(k)) continue;
      seen.add(k);
      const v = doc.context.lookup(o);
      if (v) stack.push(v);
    } else if (o instanceof L.PDFDict) stack.push(...o.values());
    else if (o instanceof L.PDFArray) stack.push(...o.asArray());
    else if (o instanceof L.PDFRawStream || o instanceof L.PDFStream) stack.push(o.dict);
  }
  let removed = 0;
  for (const [ref] of doc.context.enumerateIndirectObjects()) {
    if (seen.has(ref.toString())) continue;
    // Old object-stream and cross-reference containers are always rebuilt; do not count them.
    const obj = doc.context.lookup(ref);
    const type = obj instanceof L.PDFRawStream ? obj.dict.get(L.PDFName.of('Type')) : undefined;
    if (type !== L.PDFName.of('ObjStm') && type !== L.PDFName.of('XRef')) removed++;
    doc.context.delete(ref);
  }
  return removed;
}

export const PDF_COMPRESS_TOOLS = [pdfCompress];
