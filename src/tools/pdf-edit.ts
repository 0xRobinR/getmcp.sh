import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import type { PDFDict, PDFDocument, PDFFont, PDFImage, PDFName, PDFPage, RGB } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { resolveInputPath } from '../lib/io.js';
import { getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { findAll } from '../lib/safe-regex.js';
import { type JsDoc, describePages, fontFileArg, loadPdf, openPdfJs, pagesArg, pageText, parsePages, pdfColor, pdfIn, pdfLib, pdfOut, readPdfBytes, renderPage, resolvePdfs, savePdf, unicodeFont } from '../lib/pdf.js';
import { REDACTORS, REDACT_ORDER } from './security.js';

export const MM = 72 / 25.4;
const POSITIONS = ['top-left', 'top-center', 'top-right', 'center', 'bottom-left', 'bottom-center', 'bottom-right'] as const;
type Position = (typeof POSITIONS)[number];

/** Visual (as displayed) size of a page. */
export function vsize(p: PDFPage) {
  const { width, height } = p.getSize();
  const rot = ((p.getRotation().angle % 360) + 360) % 360;
  return rot % 180 ? { w: height, h: width, rot } : { w: width, h: height, rot };
}

/** Map a point in visual space (origin bottom-left as displayed) to page space, plus the rotation to apply to drawn items. */
export function toPage(p: PDFPage, vx: number, vy: number): { x: number; y: number; rot: number } {
  const { width: W, height: H } = p.getSize();
  const box = p.getMediaBox();
  const { rot } = vsize(p);
  const [x, y] = rot === 90 ? [W - vy, vx] : rot === 180 ? [W - vx, H - vy] : rot === 270 ? [vy, H - vx] : [vx, vy];
  return { x: x + box.x, y: y + box.y, rot };
}

/** Standard 14 fonts only cover WinAnsi; anything else uses the bundled Unicode font (or font_file). */
export async function fontFor(doc: PDFDocument, text: string, bold: boolean, fontFile?: string): Promise<PDFFont> {
  const L = await pdfLib();
  const winAnsi = /^[\x20-\x7e\xa0-\xff–—‘’“”•…€\n]*$/.test(text);
  if (winAnsi && !fontFile) return doc.embedFont(bold ? L.StandardFonts.HelveticaBold : L.StandardFonts.Helvetica);
  return unicodeFont(doc, bold ? 'bold' : 'regular', { text, fontFile });
}

/** Draw text with its anchor at a visual position, upright as displayed, optionally rotated further. */
async function drawVisualText(p: PDFPage, text: string, o: { vx: number; vy: number; font: PDFFont; size: number; color: RGB; opacity?: number; angle?: number; align?: 'left' | 'center' | 'right' }) {
  const { degrees } = await pdfLib();
  const w = o.font.widthOfTextAtSize(text, o.size);
  const dx = o.align === 'center' ? -w / 2 : o.align === 'right' ? -w : 0;
  const ang = ((o.angle ?? 0) * Math.PI) / 180;
  // Offset the baseline origin in visual space so alignment holds when the text is turned.
  const vx = o.vx + dx * Math.cos(ang), vy = o.vy + dx * Math.sin(ang);
  const pt = toPage(p, vx, vy);
  p.drawText(text, { x: pt.x, y: pt.y, size: o.size, font: o.font, color: o.color, opacity: o.opacity ?? 1, rotate: degrees(pt.rot + (o.angle ?? 0)) });
}

function anchor(pos: Position, w: number, h: number, margin: number, textH: number): { vx: number; vy: number; align: 'left' | 'center' | 'right' } {
  const vx = pos.endsWith('left') ? margin : pos.endsWith('right') ? w - margin : w / 2;
  const vy = pos.startsWith('top') ? h - margin - textH : pos.startsWith('bottom') ? margin : h / 2 - textH / 2;
  return { vx, vy, align: pos.endsWith('left') ? 'left' : pos.endsWith('right') ? 'right' : 'center' };
}

async function loadImageForPdf(doc: PDFDocument, file: string, opts: { whiteToAlpha?: boolean } = {}): Promise<PDFImage> {
  const sharp = await getSharp();
  const path = resolveInputPath(file);
  const buf = readFileSync(path);
  const meta = await sharp(buf).metadata();
  if (opts.whiteToAlpha && !meta.hasAlpha) {
    // Scanned or photographed signatures: make the paper transparent, keep the ink.
    const { data, info } = await sharp(buf).rotate().greyscale().raw().toBuffer({ resolveWithObject: true });
    const alpha = Buffer.alloc(info.width * info.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = Math.max(0, Math.min(255, (225 - data[i]!) * 3));
    const rgb = await sharp(buf).rotate().removeAlpha().raw().toBuffer();
    const png = await sharp(rgb, { raw: { width: info.width, height: info.height, channels: 3 } }).joinChannel(alpha, { raw: { width: info.width, height: info.height, channels: 1 } }).png().toBuffer();
    return doc.embedPng(png);
  }
  if (meta.format === 'jpeg' && !meta.hasAlpha) return doc.embedJpg(await sharp(buf).rotate().jpeg({ quality: 92 }).toBuffer());
  return doc.embedPng(await sharp(buf).rotate().png().toBuffer());
}

// ---------------------------------------------------------------- pdf_stamp

export const pdfStamp = defineTool({
  name: 'pdf_stamp',
  title: 'Watermarks, page numbers, headers, footers, Bates numbers and text on PDFs',
  category: 'pdf',
  description:
    'watermark: diagonal text ("CONFIDENTIAL", "DRAFT") or an image, see-through, centred or tiled, over or behind the content. page_numbers: "Page {n} of {total}" or any format, any corner, skip the cover. header / footer: text with {n}, {total}, {date}, {file}, {title}. bates: legal numbering (ABC000001…). text: write text anywhere (mm from the top-left), e.g. to fill a PDF that has no form fields. Works on rotated pages and in any language (font_file for CJK/Arabic/Indic).',
  input: {
    ...pdfIn,
    op: z.enum(['watermark', 'page_numbers', 'header', 'footer', 'bates', 'text']).default('watermark'),
    text: z.string().optional().describe('watermark / header / footer / text: the text. Tokens: {n} {total} {date} {file} {title}.'),
    image_file: z.string().optional().describe('watermark: an image instead of text.'),
    pages: pagesArg,
    format: z.string().default('Page {n} of {total}').describe('page_numbers: e.g. "{n}", "{n} / {total}", "- {n} -".'),
    start: z.number().int().default(1).describe('page_numbers / bates: first number.'),
    prefix: z.string().default('').describe('bates: e.g. "ACME-".'),
    digits: z.number().int().min(1).max(12).default(6).describe('bates: zero-padded width.'),
    position: z.enum(POSITIONS).optional().describe('Where on the page (default: bottom-center for numbers and footers, top-center for headers, bottom-right for bates, center for watermarks).'),
    x: z.number().optional().describe('text: mm from the left edge.'),
    y: z.number().optional().describe('text: mm from the top edge.'),
    size: z.number().min(4).max(400).optional().describe('Font size in points (watermarks fit the page by default).'),
    color: z.string().default('#6b7280'),
    opacity: z.number().min(0.02).max(1).optional().describe('Default 0.18 for watermarks, 1 otherwise.'),
    angle: z.number().optional().describe('watermark: degrees (default: along the diagonal). text: rotation.'),
    tile: z.boolean().default(false).describe('watermark: repeat across the page.'),
    behind: z.boolean().default(false).describe('watermark: put it under the page content (invisible on scans with opaque backgrounds).'),
    bold: z.boolean().optional().describe('Default true for watermarks.'),
    margin: z.number().min(0).max(100).default(12).describe('mm from the page edge.'),
    font_file: fontFileArg,
    ...pdfOut,
  },
  example: { file: '~/Documents/report.pdf', op: 'page_numbers', format: 'Page {n} of {total}', pages: '2-last', start: 1, prefix: '', digits: 6, color: '#6b7280', tile: false, behind: false, margin: 12, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ file: sample('sample.pdf'), op: 'watermark', text: 'DRAFT', output_file: `${tmp}/w.pdf` }),
  async run(a) {
    const L = await pdfLib();
    const inputs = await resolvePdfs(a);
    const results: string[] = [];
    let lastOut = '';
    for (const path of inputs) {
      const doc = await loadPdf(path, a.password);
      const n = doc.getPageCount();
      const idx = parsePages(a.pages, n);
      const color = await pdfColor(a.op === 'watermark' && a.color === '#6b7280' ? '#9ca3af' : a.color);
      const date = new Date().toISOString().slice(0, 10);
      const fill = (t: string, i: number, k: number) => t
        .replace(/\{n\}/g, String(a.start + k)).replace(/\{page\}/g, String(i + 1)).replace(/\{total\}/g, String(a.op === 'page_numbers' ? idx.length + a.start - 1 : n))
        .replace(/\{date\}/g, date).replace(/\{file\}/g, basename(path)).replace(/\{title\}/g, doc.getTitle() ?? basename(path, '.pdf'));
      const margin = a.margin * MM;
      let suffix = 'stamped';
      let summary = '';

      if (a.op === 'watermark') {
        if (!a.text && !a.image_file) throw new Error('watermark needs text (e.g. "CONFIDENTIAL") or image_file.');
        const opacity = a.opacity ?? 0.18;
        const img = a.image_file ? await loadImageForPdf(doc, a.image_file) : undefined;
        const font = a.text ? await fontFor(doc, a.text, a.bold ?? true, a.font_file) : undefined;
        for (const [k, i] of idx.entries()) {
          const p = doc.getPage(i);
          const { w, h } = vsize(p);
          if (a.behind) prepareDrawing(p);
          if (img) {
            const f = a.tile ? 0.22 : 0.5;
            const scale = Math.min((w * f) / img.width, (h * f) / img.height);
            const iw = img.width * scale, ih = img.height * scale;
            const spots = a.tile ? grid(w, h, iw * 1.6, ih * 2.2) : [[w / 2, h / 2] as [number, number]];
            for (const [cx, cy] of spots) {
              // Rotating by the page's own /Rotate aligns the image's axes with the displayed page,
              // so its anchor is always the visible bottom-left corner.
              const corner = toPage(p, cx - iw / 2, cy - ih / 2);
              const r = corner.rot;
              p.drawImage(img, { x: corner.x, y: corner.y, width: iw, height: ih, opacity, rotate: L.degrees(r) });
            }
          } else {
            const t = fill(a.text!, i, k);
            const ang = a.angle ?? (Math.atan2(h, w) * 180) / Math.PI;
            const diag = Math.abs(w * Math.cos((ang * Math.PI) / 180)) + Math.abs(h * Math.sin((ang * Math.PI) / 180));
            const size = a.size ?? Math.min(160, (diag * (a.tile ? 0.3 : 0.7)) / Math.max(1, font!.widthOfTextAtSize(t, 1)));
            const capH = size * 0.72;
            const spots = a.tile ? grid(w, h, font!.widthOfTextAtSize(t, size) * 0.9, size * 4) : [[w / 2, h / 2] as [number, number]];
            const r = (ang * Math.PI) / 180;
            for (const [cx, cy] of spots) {
              // Centre the rotated text block on (cx, cy).
              const vx = cx + (capH / 2) * Math.sin(r), vy = cy - (capH / 2) * Math.cos(r);
              await drawVisualText(p, t, { vx, vy, font: font!, size, color, opacity, angle: ang, align: 'center' });
            }
          }
          if (a.behind) moveNewContentBehind(L, p);
        }
        suffix = 'watermarked';
        summary = `Added ${a.image_file ? 'an image' : `"${a.text}"`} watermark${a.tile ? ' (tiled)' : ''}${a.behind ? ' behind the content' : ''} to ${idx.length} page${idx.length === 1 ? '' : 's'}`;
      } else if (a.op === 'text') {
        if (!a.text) throw new Error('text needs text.');
        if (a.x === undefined || a.y === undefined) throw new Error('text needs x and y (mm from the top-left corner of the page).');
        const size = a.size ?? 11;
        const font = await fontFor(doc, a.text, a.bold ?? false, a.font_file);
        for (const [k, i] of idx.entries()) {
          const p = doc.getPage(i);
          const { h } = vsize(p);
          const lines = fill(a.text, i, k).split('\n');
          for (const [j, line] of lines.entries()) {
            await drawVisualText(p, line, { vx: a.x * MM, vy: h - a.y * MM - size * 0.8 - j * size * 1.25, font, size, color: await pdfColor(a.color === '#6b7280' ? '#111111' : a.color), opacity: a.opacity, angle: a.angle });
          }
        }
        summary = `Wrote text on ${idx.length} page${idx.length === 1 ? '' : 's'} at ${a.x} mm, ${a.y} mm`;
        suffix = 'edited';
      } else {
        const def: Record<string, Position> = { page_numbers: 'bottom-center', footer: 'bottom-center', header: 'top-center', bates: 'bottom-right' };
        const pos = a.position ?? def[a.op]!;
        if ((a.op === 'header' || a.op === 'footer') && !a.text) throw new Error(`${a.op} needs text, e.g. "{title} · {date}".`);
        const size = a.size ?? (a.op === 'bates' ? 10 : 9);
        const labels = idx.map((i, k) => a.op === 'page_numbers' ? fill(a.format, i, k) : a.op === 'bates' ? `${a.prefix}${String(a.start + k).padStart(a.digits, '0')}` : fill(a.text!, i, k));
        const font = await fontFor(doc, labels.join(' '), a.bold ?? a.op === 'bates', a.font_file);
        for (const [k, i] of idx.entries()) {
          const p = doc.getPage(i);
          const { w, h } = vsize(p);
          const an = anchor(pos, w, h, margin, size * 0.72);
          await drawVisualText(p, labels[k]!, { ...an, font, size, color: a.op === 'bates' ? await pdfColor(a.color === '#6b7280' ? '#111111' : a.color) : color, opacity: a.opacity });
        }
        suffix = a.op === 'page_numbers' ? 'numbered' : a.op === 'bates' ? 'bates' : 'stamped';
        summary = a.op === 'bates' ? `Bates-numbered ${idx.length} pages: ${labels[0]} to ${labels[labels.length - 1]}` : a.op === 'page_numbers' ? `Numbered ${idx.length} page${idx.length === 1 ? '' : 's'} (${labels[0]}${labels.length > 1 ? ` … ${labels[labels.length - 1]}` : ''}) at ${pos}` : `Added a ${a.op} to ${idx.length} page${idx.length === 1 ? '' : 's'}: "${labels[0]}"`;
      }
      const r = await savePdf(doc, outputPathFor(path, a, { suffix, ext: '.pdf', multi: inputs.length > 1 }), a.overwrite);
      lastOut = r.out;
      results.push(`${summary} → ${r.out} (${humanBytes(r.bytes)})`);
    }
    return { text: results.join('\n'), data: { output_file: lastOut } };
  },
});

function grid(w: number, h: number, dx: number, dy: number): [number, number][] {
  const out: [number, number][] = [];
  dx = Math.max(dx, 40); dy = Math.max(dy, 40);
  for (let y = dy / 2, row = 0; y < h + dy / 2; y += dy, row++) for (let x = (row % 2 ? dx / 2 : 0) + dx / 4; x < w + dx / 2; x += dx) out.push([x, y]);
  return out.slice(0, 400);
}

type Lib = Awaited<ReturnType<typeof pdfLib>>;
/** Make pdf-lib wrap the page's existing content in q/Q and create the stream new drawing goes into. */
function prepareDrawing(p: PDFPage): void {
  p.pushOperators();
}
/** Move the stream pdf-lib draws into (the last one) to the front, so it paints first (behind). */
function moveNewContentBehind(L: Lib, p: PDFPage) {
  const c = p.node.get(L.PDFName.of('Contents'));
  if (!(c instanceof L.PDFArray) || c.size() < 2) return;
  const all = c.asArray();
  p.node.set(L.PDFName.of('Contents'), p.doc.context.obj([all[all.length - 1]!, ...all.slice(0, -1)]));
}

// ---------------------------------------------------------------- pdf_sign

export const pdfSign = defineTool({
  name: 'pdf_sign',
  title: 'Place a signature (image or typed) on a PDF',
  category: 'pdf',
  description:
    'Put a handwritten-signature image (PNG, or a photo/scan of ink on paper — the paper is made transparent) or a typed name onto a page: a corner, mm from the top-left, or into a named signature field. Optionally adds the date and a printed name under it. This is a visual e-signature (like signing on paper), not a certificate-based digital signature.',
  input: {
    ...pdfIn,
    image_file: z.string().optional().describe('Signature image. Tip: image_background op "signature" can clean up a photo first.'),
    typed: z.string().optional().describe('Typed signature text, if there is no image.'),
    page: z.union([z.string(), z.number().int()]).default('last').describe('Page number or "last".'),
    field: z.string().optional().describe('Name of a signature field (see pdf_forms list) to place it in.'),
    position: z.enum(POSITIONS).default('bottom-right'),
    x: z.number().optional().describe('mm from the left edge (instead of position).'),
    y: z.number().optional().describe('mm from the top edge (instead of position).'),
    width: z.number().min(5).max(300).default(50).describe('Signature width in mm.'),
    date: z.union([z.boolean(), z.string()]).default(false).describe('Add today\'s date under it (true) or this text.'),
    name: z.string().optional().describe('Printed name under the signature.'),
    remove_white: z.boolean().default(true).describe('Make a white/paper background transparent (for images without transparency).'),
    color: z.string().default('#1e3a8a').describe('Typed signature colour.'),
    margin: z.number().min(0).max(100).default(20).describe('mm from the page edge for corner positions.'),
    font_file: fontFileArg,
    ...pdfOut,
  },
  example: { file: '~/Documents/contract.pdf', image_file: '~/Pictures/signature.png', page: 'last', position: 'bottom-right', width: 50, date: true, remove_white: true, color: '#1e3a8a', margin: 20, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ file: sample('sample.pdf'), typed: 'Jane Doe', date: '2026-12-10', name: 'Jane Doe', output_file: `${tmp}/s.pdf` }),
  async run(a) {
    const L = await pdfLib();
    if (!a.image_file && !a.typed) throw new Error('Give image_file (a signature image) or typed (a name to write as the signature).');
    const [path] = await resolvePdfs(a);
    const doc = await loadPdf(path!, a.password);
    let pageIdx = parsePages(a.page, doc.getPageCount())[0]!;
    let box: { vx: number; vy: number; w: number } | undefined;
    if (a.field) {
      const f = doc.getForm().getFields().find((x) => x.getName() === a.field);
      if (!f) throw new Error(`No field "${a.field}". Run pdf_forms op "list" to see the fields.`);
      const widget = f.acroField.getWidgets()[0]!;
      const rect = widget.getRectangle();
      const pref = widget.P();
      if (pref) pageIdx = doc.getPages().findIndex((p) => p.ref === pref);
      if (pageIdx < 0) pageIdx = 0;
      box = { vx: rect.x, vy: rect.y, w: rect.width };
    }
    const p = doc.getPage(pageIdx);
    const { w: pw, h: ph } = vsize(p);
    const W = box?.w ?? a.width * MM;
    let sigH: number;
    let img: PDFImage | undefined;
    let font: PDFFont | undefined;
    let fsize = 0;
    if (a.image_file) {
      img = await loadImageForPdf(doc, a.image_file, { whiteToAlpha: a.remove_white });
      sigH = (W * img.height) / img.width;
    } else {
      font = await unicodeFont(doc, 'regular', { text: a.typed, fontFile: a.font_file });
      fsize = Math.min(28, (W / Math.max(1, font.widthOfTextAtSize(a.typed!, 1))) * 0.95);
      sigH = fsize * 1.1;
    }
    const dateText = a.date === true ? new Date().toISOString().slice(0, 10) : typeof a.date === 'string' ? a.date : '';
    const under = [a.name, dateText].filter(Boolean) as string[];
    const underSize = 9;
    const blockH = sigH + (under.length ? 6 + under.length * underSize * 1.3 : 0);
    const margin = a.margin * MM;
    let left: number, top: number; // visual coords of the block's top-left
    if (box) { left = box.vx; top = box.vy + sigH; }
    else if (a.x !== undefined && a.y !== undefined) { left = a.x * MM; top = ph - a.y * MM; }
    else {
      left = a.position.endsWith('left') ? margin : a.position.endsWith('right') ? pw - margin - W : (pw - W) / 2;
      top = a.position.startsWith('top') ? ph - margin : a.position.startsWith('bottom') ? margin + blockH : (ph + blockH) / 2;
    }
    if (img) {
      const corner = toPage(p, left, top - sigH);
      const r = corner.rot;
      p.drawImage(img, { x: corner.x, y: corner.y, width: W, height: sigH, rotate: L.degrees(r) });
    } else {
      await drawVisualText(p, a.typed!, { vx: left, vy: top - fsize * 0.85, font: font!, size: fsize, color: await pdfColor(a.color) });
    }
    if (under.length) {
      const f2 = await fontFor(doc, under.join(' '), false, a.font_file);
      const line = toPage(p, left, top - sigH - 3);
      const end = toPage(p, left + W, top - sigH - 3);
      p.drawLine({ start: { x: line.x, y: line.y }, end: { x: end.x, y: end.y }, thickness: 0.6, color: await pdfColor('#9ca3af') });
      for (const [j, t] of under.entries()) await drawVisualText(p, t, { vx: left, vy: top - sigH - 6 - (j + 1) * underSize * 1.2, font: f2, size: underSize, color: await pdfColor('#374151') });
    }
    const r = await savePdf(doc, outputPathFor(path!, a, { suffix: 'signed', ext: '.pdf', multi: false }), a.overwrite);
    return { text: `Placed a ${img ? 'signature image' : 'typed signature'}${under.length ? ` with ${under.join(' / ')}` : ''} on page ${pageIdx + 1}${a.field ? ` in field "${a.field}"` : ''} → ${r.out}\nNote: this is a visual signature. For a certificate-based digital signature, use a signing service or Adobe Acrobat.`, data: { output_file: r.out } };
  },
});

// ---------------------------------------------------------------- text search

/** One piece of a match: the part of a single text run it covers, in PDF points. */
export interface TextRun { what: string; first: boolean; x0: number; x1: number; y: number; h: number }

let helvetica: PDFFont | undefined;
/** Width of `t` in Helvetica at size 1, or 0 when it has characters Helvetica cannot encode. */
async function measurer(): Promise<(t: string) => number> {
  if (!helvetica) { const L = await pdfLib(); helvetica = await (await L.PDFDocument.create()).embedFont(L.StandardFonts.Helvetica); }
  const f = helvetica;
  return (t) => { try { return f.widthOfTextAtSize(t, 1); } catch { return 0; } };
}

/**
 * Find terms, a regex or built-in types on one page (1-based). Each match is returned as one
 * piece per text run it touches; `first` marks the piece where the match starts.
 */
export async function findTextRuns(js: JsDoc, pg: number, q: { terms?: string[]; regex?: string; types?: string[] }): Promise<TextRun[]> {
  const measure = await measurer();
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const { items } = await pageText(js, pg);
  // Join items into one string, remembering where each item starts, so phrases split across items still match.
  let s = '';
  const spans: { start: number; end: number; it: (typeof items)[number] }[] = [];
  for (const it of items) {
    if (s && !s.endsWith(' ') && !it.str.startsWith(' ')) s += ' ';
    spans.push({ start: s.length, end: s.length + it.str.length, it });
    s += it.str;
  }
  const ranges: [number, number, string][] = [];
  for (const t of q.terms ?? []) for (const m of findAll(esc(t).replace(/\s+/g, '\\s+'), 'gi', s)) ranges.push([m.index, m.index + m.match.length, m.match]);
  if (q.regex) for (const m of findAll(q.regex, 'g', s)) if (m.match) ranges.push([m.index, m.index + m.match.length, m.match]);
  for (const t of REDACT_ORDER.filter((x) => q.types?.includes(x))) {
    const r = REDACTORS[t]!;
    for (const m of s.matchAll(new RegExp(r.re.source, r.re.flags))) if (!r.check || r.check(m[0])) ranges.push([m.index!, m.index! + m[0].length, m[0]]);
  }
  const out: TextRun[] = [];
  for (const [from, to, what] of ranges) {
    for (const sp of spans) {
      if (sp.end <= from || sp.start >= to || !sp.it.str.length) continue;
      const str = sp.it.str, len = str.length;
      const c0 = Math.max(0, from - sp.start), c1 = Math.min(len, to - sp.start);
      // Where the match starts and ends inside the run: by glyph widths, which is close for most
      // fonts, or by character count when the text has characters Helvetica cannot measure.
      const total = measure(str);
      const at = (c: number) => (total ? sp.it.x + (sp.it.w * measure(str.slice(0, c))) / total : sp.it.x + (sp.it.w * c) / len);
      out.push({ what, first: sp.start <= from, x0: at(c0), x1: at(c1), y: sp.it.y, h: sp.it.h });
    }
  }
  return out;
}

// ---------------------------------------------------------------- pdf_redact

interface Box { x0: number; y0: number; x1: number; y1: number }

export const pdfRedact = defineTool({
  name: 'pdf_redact',
  title: 'Permanently redact text and areas in a PDF',
  category: 'pdf',
  description:
    'Black out words, patterns or areas so they are really gone, not just covered: each affected page is re-rendered as an image with the boxes burned in, then the output is checked to confirm the text can no longer be extracted. Find by exact terms, regex, or built-in types (emails, phones, credit_cards, ssn, iban, ipv4, urls, secrets), or give boxes in mm. Matching metadata is removed too. Pages without matches keep their selectable text.',
  input: {
    ...pdfIn,
    terms: z.array(z.string().min(1)).optional().describe('Words or phrases to redact (case-insensitive).'),
    regex: z.string().optional().describe('A regular expression to redact.'),
    types: z.array(z.enum(Object.keys(REDACTORS) as [string, ...string[]])).optional().describe('Built-in patterns to find.'),
    boxes: z.array(z.object({ page: z.number().int().min(1), x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() })).optional().describe('Areas in mm from the top-left of the page.'),
    pages: pagesArg,
    dpi: z.number().int().min(72).max(400).default(200).describe('Resolution for redacted pages.'),
    color: z.string().default('#000000'),
    preview: z.boolean().default(false).describe('Only list what would be redacted; write nothing.'),
    ...pdfOut,
  },
  example: { file: '~/Documents/statement.pdf', types: ['emails', 'credit_cards'], terms: ['Jane Doe'], dpi: 200, color: '#000000', preview: false, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ file: sample('sample.pdf'), types: ['emails', 'credit_cards'], output_file: `${tmp}/r.pdf` }),
  async run(a) {
    const L = await pdfLib();
    if (!a.terms?.length && !a.regex && !a.types?.length && !a.boxes?.length) throw new Error('Say what to redact: terms, regex, types or boxes.');
    const [path] = await resolvePdfs(a);
    const bytes = readPdfBytes(path!);
    const js = await openPdfJs(bytes, a.password, basename(path!));
    const n = js.numPages;
    const scope = new Set(parsePages(a.pages, n));
    const hits = new Map<number, { boxes: Box[]; found: string[] }>(); // page → boxes in PDF user space
    const add = (page: number, b: Box, what?: string) => {
      const e = hits.get(page) ?? { boxes: [], found: [] };
      e.boxes.push(b); if (what) e.found.push(what);
      hits.set(page, e);
    };
    for (let pg = 1; pg <= n; pg++) {
      if (!scope.has(pg - 1)) continue;
      for (const r of await findTextRuns(js, pg, a)) {
        const pad = r.h * 0.15 + 1;
        add(pg, { x0: r.x0 - pad, x1: r.x1 + pad, y0: r.y - r.h * 0.3, y1: r.y + r.h * 0.95 }, r.first ? r.what : undefined);
      }
    }
    for (const b of a.boxes ?? []) {
      if (b.page > n) throw new Error(`Box on page ${b.page}, but the PDF has ${n} pages.`);
      add(b.page, { x0: NaN, y0: NaN, x1: NaN, y1: NaN, ...{ mm: b } } as Box & { mm: typeof b });
    }
    const found = [...hits.entries()].sort(([x], [y]) => x - y);
    if (!found.length) { await js.loadingTask.destroy(); return { text: 'Nothing matched; no file written.' }; }
    const listing = found.map(([pg, e]) => `  page ${pg}: ${e.found.length ? e.found.map((f) => JSON.stringify(f.length > 40 ? `${f.slice(0, 40)}…` : f)).join(', ') : ''}${e.boxes.some((b) => 'mm' in b) ? `${e.found.length ? ', ' : ''}${e.boxes.filter((b) => 'mm' in b).length} area(s)` : ''}`).join('\n');
    if (a.preview) { await js.loadingTask.destroy(); return { text: `Would redact on ${found.length} page${found.length === 1 ? '' : 's'}:\n${listing}` }; }

    // Re-render each affected page with boxes burned in, and swap it into the document.
    const doc = await loadPdf(path!, a.password);
    const sharp = await getSharp();
    const color = await pdfColor(a.color);
    const [cr, cg, cb] = [color.red, color.green, color.blue].map((v) => Math.round(v * 255));
    let textLayer = 0;
    const noLayer: number[] = [];
    for (const [pg, e] of found) {
      const page = await js.getPage(pg);
      const vp = page.getViewport({ scale: a.dpi / 72 });
      const { rgba, width, height } = await renderPage(js, pg, a.dpi);
      const rects: [number, number, number, number][] = [];
      for (const b of e.boxes) {
        let px: [number, number, number, number];
        const mm = (b as Box & { mm?: { x: number; y: number; width: number; height: number } }).mm;
        if (mm) { const k = a.dpi / 25.4; px = [mm.x * k, mm.y * k, (mm.x + mm.width) * k, (mm.y + mm.height) * k]; }
        else { const r = [...vp.convertToViewportPoint(b.x0, b.y0), ...vp.convertToViewportPoint(b.x1, b.y1)]; px = [Math.min(r[0]!, r[2]!), Math.min(r[1]!, r[3]!), Math.max(r[0]!, r[2]!), Math.max(r[1]!, r[3]!)]; }
        const [X0, Y0, X1, Y1] = [Math.max(0, Math.floor(px[0])), Math.max(0, Math.floor(px[1])), Math.min(width, Math.ceil(px[2])), Math.min(height, Math.ceil(px[3]))];
        rects.push([X0, Y0, X1, Y1]);
        for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) { const o = (y * width + x) * 4; rgba[o] = cr!; rgba[o + 1] = cg!; rgba[o + 2] = cb!; rgba[o + 3] = 255; }
      }
      const jpg = await sharp(rgba, { raw: { width, height, channels: 4 } }).removeAlpha().jpeg({ quality: 88, chromaSubsampling: '4:4:4' }).toBuffer();
      const img = await doc.embedJpg(jpg);
      const old = doc.getPage(pg - 1);
      const { w, h } = vsize(old);
      const fresh = doc.insertPage(pg - 1, [w, h]);
      fresh.drawImage(img, { x: 0, y: 0, width: w, height: h });
      doc.removePage(pg);

      // Put back an invisible text layer with every text run that does not touch a redaction,
      // so the rest of the page stays searchable and selectable.
      const k = a.dpi / 72;
      const toPx = (x: number, y: number) => vp.convertToViewportPoint(x, y) as [number, number];
      const kept = (await pageText(js, pg)).items.filter((it) => {
        if (!it.str.trim()) return false;
        const c = [toPx(it.x, it.y - it.h * 0.3), toPx(it.x + it.w, it.y + it.h * 0.95)];
        const [x0, x1] = [Math.min(c[0]![0], c[1]![0]) - 2, Math.max(c[0]![0], c[1]![0]) + 2];
        const [y0, y1] = [Math.min(c[0]![1], c[1]![1]) - 2, Math.max(c[0]![1], c[1]![1]) + 2];
        return !rects.some(([X0, Y0, X1, Y1]) => x0 < X1 && x1 > X0 && y0 < Y1 && y1 > Y0);
      });
      if (kept.length) {
        try {
          const font = await fontFor(doc, kept.map((it) => it.str).join(''), false);
          fresh.pushOperators(L.pushGraphicsState(), L.setTextRenderingMode(L.TextRenderingMode.Invisible));
          for (const it of kept) {
            const [bx, by] = toPx(it.x, it.y);
            const size = Math.max(1, it.h);
            const natural = font.widthOfTextAtSize(it.str, size);
            // Stretch to the original run's width so selections line up with the image.
            const scale = natural > 0 && it.w > 0 ? Math.min(400, Math.max(10, (it.w / natural) * 100)) : 100;
            fresh.pushOperators(L.setCharacterSqueeze(scale));
            fresh.drawText(it.str, { x: bx / k, y: h - by / k, size, font });
          }
          fresh.pushOperators(L.popGraphicsState());
          textLayer += kept.length;
        } catch {
          noLayer.push(pg);
        }
      }
    }
    await js.loadingTask.destroy();
    // Metadata and bookmarks can repeat the redacted text.
    const allFound = found.flatMap(([, e]) => e.found);
    const info = doc.context.lookup(doc.context.trailerInfo.Info) as PDFDict | undefined;
    const metaHit = info?.keys().filter((k: PDFName) => { const v = info.get(k) as { decodeText?: () => string } | undefined; const t = v?.decodeText?.() ?? ''; return allFound.some((f) => f && t.toLowerCase().includes(f.toLowerCase())); }) ?? [];
    for (const k of metaHit) info!.delete(k);
    if (metaHit.length) doc.catalog.delete(L.PDFName.of('Metadata'));
    const out = outputPathFor(path!, a, { suffix: 'redacted', ext: '.pdf', multi: false });
    const r = await savePdf(doc, out, a.overwrite);

    // Verify: none of the matched strings can be extracted any more.
    const check = await openPdfJs(readFileSync(r.out), a.password, basename(r.out));
    let leaked: string[] = [];
    for (let pg = 1; pg <= check.numPages; pg++) {
      const t = (await pageText(check, pg)).text.replace(/\s+/g, ' ').toLowerCase();
      leaked = leaked.concat(allFound.filter((f) => f.trim() && t.includes(f.replace(/\s+/g, ' ').toLowerCase())));
    }
    await check.loadingTask.destroy();
    if (leaked.length) throw new Error(`Verification failed: ${[...new Set(leaked)].join(', ')} can still be extracted from ${r.out}. Do not share that file.`);
    const pagesTxt = describePages(found.map(([pg]) => pg - 1));
    return {
      text: `Redacted ${allFound.length + (a.boxes?.length ?? 0)} item${allFound.length + (a.boxes?.length ?? 0) === 1 ? '' : 's'} on page${found.length === 1 ? '' : 's'} ${pagesTxt} → ${r.out} (${humanBytes(r.bytes)})\n${listing}\nVerified: the redacted text cannot be extracted from the output.${metaHit.length ? ` Also removed matching metadata (${metaHit.map((k: PDFName) => k.decodeText()).join(', ')}).` : ''}\nRedacted pages are now images (${a.dpi} DPI)${textLayer ? ` with an invisible text layer, so the rest of their text stays searchable; text runs that touched a redaction were left out of it` : ''}.${noLayer.length ? ` Pages ${describePages(noLayer.map((x) => x - 1))} have no text layer (their script needs a font_file).` : ''} Links and comments on those pages were removed.`,
      data: { output_file: r.out, pages: found.map(([pg]) => pg) },
    };
  },
});

export const PDF_EDIT_TOOLS = [pdfStamp, pdfSign, pdfRedact];
