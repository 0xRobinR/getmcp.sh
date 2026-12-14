import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import type { PDFDocument, PDFPage, PDFEmbeddedPage } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { PAPER, describePages, loadPdf, openPdfJs, pagesArg, parsePages, pdfIn, pdfLib, pdfOut, readPdfBytes, renderPage, resolvePdfs, savePdf } from '../lib/pdf.js';

const MM = 72 / 25.4;
const OPS = ['merge', 'split', 'extract', 'delete', 'delete_blank', 'reorder', 'reverse', 'duplicate', 'interleave', 'rotate', 'crop', 'resize', 'margins', 'nup', 'booklet', 'insert_blank'] as const;

/** Visual size of a page, taking /Rotate into account. */
function visualSize(p: PDFPage): { w: number; h: number; rot: number } {
  const { width, height } = p.getSize();
  const rot = ((p.getRotation().angle % 360) + 360) % 360;
  return rot === 90 || rot === 270 ? { w: height, h: width, rot } : { w: width, h: height, rot };
}

/** Draw an embedded page scaled by s with its bottom-left at (x, y), honouring the source page's rotation. */
async function drawRotated(target: PDFPage, emb: PDFEmbeddedPage, rot: number, x: number, y: number, s: number) {
  const { degrees } = await pdfLib();
  const w = emb.width * s, h = emb.height * s;
  if (rot === 90) target.drawPage(emb, { x, y: y + w, xScale: s, yScale: s, rotate: degrees(-90) });
  else if (rot === 180) target.drawPage(emb, { x: x + w, y: y + h, xScale: s, yScale: s, rotate: degrees(180) });
  else if (rot === 270) target.drawPage(emb, { x: x + h, y, xScale: s, yScale: s, rotate: degrees(90) });
  else target.drawPage(emb, { x, y, xScale: s, yScale: s });
}

async function newDoc(): Promise<PDFDocument> {
  const { PDFDocument } = await pdfLib();
  return PDFDocument.create({ updateMetadata: false });
}

/** Copy selected pages of src into a fresh document (keeps text, links and annotations). */
async function subset(src: PDFDocument, idx: number[]): Promise<PDFDocument> {
  const out = await newDoc();
  const copied = await out.copyPages(src, idx);
  copied.forEach((p) => out.addPage(p));
  return out;
}

function paperSize(name: string, landscape = false): [number, number] {
  const key = name.toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*(mm|in|pt)?$/.exec(key);
  let size: [number, number];
  if (m) {
    const u = m[3] === 'in' ? 72 : m[3] === 'pt' ? 1 : MM;
    size = [Number(m[1]) * u, Number(m[2]) * u];
  } else {
    const p = PAPER[key];
    if (!p) throw new Error(`Unknown paper "${name}". Use ${Object.keys(PAPER).join(', ')}, or a size like "210x297mm".`);
    size = [...p];
  }
  return landscape ? [Math.max(...size), Math.min(...size)] : size;
}

export const pdfPages = defineTool({
  name: 'pdf_pages',
  title: 'Merge, split, reorder, rotate, crop and arrange PDF pages',
  category: 'pdf',
  description:
    'Page operations on PDFs. merge: join files in order (globs sort naturally). split: one file per page, every N pages, or per range ("1-3,4-9"). extract / delete: keep or drop pages. delete_blank: drop empty pages (scans). reorder: give the new order ("3,1,2,4-last"). reverse, duplicate, insert_blank (after pages). interleave: weave two scans (fronts + backs, backs reversed by default). rotate: by 90/180/270. crop: trim margins (mm). resize: fit pages onto A4, Letter or any size. margins: add white space (mm). nup: 2, 4, 6, 8 or 9 pages per sheet. booklet: impose for folding and saddle stitching. Text and links are kept except in nup and booklet, which place pages as artwork.',
  input: {
    ...pdfIn,
    op: z.enum(OPS).default('merge'),
    pages: pagesArg,
    order: z.string().optional().describe('reorder: the new order, e.g. "3,1,2,4-last".'),
    every: z.number().int().min(1).optional().describe('split: pages per file (default 1).'),
    ranges: z.string().optional().describe('split: one file per range, e.g. "1-3,4-9,10-last".'),
    angle: z.number().int().refine((v) => v % 90 === 0, 'angle must be a multiple of 90').default(90).describe('rotate: degrees clockwise.'),
    times: z.number().int().min(1).max(100).default(1).describe('duplicate: extra copies of each page.'),
    reverse_second: z.boolean().default(true).describe('interleave: the second file holds backs scanned last-to-first.'),
    mm: z.number().min(0).max(500).default(10).describe('crop / margins: millimetres (crop takes from every side unless top/right/bottom/left are given).'),
    top: z.number().min(0).optional().describe('crop: mm from the top (with right/bottom/left).'), right: z.number().min(0).optional(), bottom: z.number().min(0).optional(), left: z.number().min(0).optional(),
    paper: z.string().default('a4').describe('resize / nup / booklet: a4, a3, a5, letter, legal, tabloid… or "210x297mm".'),
    landscape: z.boolean().optional().describe('resize / nup: landscape sheets (nup picks automatically).'),
    per_sheet: z.union([z.literal(2), z.literal(4), z.literal(6), z.literal(8), z.literal(9), z.literal(16)]).default(2).describe('nup: pages per sheet.'),
    threshold: z.number().min(0).max(5).default(0.1).describe('delete_blank: max % of non-white pixels for a page to count as blank.'),
    ...pdfOut,
  },
  example: { files: ['~/Documents/part1.pdf', '~/Documents/part2.pdf'], op: 'merge', output_file: '~/Documents/combined.pdf', angle: 90, times: 1, reverse_second: true, mm: 10, paper: 'a4', per_sheet: 2, threshold: 0.1, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ files: [sample('sample.pdf'), sample('form.pdf')], op: 'merge', output_file: `${tmp}/m.pdf` }),
  async run(a) {
    const { degrees, PDFDocument } = await pdfLib();
    const inputs = await resolvePdfs(a, { min: a.op === 'merge' || a.op === 'interleave' ? 2 : 1 });
    const op = a.op;
    const first = inputs[0]!;
    const single = (suffix: string) => outputPathFor(first, a, { suffix, ext: '.pdf', multi: false });
    const done = async (doc: PDFDocument, out: string, what: string) => {
      const r = await savePdf(doc, out, a.overwrite);
      return { text: `${what} → ${r.out} (${doc.getPageCount()} page${doc.getPageCount() === 1 ? '' : 's'}, ${humanBytes(r.bytes)})`, data: { output_file: r.out, pages: doc.getPageCount() } };
    };

    if (op === 'merge') {
      const out = await newDoc();
      const parts: string[] = [];
      for (const f of inputs) {
        const src = await loadPdf(f, a.password);
        const idx = inputs.length === 1 || a.pages === undefined ? src.getPageIndices() : parsePages(a.pages, src.getPageCount());
        (await out.copyPages(src, idx)).forEach((p) => out.addPage(p));
        parts.push(`${basename(f)} (${idx.length})`);
      }
      return done(out, single('merged'), `Merged ${inputs.length} files: ${parts.join(' + ')}`);
    }

    if (op === 'interleave') {
      if (inputs.length !== 2) throw new Error('interleave takes exactly two files: fronts, then backs.');
      const [fa, fb] = await Promise.all(inputs.map((f) => loadPdf(f, a.password)));
      const na = fa!.getPageCount(), nb = fb!.getPageCount();
      const out = await newDoc();
      const pa = await out.copyPages(fa!, fa!.getPageIndices());
      const pb = await out.copyPages(fb!, fb!.getPageIndices());
      if (a.reverse_second) pb.reverse();
      for (let i = 0; i < Math.max(na, nb); i++) { if (pa[i]) out.addPage(pa[i]!); if (pb[i]) out.addPage(pb[i]!); }
      return done(out, single('interleaved'), `Interleaved ${na} + ${nb} pages${a.reverse_second ? ' (second file reversed)' : ''}${na !== nb ? ` — note: the files have different page counts` : ''}`);
    }

    if (inputs.length > 1) throw new Error(`${op} works on one PDF at a time.`);
    const src = await loadPdf(first, a.password);
    const n = src.getPageCount();

    switch (op) {
      case 'split': {
        const groups: number[][] = [];
        if (a.ranges) for (const r of a.ranges.split(',')) groups.push(parsePages(r, n));
        else {
          const sel = parsePages(a.pages, n);
          const k = a.every ?? 1;
          for (let i = 0; i < sel.length; i += k) groups.push(sel.slice(i, i + k));
        }
        if (groups.length > 1000) throw new Error(`That would make ${groups.length} files; the limit is 1000.`);
        const stem = basename(first, extname(first));
        let dir = a.output_dir ? expandPath(a.output_dir) : join(dirname(first), `${stem}-split`);
        // A folder getmcp named is never reused for a new split: number it instead.
        if (!a.output_dir && !a.overwrite) for (let k = 2; existsSync(dir); k++) dir = join(dirname(first), `${stem}-split-${k}`);
        mkdirSync(dir, { recursive: true });
        const outs: string[] = [];
        for (const g of groups) {
          const label = g.length === 1 ? `p${g[0]! + 1}` : `p${g[0]! + 1}-${g[g.length - 1]! + 1}`;
          const r = await savePdf(await subset(src, g), join(dir, `${stem}-${label}.pdf`), a.overwrite);
          outs.push(r.out);
        }
        return { text: `Split ${basename(first)} (${n} pages) into ${outs.length} files in ${dir}:\n${outs.slice(0, 30).map((o) => `  ${basename(o)}`).join('\n')}${outs.length > 30 ? `\n  … ${outs.length - 30} more` : ''}`, data: { output_files: outs } };
      }
      case 'extract': {
        const idx = parsePages(a.pages, n);
        return done(await subset(src, idx), single('extract'), `Extracted ${plural(idx.length, 'page')} ${describePages(idx)} of ${n}`);
      }
      case 'delete': {
        if (!a.pages) throw new Error('delete needs pages, e.g. "2,5-7".');
        const drop = new Set(parsePages(a.pages, n));
        const keep = src.getPageIndices().filter((i) => !drop.has(i));
        if (!keep.length) throw new Error('That would delete every page.');
        return done(await subset(src, keep), single('edited'), `Deleted ${plural(drop.size, 'page')} ${describePages([...drop])}`);
      }
      case 'delete_blank': {
        const js = await openPdfJs(readPdfBytes(first), a.password, basename(first));
        const blank: number[] = [];
        for (let i = 1; i <= n; i++) {
          const { rgba, width, height } = await renderPage(js, i, 36);
          let ink = 0;
          for (let p = 0; p < rgba.length; p += 4) if (rgba[p]! + rgba[p + 1]! + rgba[p + 2]! < 3 * 235) ink++;
          if ((ink / (width * height)) * 100 <= a.threshold) blank.push(i - 1);
        }
        await js.loadingTask.destroy();
        if (!blank.length) return { text: `No blank pages found in ${n} pages (threshold ${a.threshold}% ink).` };
        const keep = src.getPageIndices().filter((i) => !blank.includes(i));
        if (!keep.length) throw new Error('Every page looks blank; nothing was written.');
        return done(await subset(src, keep), single('no-blanks'), `Removed ${blank.length} blank page${blank.length === 1 ? '' : 's'} (${describePages(blank)})`);
      }
      case 'reorder': {
        const order = a.order ?? a.pages;
        if (order === undefined) throw new Error('reorder needs order, e.g. "3,1,2,4-last".');
        const idx = parsePages(order, n);
        const missing = src.getPageIndices().filter((i) => !idx.includes(i));
        return done(await subset(src, idx), single('reordered'), `Reordered pages${missing.length ? ` (left out ${describePages(missing)})` : ''}`);
      }
      case 'reverse':
        return done(await subset(src, src.getPageIndices().reverse()), single('reversed'), 'Reversed page order');
      case 'duplicate': {
        const sel = new Set(parsePages(a.pages, n));
        const idx = src.getPageIndices().flatMap((i) => (sel.has(i) ? Array(a.times + 1).fill(i) : [i]));
        return done(await subset(src, idx), single('duplicated'), `Duplicated pages ${describePages([...sel])} ×${a.times}`);
      }
      case 'insert_blank': {
        const after = new Set(parsePages(a.pages ?? 'last', n));
        const out = await newDoc();
        const copied = await out.copyPages(src, src.getPageIndices());
        copied.forEach((p, i) => {
          out.addPage(p);
          if (after.has(i)) for (let t = 0; t < a.times; t++) { const v = visualSize(p); out.addPage([v.w, v.h]); }
        });
        return done(out, single('edited'), `Inserted ${after.size * a.times} blank page${after.size * a.times === 1 ? '' : 's'} after page${after.size === 1 ? '' : 's'} ${describePages([...after])}`);
      }
      case 'rotate': {
        const idx = parsePages(a.pages, n);
        for (const i of idx) { const p = src.getPage(i); p.setRotation(degrees((p.getRotation().angle + a.angle + 360) % 360)); }
        return done(src, single('rotated'), `Rotated ${plural(idx.length, 'page')} ${describePages(idx)} by ${a.angle}°`);
      }
      case 'crop': {
        const idx = parsePages(a.pages, n);
        const anySide = [a.top, a.right, a.bottom, a.left].some((v) => v !== undefined);
        const side = (v: number | undefined) => (anySide ? v ?? 0 : a.mm) * MM;
        const [t, r, b, l] = [side(a.top), side(a.right), side(a.bottom), side(a.left)];
        for (const i of idx) {
          const p = src.getPage(i);
          const box = p.getCropBox();
          if (box.width - l - r < 36 || box.height - t - b < 36) throw new Error(`Cropping that much would leave page ${i + 1} under half an inch.`);
          // Map visual sides to unrotated box sides.
          const rot = visualSize(p).rot;
          const [T, R, B, L] = rot === 90 ? [l, t, r, b] : rot === 180 ? [b, l, t, r] : rot === 270 ? [r, b, l, t] : [t, r, b, l];
          p.setCropBox(box.x + L, box.y + B, box.width - L - R, box.height - T - B);
          p.setMediaBox(box.x + L, box.y + B, box.width - L - R, box.height - T - B);
        }
        return done(src, single('cropped'), `Cropped pages ${describePages(idx)} (top ${fmtMm(t)}, right ${fmtMm(r)}, bottom ${fmtMm(b)}, left ${fmtMm(l)} mm). Hidden content stays in the file; use pdf_redact to remove it`);
      }
      case 'resize': {
        const idx = parsePages(a.pages, n);
        for (const i of idx) {
          const p = src.getPage(i);
          const v = visualSize(p);
          const [W, H] = paperSize(a.paper, a.landscape ?? v.w > v.h);
          const [tw, th] = v.rot === 90 || v.rot === 270 ? [H, W] : [W, H];
          const { width: w, height: h } = p.getSize();
          const s = Math.min(tw / w, th / h);
          p.scale(s, s);
          p.setSize(tw, th);
          p.translateContent((tw - w * s) / 2, (th - h * s) / 2);
        }
        return done(src, single(a.paper.toLowerCase()), `Resized pages ${describePages(idx)} to ${a.paper.toUpperCase()} (content scaled to fit, centred)`);
      }
      case 'margins': {
        const idx = parsePages(a.pages, n);
        const m = a.mm * MM;
        for (const i of idx) {
          const p = src.getPage(i);
          const { width, height } = p.getSize();
          p.setSize(width + 2 * m, height + 2 * m);
          p.translateContent(m, m);
        }
        return done(src, single('margins'), `Added ${a.mm} mm margins to pages ${describePages(idx)}`);
      }
      case 'nup': {
        const idx = parsePages(a.pages, n);
        const k = a.per_sheet;
        const grid: Record<number, [number, number]> = { 2: [2, 1], 4: [2, 2], 6: [3, 2], 8: [4, 2], 9: [3, 3], 16: [4, 4] };
        let [cols, rows] = grid[k]!;
        const v0 = visualSize(src.getPage(idx[0]!));
        const portraitSrc = v0.h >= v0.w;
        // Landscape sheets for 2/6/8-up of portrait pages; portrait sheets for 4/9/16-up.
        const landscape = a.landscape ?? (portraitSrc ? [2, 6, 8].includes(k) : ![2, 6, 8].includes(k));
        if (!portraitSrc && [2, 6, 8].includes(k)) [cols, rows] = [rows, cols];
        const [W, H] = paperSize(a.paper, landscape);
        const out = await newDoc();
        const embedded = await out.embedPages(idx.map((i) => src.getPage(i)));
        const gap = 6 * MM, margin = 8 * MM;
        const cw = (W - 2 * margin - (cols - 1) * gap) / cols, ch = (H - 2 * margin - (rows - 1) * gap) / rows;
        for (let s = 0; s < idx.length; s += k) {
          const sheet = out.addPage([W, H]);
          for (let j = 0; j < k && s + j < idx.length; j++) {
            const srcPage = src.getPage(idx[s + j]!);
            const v = visualSize(srcPage);
            const sc = Math.min(cw / v.w, ch / v.h);
            const c = j % cols, r = Math.floor(j / cols);
            const x = margin + c * (cw + gap) + (cw - v.w * sc) / 2;
            const y = H - margin - (r + 1) * ch - r * gap + (ch - v.h * sc) / 2;
            await drawRotated(sheet, embedded[s + j]!, v.rot, x, y, sc);
          }
        }
        return done(out, single(`${k}up`), `Placed ${idx.length} pages ${k} per sheet on ${a.paper.toUpperCase()}${landscape ? ' landscape' : ''}`);
      }
      case 'booklet': {
        const idx = parsePages(a.pages, n);
        const total = Math.ceil(idx.length / 4) * 4;
        const v0 = visualSize(src.getPage(idx[0]!));
        const [W, H] = a.paper === 'a4' && !a.landscape ? [v0.w * 2, v0.h] : paperSize(a.paper, true);
        const out = await newDoc();
        const embedded = await out.embedPages(idx.map((i) => src.getPage(i)));
        const place = async (sheet: PDFPage, pos: number, slot: 0 | 1) => {
          if (pos >= idx.length) return; // blank padding page
          const v = visualSize(src.getPage(idx[pos]!));
          const half = W / 2;
          const sc = Math.min(half / v.w, H / v.h);
          await drawRotated(sheet, embedded[pos]!, v.rot, slot * half + (half - v.w * sc) / 2, (H - v.h * sc) / 2, sc);
        };
        for (let i = 0; i < total / 2; i += 2) {
          const front = out.addPage([W, H]);
          await place(front, total - 1 - i, 0); await place(front, i, 1);
          const back = out.addPage([W, H]);
          await place(back, i + 1, 0); await place(back, total - 2 - i, 1);
        }
        const blanks = total - idx.length;
        return done(out, single('booklet'), `Booklet of ${idx.length} pages on ${total / 4} sheet${total === 4 ? '' : 's'}${blanks ? ` (${blanks} blank page${blanks === 1 ? '' : 's'} added at the end)` : ''}. Print double-sided, flip on the short edge, fold in half`);
      }
      default:
        throw new Error(`Unknown op ${op as string}.`);
    }
  },
});

const plural = (n: number, w: string) => (n === 1 ? w : `${w}s`);
const fmtMm = (pt: number) => Math.round((pt / MM) * 10) / 10;

export const PDF_PAGE_TOOLS = [pdfPages];
