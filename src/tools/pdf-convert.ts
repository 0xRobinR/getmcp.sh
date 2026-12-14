import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { PDFDocument, PDFFont, PDFPage, PDFRawStream, PDFRef, RGB } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { deliver, expandPath, MAX_TEXT_BYTES, resolveInputPath, writeOutputFile } from '../lib/io.js';
import { getSharp, humanBytes, IMAGE_EXTS, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { describePages, fontFileArg, loadPdf, missingGlyphs, openPdfJs, PAPER, pagesArg, pageText, parsePages, pdfIn, pdfLib, readPdfBytes, renderPage, resolvePdfs, serializePdf, unicodeFont, writePdfBytes, type JsDoc, type TextItem } from '../lib/pdf.js';
import { components, filters, num, unpredict } from './pdf-compress.js';

const run = promisify(execFile);
const MM = 72 / 25.4;
type Lib = Awaited<ReturnType<typeof pdfLib>>;

/** A new folder next to `base` (or `base` itself if free): `<stem>-pages`, `-pages-2`, … */
function freshDir(base: string, overwrite: boolean): string {
  let d = base;
  if (!overwrite) for (let n = 2; existsSync(d); n++) d = `${base}-${n}`;
  mkdirSync(d, { recursive: true });
  return d;
}

// ---------------------------------------------------------------- text layout from pdf.js items

interface Line { text: string; size: number; y: number; x: number }

/** Join positioned text items into reading-order lines. */
function toLines(items: TextItem[]): Line[] {
  const its = items.filter((i) => i.str.trim() || i.str === ' ');
  its.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: TextItem[][] = [];
  for (const it of its) {
    const row = rows.find((r) => Math.abs(r[0]!.y - it.y) < Math.max(2, Math.min(r[0]!.h, it.h) * 0.45));
    if (row) row.push(it);
    else rows.push([it]);
  }
  rows.sort((a, b) => b[0]!.y - a[0]!.y);
  return rows.map((r) => {
    r.sort((a, b) => a.x - b.x);
    let text = '';
    let end: number | null = null;
    for (const it of r) {
      if (end !== null && it.x - end > it.h * 0.2 && !text.endsWith(' ') && !it.str.startsWith(' ')) text += it.x - end > it.h * 2.5 ? '   ' : ' ';
      text += it.str;
      end = it.x + it.w;
    }
    const size = r.reduce((s, it) => s + it.h * it.str.length, 0) / Math.max(1, r.reduce((s, it) => s + it.str.length, 0));
    return { text: text.replace(/\s+$/, ''), size, y: r[0]!.y, x: r[0]!.x };
  }).filter((l) => l.text.trim());
}

function linesToText(lines: Line[]): string {
  let out = '';
  let prev: Line | undefined;
  for (const l of lines) {
    if (prev) out += prev.y - l.y > Math.max(prev.size, l.size) * 1.9 ? '\n\n' : '\n';
    out += l.text;
    prev = l;
  }
  return out;
}

function linesToMarkdown(lines: Line[], body: number): string {
  const blocks: string[] = [];
  let para: string[] = [];
  let prev: Line | undefined;
  const flush = () => { if (para.length) blocks.push(para.join(' ').replace(/\s+/g, ' ').trim()); para = []; };
  for (const l of lines) {
    const t = l.text.trim();
    const level = l.size >= body * 1.6 ? 1 : l.size >= body * 1.3 ? 2 : l.size >= body * 1.12 && t.length < 90 ? 3 : 0;
    const gap = prev ? prev.y - l.y > Math.max(prev.size, l.size) * 1.9 || Math.abs(prev.x - l.x) > l.size * 1.5 || Math.abs(prev.size - l.size) > 0.6 : true;
    const bullet = /^([•●▪◦‣\-–*☐☑☒✓✔]|\d{1,3}[.)])\s+/.exec(t);
    if (level) { flush(); blocks.push(`${'#'.repeat(level)} ${t}`); }
    else if (bullet) { flush(); blocks.push(/^\d/.test(bullet[1]!) ? t : `- ${/[☐☑☒✓✔]/.test(bullet[1]!) ? (bullet[1] === '☐' ? '[ ] ' : '[x] ') : ''}${t.slice(bullet[0].length)}`); }
    else {
      if (gap) flush();
      // Join hyphenated line breaks.
      if (para.length && /[a-z]-$/.test(para[para.length - 1]!)) para[para.length - 1] = para[para.length - 1]!.slice(0, -1) + t;
      else para.push(t);
    }
    prev = l;
  }
  flush();
  // Consecutive list items without blank lines between them.
  return blocks.join('\n\n').replace(/^(- .*|\d+[.)] .*)\n\n(?=- |\d+[.)] )/gm, '$1\n');
}

function bodySize(all: Line[]): number {
  const counts = new Map<number, number>();
  for (const l of all) { const k = Math.round(l.size * 2) / 2; counts.set(k, (counts.get(k) ?? 0) + l.text.length); }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------------------------------------------------------------- pdf_to

export const pdfTo = defineTool({
  name: 'pdf_to',
  title: 'Convert a PDF to text, Markdown, HTML or images, or pull out its images',
  category: 'pdf',
  description:
    'text: the text in reading order (returned inline unless output_file is given). markdown: text with headings, paragraphs and lists rebuilt from font sizes. html: a simple web page of that. images: each page as PNG, JPG or WebP at a DPI you choose (into a folder). extract_images: save the photos and graphics embedded in the PDF at their original quality. Scanned pages have no text layer: use images, then OCR.',
  input: {
    ...pdfIn,
    to: z.enum(['text', 'markdown', 'html', 'images', 'extract_images']),
    pages: pagesArg,
    format: z.enum(['png', 'jpg', 'webp']).default('png').describe('For images.'),
    dpi: z.number().int().min(36).max(600).default(150).describe('For images.'),
    min_px: z.number().int().min(1).default(32).describe('extract_images: skip images smaller than this on both sides (icons, spacers).'),
    output_file: z.string().optional().describe('For text, markdown or html.'),
    output_dir: z.string().optional().describe('For images and extract_images. Default: a new folder next to the PDF.'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Documents/report.pdf', to: 'markdown', format: 'png', dpi: 150, min_px: 32, overwrite: false },
  selftest: () => ({ file: sample('sample.pdf'), to: 'markdown' }),
  async run(a) {
    const [path] = await resolvePdfs(a);
    if (!path || (a.files?.length ?? 0) > (a.file ? 0 : 1)) throw new Error('pdf_to works on one PDF at a time.');
    const stem = basename(path, extname(path));
    if (a.to === 'extract_images') return extractImages(path, a, stem);
    const js = await openPdfJs(readPdfBytes(path), a.password, basename(path));
    try {
      const idx = parsePages(a.pages, js.numPages);
      if (a.to === 'images') {
        const dir = a.output_dir ? freshDir(expandPath(a.output_dir), true) : freshDir(join(dirname(path), `${stem}-pages`), a.overwrite);
        const sharp = await getSharp();
        const pad = String(js.numPages).length;
        let total = 0;
        const files: string[] = [];
        for (const i of idx) {
          const { rgba, width, height } = await renderPage(js, i + 1, a.dpi);
          let img = sharp(rgba, { raw: { width, height, channels: 4 } }).removeAlpha().withMetadata({ density: a.dpi });
          img = a.format === 'jpg' ? img.jpeg({ quality: 90, mozjpeg: true }) : a.format === 'webp' ? img.webp({ quality: 90 }) : img.png({ compressionLevel: 8 });
          const buf = await img.toBuffer();
          const f = writeOutputFile(join(dir, `${stem}-${String(i + 1).padStart(pad, '0')}.${a.format}`), buf, a.overwrite);
          files.push(f);
          total += buf.length;
        }
        return { text: `Saved ${files.length} page image${files.length === 1 ? '' : 's'} (${a.format.toUpperCase()}, ${a.dpi} DPI, ${humanBytes(total)}) to ${dir}/\n${files.slice(0, 5).map((f) => `  ${basename(f)}`).join('\n')}${files.length > 5 ? `\n  … and ${files.length - 5} more` : ''}`, data: { output_dir: dir, files } };
      }
      const perPage: Line[][] = [];
      for (const i of idx) perPage.push(toLines((await pageText(js, i + 1)).items));
      const all = perPage.flat();
      const empty = idx.filter((_, k) => perPage[k]!.length === 0);
      const note = empty.length === idx.length
        ? 'This PDF has no text layer (it is probably scanned). Use to: "images" and an OCR tool.'
        : empty.length ? `Pages ${describePages(empty)} have no text (probably scanned).` : '';
      let out: string;
      if (a.to === 'text') out = perPage.map(linesToText).join('\n\n\f');
      else {
        const body = bodySize(all);
        const md = perPage.map((l) => linesToMarkdown(l, body)).filter(Boolean);
        if (a.to === 'markdown') out = md.join('\n\n---\n\n');
        else {
          const { marked } = await import('marked');
          const title = escapeHtml(stem);
          const sections = md.map((m, k) => `<section class="page" id="page-${idx[k]! + 1}">\n${marked.parse(m, { async: false }) as string}</section>`).join('\n');
          out = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n<style>body{font:16px/1.6 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1f2937}.page+.page{border-top:1px solid #e5e7eb;margin-top:2rem;padding-top:1rem}h1,h2,h3{line-height:1.25}</style>\n</head>\n<body>\n${sections}\n</body>\n</html>\n`;
          const target = a.output_file ?? outputPathFor(path, a, { suffix: '', ext: '.html', multi: false });
          const f = writeOutputFile(target, out, a.overwrite);
          return { text: `Converted ${idx.length} page${idx.length === 1 ? '' : 's'} to HTML → ${f} (${humanBytes(Buffer.byteLength(out))})${note ? `\n${note}` : ''}`, data: { output_file: f } };
        }
      }
      const words = out.split(/\s+/).filter(Boolean).length;
      return deliver(out, a, `${a.to === 'text' ? 'Text' : 'Markdown'} of ${idx.length === js.numPages ? 'all' : ''} ${idx.length} page${idx.length === 1 ? '' : 's'} (${words.toLocaleString('en-US')} words).${note ? ` ${note}` : ''}`.replace('  ', ' '));
    } finally {
      await js.loadingTask.destroy();
    }
  },
});

async function extractImages(path: string, a: { password?: string; pages?: string | number; min_px: number; output_dir?: string; overwrite: boolean }, stem: string) {
  const L = await pdfLib();
  const sharp = await getSharp();
  const doc = await loadPdf(path, a.password);
  const idx = parsePages(a.pages, doc.getPageCount());
  const seen = new Set<string>();
  const found: { ref: PDFRef; page: number }[] = [];
  const walk = (res: unknown, page: number, depth: number) => {
    if (!(res instanceof L.PDFDict) || depth > 8) return;
    const xo = res.lookup(L.PDFName.of('XObject'));
    if (!(xo instanceof L.PDFDict)) return;
    for (const [, v] of xo.entries()) {
      if (!(v instanceof L.PDFRef) || seen.has(v.toString())) continue;
      seen.add(v.toString());
      const s = doc.context.lookup(v);
      if (!(s instanceof L.PDFRawStream)) continue;
      const sub = s.dict.get(L.PDFName.of('Subtype'));
      if (sub === L.PDFName.of('Image')) found.push({ ref: v, page });
      else if (sub === L.PDFName.of('Form')) walk(s.dict.lookup(L.PDFName.of('Resources')), page, depth + 1);
    }
  };
  for (const i of idx) walk(doc.getPage(i).node.Resources(), i + 1, 0);
  const dir = a.output_dir ? freshDir(expandPath(a.output_dir), true) : undefined;
  let outDir = dir;
  const files: string[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  let n = 0;
  for (const { ref, page } of found) {
    const s = doc.context.lookup(ref) as PDFRawStream;
    const d = s.dict;
    const w = num(L, d, 'Width') ?? 0, h = num(L, d, 'Height') ?? 0;
    if (w < a.min_px && h < a.min_px) { skip('tiny'); continue; }
    if (d.lookup(L.PDFName.of('ImageMask')) === L.PDFBool.True) { skip('stencil masks'); continue; }
    const f = filters(L, d);
    const comps = components(L, d);
    let buf: Buffer | undefined;
    let ext = 'png';
    try {
      if (f.length === 1 && f[0] === 'DCTDecode' && comps !== 4) { buf = Buffer.from(s.contents); ext = 'jpg'; }
      else if (f.length === 1 && f[0] === 'DCTDecode') { buf = await sharp(Buffer.from(s.contents)).toColourspace('srgb').jpeg({ quality: 92 }).toBuffer(); ext = 'jpg'; }
      else if (f.length === 1 && f[0] === 'JPXDecode') { buf = Buffer.from(s.contents); ext = 'jp2'; }
      else if (f.length <= 1 && (f[0] === 'FlateDecode' || !f.length) && num(L, d, 'BitsPerComponent') === 8 && comps && comps !== 4) {
        let raw: Buffer = f.length ? inflateSync(Buffer.from(s.contents)) : Buffer.from(s.contents);
        const dp = d.lookup(L.PDFName.of('DecodeParms'));
        const pred = dp instanceof L.PDFDict ? num(L, dp, 'Predictor') ?? 1 : 1;
        if (pred >= 10) raw = unpredict(raw, w, comps);
        else if (pred !== 1) { skip('unsupported encoding'); continue; }
        let img = sharp(raw.subarray(0, w * h * comps), { raw: { width: w, height: h, channels: comps as 1 | 3 } });
        const sm = d.lookup(L.PDFName.of('SMask'));
        if (sm instanceof L.PDFRawStream && filters(L, sm.dict).join() === 'FlateDecode' && num(L, sm.dict, 'BitsPerComponent') === 8) {
          const mw = num(L, sm.dict, 'Width')!, mh = num(L, sm.dict, 'Height')!;
          const alpha = await sharp(inflateSync(Buffer.from(sm.contents)).subarray(0, mw * mh), { raw: { width: mw, height: mh, channels: 1 } }).resize(w, h).raw().toBuffer();
          img = sharp(await img.toColourspace('srgb').raw().toBuffer(), { raw: { width: w, height: h, channels: 3 } }).joinChannel(alpha, { raw: { width: w, height: h, channels: 1 } });
        }
        buf = await img.png({ compressionLevel: 8 }).toBuffer();
      } else { skip(f.includes('JBIG2Decode') || f.includes('CCITTFaxDecode') ? 'black-and-white scan encodings' : 'unsupported encoding'); continue; }
    } catch { skip('undecodable'); continue; }
    outDir ??= freshDir(join(dirname(path), `${stem}-images`), a.overwrite);
    n++;
    files.push(writeOutputFile(join(outDir, `${stem}-p${page}-${n}.${ext}`), buf, a.overwrite));
  }
  const sk = Object.entries(skipped).map(([k, c]) => `${c} ${k}`).join(', ');
  if (!files.length) return { text: `No images to extract${found.length ? ` (${found.length} found, skipped: ${sk})` : ' — the PDF has no embedded images on those pages'}.`, data: { files: [] } };
  return { text: `Extracted ${files.length} image${files.length === 1 ? '' : 's'} to ${outDir}/\n${files.slice(0, 8).map((f) => `  ${basename(f)}`).join('\n')}${files.length > 8 ? `\n  … and ${files.length - 8} more` : ''}${sk ? `\nSkipped: ${sk}.` : ''}`, data: { output_dir: outDir, files } };
}

// ---------------------------------------------------------------- pdf_from

const OFFICE_EXTS = ['.docx', '.doc', '.odt', '.rtf', '.pptx', '.ppt', '.odp', '.xlsx', '.xls', '.ods', '.csv'];
const TEXT_EXTS = ['.md', '.markdown', '.txt', '.text'];
const HTML_EXTS = ['.html', '.htm', '.xhtml', '.svg'];

export async function which(names: string[], extra: string[]): Promise<string | undefined> {
  for (const p of extra) if (p && existsSync(p)) return p;
  for (const n of names) {
    try {
      const { stdout } = await run(process.platform === 'win32' ? 'where' : 'which', [n]);
      const p = stdout.split(/\r?\n/)[0]?.trim();
      if (p) return p;
    } catch { /* not found */ }
  }
  return undefined;
}
const findChrome = () => which(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'msedge', 'chrome'], [
  process.env.GETMCP_CHROME ?? '', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]);
const findSoffice = () => which(['soffice', 'libreoffice'], [process.env.GETMCP_SOFFICE ?? '', '/Applications/LibreOffice.app/Contents/MacOS/soffice', 'C:\\Program Files\\LibreOffice\\program\\soffice.exe']);

async function htmlToPdf(target: string): Promise<Buffer> {
  const chrome = await findChrome();
  if (!chrome) throw new Error('HTML and web pages are converted with Chrome, Chromium or Edge, and none was found. Install one (or set GETMCP_CHROME to its path), or save the page as PDF from the browser.');
  const tmp = mkdtempSync(join(tmpdir(), 'getmcp-pdf-'));
  try {
    // Page size and margins come from the page's own CSS (@page), as when printing from the browser.
    const url = /^https?:\/\//i.test(target) ? target : pathToFileURL(target).href;
    const out = join(tmp, 'out.pdf');
    await run(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-extensions', '--hide-scrollbars', '--no-pdf-header-footer', '--run-all-compositor-stages-before-draw', '--virtual-time-budget=8000', `--user-data-dir=${join(tmp, 'profile')}`, `--print-to-pdf=${out}`, url], { timeout: 90_000 });
    if (!existsSync(out)) throw new Error(`Chrome did not produce a PDF for ${target}.`);
    return readFileSync(out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function officeToPdf(file: string): Promise<Buffer> {
  const soffice = await findSoffice();
  if (!soffice) throw new Error(`${basename(file)}: Word, PowerPoint, Excel and OpenDocument files are converted with LibreOffice, which was not found. Install it (https://www.libreoffice.org, or set GETMCP_SOFFICE to soffice's path), or export to PDF from the app that made the file.`);
  const tmp = mkdtempSync(join(tmpdir(), 'getmcp-office-'));
  try {
    await run(soffice, [`-env:UserInstallation=${pathToFileURL(join(tmp, 'profile')).href}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', tmp, file], { timeout: 180_000 });
    const out = join(tmp, `${basename(file, extname(file))}.pdf`);
    if (!existsSync(out)) throw new Error(`LibreOffice could not convert ${basename(file)}.`);
    return readFileSync(out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function pageSize(paper: string, landscape: boolean): [number, number] {
  const p = PAPER[paper];
  if (!p) throw new Error(`Unknown page size "${paper}". Use ${Object.keys(PAPER).join(', ')} or fit.`);
  return landscape ? [p[1], p[0]] : [p[0], p[1]];
}

async function imageToPdf(doc: PDFDocument, file: string, o: { paper: string; orientation: string; marginMm: number }) {
  const sharp = await getSharp();
  const meta = await sharp(file).metadata();
  const ext = extname(file).toLowerCase();
  let buf: Buffer;
  let jpg = false;
  if ((ext === '.jpg' || ext === '.jpeg') && (meta.orientation ?? 1) === 1 && meta.space !== 'cmyk') { buf = readFileSync(file); jpg = true; }
  else if (ext === '.png' && (meta.orientation ?? 1) === 1) buf = readFileSync(file);
  else if (meta.hasAlpha || ext === '.png' || ext === '.gif' || ext === '.svg') buf = await sharp(file, { density: 300 }).rotate().png().toBuffer();
  else { buf = await sharp(file).rotate().toColourspace('srgb').jpeg({ quality: 92 }).toBuffer(); jpg = true; }
  const img = jpg ? await doc.embedJpg(buf) : await doc.embedPng(buf);
  // Image size at its own DPI (default 96 when unknown) for "fit" pages.
  const dpi = meta.density && meta.density > 30 ? meta.density : 96;
  const iw = (img.width * 72) / dpi, ih = (img.height * 72) / dpi;
  const m = o.marginMm * MM;
  if (o.paper === 'fit') {
    const p = doc.addPage([iw + 2 * m, ih + 2 * m]);
    p.drawImage(img, { x: m, y: m, width: iw, height: ih });
    return;
  }
  const land = o.orientation === 'landscape' || (o.orientation === 'auto' && img.width > img.height);
  const [W, H] = pageSize(o.paper, land);
  const scale = Math.min((W - 2 * m) / iw, (H - 2 * m) / ih);
  const p = doc.addPage([W, H]);
  p.drawImage(img, { x: (W - iw * scale) / 2, y: (H - ih * scale) / 2, width: iw * scale, height: ih * scale });
}

// ------------------------- Markdown → PDF with our own simple layout

interface Run { text: string; style: 'r' | 'b' | 'm'; link?: boolean }
interface Fonts { r: PDFFont; b: PDFFont; m: PDFFont }

class Layout {
  page!: PDFPage;
  y = 0;
  constructor(private doc: PDFDocument, private f: Fonts, private W: number, private H: number, private m: number, private base: number, private color: { text: RGB; muted: RGB; link: RGB; rule: RGB; code: RGB }) { this.newPage(); }
  get width() { return this.W - 2 * this.m; }
  newPage() { this.page = this.doc.addPage([this.W, this.H]); this.y = this.H - this.m; }
  ensure(h: number) { if (this.y - h < this.m) this.newPage(); }
  gap(h: number) { this.y -= h; if (this.y < this.m) this.newPage(); }
  /** Word-wrap runs into lines within `width`, starting at x offset `indent`. */
  wrap(runs: Run[], size: number, width: number, pre = false): Run[][] {
    if (pre) {
      // Code: keep every space and line break; cut over-long lines by characters.
      const out: Run[][] = [];
      for (const r of runs) for (const raw of r.text.replace(/\t/g, '    ').split('\n')) {
        let chunk = '';
        for (const ch of raw) {
          if (chunk && this.f[r.style].widthOfTextAtSize(chunk + ch, size) > width) { out.push([{ ...r, text: chunk }]); chunk = ''; }
          chunk += ch;
        }
        out.push([{ ...r, text: chunk }]);
      }
      return out;
    }
    const words: Run[] = [];
    for (const r of runs) for (const part of r.text.split(/(\n|[^\S\n]+)/)) if (part) words.push({ ...r, text: part });
    const lines: Run[][] = [[]];
    let w = 0;
    for (const word of words) {
      if (word.text === '\n') { lines.push([]); w = 0; continue; }
      const isSpace = /^\s+$/.test(word.text);
      const ww = this.f[word.style].widthOfTextAtSize(isSpace ? ' ' : word.text, size);
      if (!isSpace && w + ww > width && lines[lines.length - 1]!.length) {
        const cur = lines[lines.length - 1]!;
        while (cur.length && /^\s+$/.test(cur[cur.length - 1]!.text)) cur.pop();
        lines.push([]); w = 0;
      }
      if (isSpace && w === 0) continue;
      // A single word longer than the line: break it by characters.
      if (!isSpace && ww > width) {
        let chunk = '';
        for (const ch of word.text) {
          if (this.f[word.style].widthOfTextAtSize(chunk + ch, size) + w > width && chunk) { lines[lines.length - 1]!.push({ ...word, text: chunk }); lines.push([]); w = 0; chunk = ''; }
          chunk += ch;
        }
        lines[lines.length - 1]!.push({ ...word, text: chunk });
        w += this.f[word.style].widthOfTextAtSize(chunk, size);
        continue;
      }
      lines[lines.length - 1]!.push({ ...word, text: isSpace ? ' ' : word.text });
      w += ww;
    }
    return lines.filter((l, i) => l.length || i < lines.length - 1);
  }
  paragraph(runs: Run[], o: { size?: number; indent?: number; lead?: number; color?: RGB; prefix?: string; bg?: RGB; pre?: boolean } = {}) {
    const size = o.size ?? this.base;
    const lh = size * (o.lead ?? 1.45);
    const indent = o.indent ?? 0;
    const lines = this.wrap(runs, size, this.width - indent - (o.bg ? 12 : 0), o.pre);
    if (!lines.length && o.prefix) lines.push([]);
    lines.forEach((line, i) => {
      this.ensure(lh);
      if (o.bg) this.page.drawRectangle({ x: this.m + indent, y: this.y - lh, width: this.width - indent, height: lh, color: o.bg });
      let x = this.m + indent + (o.bg ? 6 : 0);
      const base = this.y - size * 1.05;
      if (i === 0 && o.prefix) this.page.drawText(o.prefix, { x: x - this.f.r.widthOfTextAtSize(o.prefix, size) - 5, y: base, size, font: this.f.r, color: o.color ?? this.color.text });
      for (const r of line) {
        const font = this.f[r.style];
        const s = r.style === 'm' && !o.bg ? size * 0.92 : size;
        this.page.drawText(r.text, { x, y: base, size: s, font, color: r.link ? this.color.link : r.style === 'm' && !o.bg ? this.color.code : o.color ?? this.color.text });
        x += font.widthOfTextAtSize(r.text, s);
      }
      this.y -= lh;
    });
  }
  rule() { this.ensure(10); this.page.drawLine({ start: { x: this.m, y: this.y - 5 }, end: { x: this.W - this.m, y: this.y - 5 }, thickness: 0.7, color: this.color.rule }); this.y -= 12; }
  table(header: Run[][], rows: Run[][][]) {
    const cols = Math.max(header.length, ...rows.map((r) => r.length));
    if (!cols) return;
    const size = this.base * 0.92, pad = 4, lh = size * 1.35;
    const cw = this.width / cols;
    const drawRow = (cells: Run[][], bold: boolean) => {
      const wrapped = Array.from({ length: cols }, (_, c) => this.wrap((cells[c] ?? []).map((r) => (bold ? { ...r, style: 'b' as const } : r)), size, cw - 2 * pad));
      const h = Math.max(...wrapped.map((w) => w.length), 1) * lh + 2 * pad;
      this.ensure(h);
      if (bold) this.page.drawRectangle({ x: this.m, y: this.y - h, width: this.width, height: h, color: this.color.rule, opacity: 0.35 });
      wrapped.forEach((lines, c) => lines.forEach((line, i) => {
        let x = this.m + c * cw + pad;
        for (const r of line) { this.page.drawText(r.text, { x, y: this.y - pad - size - i * lh, size, font: this.f[r.style], color: this.color.text }); x += this.f[r.style].widthOfTextAtSize(r.text, size); }
      }));
      this.page.drawLine({ start: { x: this.m, y: this.y - h }, end: { x: this.W - this.m, y: this.y - h }, thickness: 0.5, color: this.color.rule });
      this.y -= h;
    };
    drawRow(header, true);
    for (const r of rows) drawRow(r, false);
    this.y -= this.base * 0.6;
  }
}

/** Inline Markdown tokens → styled runs. */
function inlineRuns(tokens: unknown[] | undefined, style: Run['style'] = 'r', link = false): Run[] {
  const out: Run[] = [];
  for (const t of (tokens ?? []) as { type: string; text?: string; raw?: string; tokens?: unknown[]; href?: string }[]) {
    switch (t.type) {
      case 'strong': out.push(...inlineRuns(t.tokens, style === 'm' ? 'm' : 'b', link)); break;
      case 'em': case 'del': out.push(...inlineRuns(t.tokens, style, link)); break;
      case 'codespan': out.push({ text: decode(t.text ?? ''), style: 'm', link }); break;
      case 'link': {
        const inner = inlineRuns(t.tokens, style, true);
        out.push(...inner);
        const txt = inner.map((r) => r.text).join('');
        if (t.href && t.href !== txt && !t.href.startsWith('#') && !t.href.startsWith('mailto:')) out.push({ text: ` (${t.href})`, style, link: false });
        break;
      }
      case 'image': out.push({ text: `[image: ${t.text || t.href}]`, style, link }); break;
      case 'br': out.push({ text: '\n', style }); break;
      case 'html': break;
      default: if (t.tokens) out.push(...inlineRuns(t.tokens, style, link)); else out.push({ text: decode(t.text ?? t.raw ?? ''), style, link });
    }
  }
  return out;
}
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]!);

/** Emoji and pictographs the bundled font lacks, mapped to symbols it has. */
const SYMBOLS: Record<string, string> = {
  '✅': '✔', '✔️': '✔', '☑️': '☑', '❌': '✘', '❎': '✘', '✖️': '✖', '⚠️': '⚠', '⚠': '⚠', '❗': '!', '❓': '?', '⭐': '★', '🌟': '★', '➡️': '→', '⬅️': '←', '⬆️': '↑', '⬇️': '↓',
  '🔴': '●', '🟠': '●', '🟡': '●', '🟢': '●', '🔵': '●', '🟣': '●', '⚫': '●', '⚪': '○', '👉': '→', '👍': '✔', '👎': '✘', '📌': '•', '🚀': '»', '💡': '•', '🔥': '•', '✨': '✦', '🎉': '✦',
};

/**
 * Make text printable with the chosen font: swap common emoji for symbols the font has and drop
 * a few stray characters. If much of the text is not covered (another script), stop with advice.
 */
async function fitToFont(md: string, fontFile?: string): Promise<{ text: string; dropped: string[] }> {
  let text = md;
  if (!fontFile) for (const [k, v] of Object.entries(SYMBOLS)) text = text.split(k).join(v);
  text = text.replace(/[\u{FE0E}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, '');
  const missing = await missingGlyphs(text, 'regular', fontFile);
  if (!missing.length) return { text, dropped: [] };
  const set = new Set(missing);
  const chars = [...text].filter((c) => !/\s/.test(c));
  const share = chars.filter((c) => set.has(c)).length / Math.max(1, chars.length);
  if (share > 0.02 || missing.length > 20) await unicodeFont(await (await pdfLib()).PDFDocument.create(), 'regular', { text, fontFile }); // throws with advice
  return { text: [...text].map((c) => (set.has(c) ? '' : c)).join(''), dropped: missing };
}

async function markdownToPdf(L: Lib, doc: PDFDocument, source: string, o: { paper: string; landscape: boolean; marginMm: number; size: number; fontFile?: string; title?: string }): Promise<string[]> {
  const { marked } = await import('marked');
  const { text: md, dropped } = await fitToFont(source, o.fontFile);
  const tokens = marked.lexer(md);
  const f: Fonts = {
    r: await unicodeFont(doc, 'regular', { text: md, fontFile: o.fontFile }),
    b: await unicodeFont(doc, 'bold', { text: md, fontFile: o.fontFile }),
    m: await unicodeFont(doc, 'mono', { text: md }).catch(() => unicodeFont(doc, 'regular', { text: md, fontFile: o.fontFile })),
  };
  const [W, H] = pageSize(o.paper, o.landscape);
  const lay = new Layout(doc, f, W, H, o.marginMm * MM, o.size, { text: L.rgb(0.12, 0.13, 0.15), muted: L.rgb(0.42, 0.45, 0.5), link: L.rgb(0.15, 0.39, 0.92), rule: L.rgb(0.82, 0.84, 0.87), code: L.rgb(0.6, 0.15, 0.2) });
  const block = (toks: unknown[], indent: number, quote: boolean) => {
    for (const t of toks as { type: string; depth?: number; text?: string; tokens?: unknown[]; items?: { tokens: unknown[]; task?: boolean; checked?: boolean }[]; ordered?: boolean; start?: number | ''; header?: { tokens: unknown[] }[]; rows?: { tokens: unknown[] }[][] }[]) {
      const color = quote ? lay['color'].muted : undefined;
      switch (t.type) {
        case 'heading': {
          const sz = o.size * ([0, 2, 1.6, 1.3, 1.15, 1.05, 1][t.depth ?? 1] ?? 1);
          lay.gap(lay.y < H - o.marginMm * MM - 1 ? sz * 0.6 : 0);
          lay.ensure(sz * 3);
          lay.paragraph(inlineRuns(t.tokens, 'b'), { size: sz, indent, lead: 1.25, color });
          if ((t.depth ?? 1) <= 2) lay.rule(); else lay.gap(sz * 0.2);
          break;
        }
        case 'paragraph': lay.paragraph(inlineRuns(t.tokens), { indent, color }); lay.gap(o.size * 0.55); break;
        case 'text': lay.paragraph(inlineRuns(t.tokens ?? [{ type: 'text', text: t.text }]), { indent, color }); break;
        case 'code': lay.paragraph([{ text: t.text ?? '', style: 'm' }], { size: o.size * 0.85, indent, lead: 1.35, bg: L.rgb(0.95, 0.96, 0.97), pre: true }); lay.gap(o.size * 0.6); break;
        case 'blockquote': block(t.tokens ?? [], indent + 14, true); break;
        case 'hr': lay.rule(); break;
        case 'list': {
          let n = typeof t.start === 'number' ? t.start : 1;
          for (const item of t.items ?? []) {
            const prefix = item.task ? (item.checked ? '☑' : '☐') : t.ordered ? `${n++}.` : '•';
            const [first, ...rest] = (item.tokens as { type: string; tokens?: unknown[]; text?: string }[]).filter((x) => x.type !== 'checkbox');
            if (first && (first.type === 'text' || first.type === 'paragraph')) lay.paragraph(inlineRuns(first.tokens ?? [{ type: 'text', text: first.text }]), { indent: indent + 18, prefix, color });
            else { lay.paragraph([{ text: '', style: 'r' }], { indent: indent + 18, prefix }); if (first) block([first], indent + 18, quote); }
            block(rest, indent + 18, quote);
          }
          lay.gap(o.size * 0.4);
          break;
        }
        case 'table': lay.table((t.header ?? []).map((c) => inlineRuns(c.tokens)), (t.rows ?? []).map((r) => r.map((c) => inlineRuns(c.tokens)))); break;
        case 'html': { const txt = (t.text ?? '').replace(/<[^>]+>/g, '').trim(); if (txt) lay.paragraph([{ text: decode(txt), style: 'r' }], { indent, color }); break; }
        case 'space': break;
        default: if (t.text) lay.paragraph([{ text: t.text, style: 'r' }], { indent, color });
      }
    }
  };
  block(tokens, 0, false);
  if (o.title) doc.setTitle(o.title);
  return dropped;
}

export const pdfFrom = defineTool({
  name: 'pdf_from',
  title: 'Make a PDF from images, Markdown/text, HTML, a web page or Office files',
  category: 'pdf',
  description:
    'Combine any mix of inputs into one PDF, in order. Images (JPG, PNG, WebP, HEIC, TIFF, SVG…) become pages sized to the image or placed on A4/Letter. Markdown or plain text (files, or `text`) is typeset with headings, lists, code, quotes and tables, with full Unicode. HTML files and URLs are printed with Chrome/Edge if installed; Word, PowerPoint, Excel and OpenDocument files are converted with LibreOffice if installed.',
  input: {
    files: z.array(z.string()).optional().describe('Input files, in page order (globs allowed).'),
    file: z.string().optional().describe('A single input file.'),
    text: z.string().optional().describe('Markdown or plain text to typeset instead of a file.'),
    url: z.string().optional().describe('A web page to print (needs Chrome, Chromium or Edge).'),
    page_size: z.string().default('a4').describe('a4, letter, legal, a3, a5… For images also "fit" (page = image size).'),
    orientation: z.enum(['auto', 'portrait', 'landscape']).default('auto'),
    margin: z.number().min(0).max(100).optional().describe('Margin in mm (default 18 for text, 0 for fit images, 10 for images on paper).'),
    font_size: z.number().min(6).max(30).default(11).describe('Body text size for Markdown/text.'),
    font_file: fontFileArg,
    title: z.string().optional().describe('Document title (metadata).'),
    output_file: z.string().optional(),
    overwrite: z.boolean().default(false),
  },
  example: { files: ['~/Pictures/scan-1.jpg', '~/Pictures/scan-2.jpg'], page_size: 'a4', orientation: 'auto', font_size: 11, overwrite: false },
  selftest: (dir) => ({ files: [sample('photo.jpg'), sample('logo.png')], page_size: 'a4', output_file: `${dir}/from.pdf`, overwrite: true }),
  async run(a) {
    const L = await pdfLib();
    const { glob } = await import('tinyglobby');
    const inputs: string[] = [];
    for (const spec of [...(a.file ? [a.file] : []), ...(a.files ?? [])]) {
      const full = expandPath(spec);
      if (/[*?[\]{}]/.test(spec)) {
        const m = (await glob(full.replace(/\\/g, '/'), { onlyFiles: true, absolute: true, caseSensitiveMatch: false })).sort((x: string, y: string) => x.localeCompare(y, undefined, { numeric: true }));
        if (!m.length) throw new Error(`No files match ${spec}.`);
        inputs.push(...m);
      } else inputs.push(resolveInputPath(spec));
    }
    if (!inputs.length && a.text === undefined && !a.url) throw new Error('Give files, file, text or url.');
    if (inputs.length > 500) throw new Error(`${inputs.length} files is too many (limit 500).`);
    const out = await L.PDFDocument.create();
    const kinds = new Map<string, number>();
    const count = (k: string) => kinds.set(k, (kinds.get(k) ?? 0) + 1);
    const landscape = a.orientation === 'landscape';
    const dropped: string[] = [];
    const textOpts = (title?: string) => ({ paper: a.page_size === 'fit' ? 'a4' : a.page_size, landscape, marginMm: a.margin ?? 18, size: a.font_size, fontFile: a.font_file, title });
    const append = async (bytes: Uint8Array) => {
      const src = await L.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
    };
    for (const f of inputs) {
      const ext = extname(f).toLowerCase();
      if (ext === '.pdf') { await append(readPdfBytes(f)); count('PDF'); }
      else if (HTML_EXTS.includes(ext) && ext !== '.svg') { await append(await htmlToPdf(f)); count('HTML'); }
      else if (IMAGE_EXTS.includes(ext)) { await imageToPdf(out, f, { paper: a.page_size, orientation: a.orientation, marginMm: a.margin ?? (a.page_size === 'fit' ? 0 : 10) }); count('image'); }
      else if (OFFICE_EXTS.includes(ext)) { await append(await officeToPdf(f)); count(ext.slice(1).toUpperCase()); }
      else if (TEXT_EXTS.includes(ext) || statSync(f).size < MAX_TEXT_BYTES) {
        const raw = readFileSync(f, 'utf8');
        if (raw.includes('\u0000')) throw new Error(`${basename(f)} is not a format pdf_from can convert. Supported: images, Markdown/text, HTML, PDF, and Office files (with LibreOffice).`);
        const md = ext === '.txt' || ext === '.text' ? raw.replace(/^( {4}|\t)/gm, '\u00a0\u00a0\u00a0\u00a0').replace(/([^\n])\n(?!\n)/g, '$1  \n').replace(/^([#>*+-]|\d+\.)/gm, '\\$1') : raw;
        const d = await L.PDFDocument.create();
        dropped.push(...(await markdownToPdf(L, d, md, textOpts())));
        await append(await d.save());
        count(ext === '.md' || ext === '.markdown' ? 'Markdown' : 'text');
      } else throw new Error(`${basename(f)} is too large to typeset.`);
    }
    if (a.text !== undefined) {
      const d = await L.PDFDocument.create();
      dropped.push(...(await markdownToPdf(L, d, a.text, textOpts())));
      await append(await d.save());
      count('text');
    }
    if (a.url) {
      if (!/^https?:\/\//i.test(a.url)) throw new Error('url must start with http:// or https://.');
      await append(await htmlToPdf(a.url));
      count('web page');
    }
    if (a.title) out.setTitle(a.title);
    out.setProducer('getmcp (getmcp.sh)');
    out.setCreationDate(new Date());
    const first = inputs[0];
    const target = a.output_file
      ? expandPath(a.output_file)
      : first ? outputPathFor(first, { overwrite: a.overwrite }, { suffix: '', ext: '.pdf', multi: false })
      : outputPathFor(join(process.cwd(), a.url ? 'web-page.pdf' : 'document.pdf'), { overwrite: a.overwrite }, { suffix: '', ext: '.pdf', multi: false });
    const r = writePdfBytes(await serializePdf(out), extname(target) ? target : `${target}.pdf`, a.overwrite);
    const what = [...kinds.entries()].map(([k, n]) => `${n} ${k}${n === 1 || /[A-Z]{3}$/.test(k) ? '' : 's'}`).join(', ');
    return { text: `Made a ${out.getPageCount()}-page PDF from ${what} → ${r.out} (${humanBytes(r.bytes)})${dropped.length ? `\nLeft out characters the font has no glyphs for: ${[...new Set(dropped)].join(' ')}. Pass font_file (a .ttf/.otf that has them) to keep them.` : ''}`, data: { output_file: r.out, pages: out.getPageCount() } };
  },
});

// ---------------------------------------------------------------- pdf_compare

export const pdfCompare = defineTool({
  name: 'pdf_compare',
  title: 'Compare two PDFs: text changes and visual differences per page',
  category: 'pdf',
  description:
    'Shows what changed between two versions of a PDF: words added and removed on each page, pages added or removed, and (visual) how much of each page looks different, with highlighted difference images. Good for contract revisions and design proofs.',
  input: {
    file_a: z.string().describe('The original PDF.'),
    file_b: z.string().describe('The changed PDF.'),
    password_a: z.string().optional(), password_b: z.string().optional(),
    mode: z.enum(['text', 'visual', 'both']).default('both'),
    dpi: z.number().int().min(36).max(200).default(72).describe('Resolution for the visual comparison.'),
    max_changes: z.number().int().min(1).max(500).default(40).describe('How many text changes to list.'),
    output_dir: z.string().optional().describe('Where to write highlighted difference images. Default: no images.'),
    overwrite: z.boolean().default(false),
  },
  example: { file_a: '~/Documents/contract-v1.pdf', file_b: '~/Documents/contract-v2.pdf', mode: 'both', dpi: 72, max_changes: 40, overwrite: false },
  selftest: () => ({ file_a: sample('sample.pdf'), file_b: sample('form.pdf'), mode: 'both' }),
  async run(a) {
    const pa = resolveInputPath(a.file_a), pb = resolveInputPath(a.file_b);
    const A = await openPdfJs(readPdfBytes(pa), a.password_a, basename(pa));
    const B = await openPdfJs(readPdfBytes(pb), a.password_b, basename(pb));
    try {
      const n = Math.max(A.numPages, B.numPages);
      const lines: string[] = [];
      const changedPages: number[] = [];
      let listed = 0, totalChanges = 0, added = 0, removed = 0;
      const pageInfo: { page: number; text_changes: number; visual_diff_pct?: number; image?: string }[] = [];
      const { diffWords } = await import('diff');
      const sharp = await getSharp();
      const dir = a.output_dir ? freshDir(expandPath(a.output_dir), true) : undefined;
      for (let p = 1; p <= n; p++) {
        if (p > A.numPages) { lines.push(`Page ${p}: added in ${basename(pb)}.`); changedPages.push(p); continue; }
        if (p > B.numPages) { lines.push(`Page ${p}: removed (only in ${basename(pa)}).`); changedPages.push(p); continue; }
        const info: (typeof pageInfo)[number] = { page: p, text_changes: 0 };
        const notes: string[] = [];
        if (a.mode !== 'visual') {
          const ta = await textFor(A, p), tb = await textFor(B, p);
          if (ta !== tb) {
            const parts = diffWords(ta, tb);
            for (const d of parts) {
              if (!d.added && !d.removed) continue;
              const v = d.value.trim();
              if (!v) continue;
              info.text_changes++;
              totalChanges++;
              if (d.added) added++; else removed++;
              if (listed < a.max_changes) { notes.push(`  ${d.added ? '+' : '−'} "${v.length > 120 ? v.slice(0, 117) + '…' : v}"`); listed++; }
            }
          }
        }
        if (a.mode !== 'text') {
          const ra = await renderPage(A, p, a.dpi), rb = await renderPage(B, p, a.dpi);
          const w = Math.max(ra.width, rb.width), h = Math.max(ra.height, rb.height);
          const fitA = ra.width === w && ra.height === h ? ra.rgba : await sharp(ra.rgba, { raw: { width: ra.width, height: ra.height, channels: 4 } }).extend({ right: w - ra.width, bottom: h - ra.height, background: '#ffffff' }).raw().toBuffer();
          const fitB = rb.width === w && rb.height === h ? rb.rgba : await sharp(rb.rgba, { raw: { width: rb.width, height: rb.height, channels: 4 } }).extend({ right: w - rb.width, bottom: h - rb.height, background: '#ffffff' }).raw().toBuffer();
          let diff = 0;
          const vis = Buffer.alloc(w * h * 3);
          for (let i = 0, j = 0; i < w * h * 4; i += 4, j += 3) {
            const dd = Math.max(Math.abs(fitA[i]! - fitB[i]!), Math.abs(fitA[i + 1]! - fitB[i + 1]!), Math.abs(fitA[i + 2]! - fitB[i + 2]!));
            const g = Math.round(0.299 * fitB[i]! + 0.587 * fitB[i + 1]! + 0.114 * fitB[i + 2]!);
            const faint = 255 - Math.round((255 - g) * 0.35);
            if (dd > 16) { diff++; vis[j] = 230; vis[j + 1] = 30; vis[j + 2] = 40; }
            else { vis[j] = faint; vis[j + 1] = faint; vis[j + 2] = faint; }
          }
          const pct = (diff / (w * h)) * 100;
          info.visual_diff_pct = Math.round(pct * 100) / 100;
          if (ra.width !== rb.width || ra.height !== rb.height) notes.unshift('  page size differs');
          if (pct >= 0.01) {
            notes.unshift(`  ${pct < 0.1 ? '<0.1' : pct.toFixed(1)}% of the page looks different`);
            if (dir) {
              const f = writeOutputFile(join(dir, `diff-page-${p}.png`), await sharp(vis, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer(), a.overwrite);
              info.image = f;
            }
          }
        }
        pageInfo.push(info);
        if (info.text_changes || (info.visual_diff_pct ?? 0) >= 0.01) {
          changedPages.push(p);
          lines.push(`Page ${p}:${info.text_changes ? ` ${info.text_changes} text change${info.text_changes === 1 ? '' : 's'}` : ''}`);
          lines.push(...notes);
        }
      }
      const head = changedPages.length
        ? `${basename(pa)} (${A.numPages} pages) vs ${basename(pb)} (${B.numPages} pages): ${changedPages.length} page${changedPages.length === 1 ? '' : 's'} differ (${describePages(changedPages.map((x) => x - 1))}).${a.mode !== 'visual' ? ` Text: ${added} addition${added === 1 ? '' : 's'}, ${removed} removal${removed === 1 ? '' : 's'}.` : ''}`
        : `${basename(pa)} and ${basename(pb)} look the same${a.mode === 'text' ? ' (text only)' : ''}: ${n} page${n === 1 ? '' : 's'}, no differences found.`;
      const more = totalChanges > listed ? `\n… ${totalChanges - listed} more text changes (raise max_changes to see them).` : '';
      const imgs = pageInfo.filter((p) => p.image).length;
      return { text: `${head}\n${lines.join('\n')}${more}${imgs ? `\nDifference images (changes in red) → ${dir}/` : a.mode !== 'text' && changedPages.length && !dir ? '\nPass output_dir to get images with the differences highlighted.' : ''}`.trim(), data: { changed_pages: changedPages, pages: pageInfo } };
    } finally {
      await A.loadingTask.destroy();
      await B.loadingTask.destroy();
    }
  },
});

async function textFor(js: JsDoc, p: number): Promise<string> {
  return linesToText(toLines((await pageText(js, p)).items)).replace(/\s+/g, ' ').trim();
}

export const PDF_CONVERT_TOOLS = [pdfTo, pdfFrom, pdfCompare];
