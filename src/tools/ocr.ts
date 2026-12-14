import { statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { MAX_INLINE_CHARS, expandPath, resolveInputPath, writeOutputFile } from '../lib/io.js';
import { IMAGE_EXTS, getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { type JsDoc, loadPdf, openPdfJs, pageText, parsePages, pdfLib, readPdfBytes, renderPage, savePdf } from '../lib/pdf.js';
import { addNote } from '../lib/run-context.js';
import { sample } from '../lib/paths.js';
import { OCR_LANGUAGES, ocrStatus, ensureOcr, langName, recognize, type OcrWord } from '../lib/ocr-engine.js';

const LAYOUT = { auto: 3, block: 6, line: 7, sparse: 11 } as const;
const MAX_PAGES = 300;

/** Inputs in order: images and PDFs, globs allowed. */
async function resolveInputs(a: { file?: string; files?: string[] }): Promise<string[]> {
  const specs = [...(a.file ? [a.file] : []), ...(a.files ?? [])];
  if (!specs.length) throw new Error('Give `file` (an image or PDF) or `files` (paths or globs).');
  const ok = [...IMAGE_EXTS, '.pdf'];
  const out: string[] = [];
  for (const spec of specs) {
    if (/[*?[\]{}]/.test(spec)) {
      const { glob } = await import('tinyglobby');
      const hits = (await glob(expandPath(spec).replace(/\\/g, '/'), { absolute: true, onlyFiles: true, caseSensitiveMatch: false }))
        .filter((h) => ok.includes(extname(h).toLowerCase()))
        .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
      if (!hits.length) throw new Error(`No images or PDFs match ${spec}.`);
      out.push(...hits);
    } else {
      const p = resolveInputPath(spec);
      if (!ok.includes(extname(p).toLowerCase())) throw new Error(`${p}: OCR reads images (${IMAGE_EXTS.join(' ')}) and PDFs.`);
      out.push(p);
    }
  }
  if (out.length > 500) throw new Error(`That is ${out.length} files; the limit is 500 per call.`);
  return out;
}

/** Image bytes ready for Tesseract: upright, grey, and enlarged when small. (Contrast stretching amplifies JPEG noise, so none.) */
async function prepare(input: string | { rgba: Buffer; width: number; height: number }): Promise<{ png: Buffer; width: number; height: number; scale: number; density?: number }> {
  const sharp = await getSharp();
  let img = typeof input === 'string' ? sharp(input, { limitInputPixels: 200_000_000 }).rotate() : sharp(input.rgba, { raw: { width: input.width, height: input.height, channels: 4 } });
  const meta = await img.clone().metadata();
  const w = typeof input === 'string' ? (meta.autoOrient?.width ?? meta.width ?? 0) : input.width;
  const h = typeof input === 'string' ? (meta.autoOrient?.height ?? meta.height ?? 0) : input.height;
  img = img.flatten({ background: '#ffffff' }).greyscale();
  const scale = Math.min(w, h) < 900 ? 2 : 1;
  if (scale > 1) img = img.resize({ width: w * scale, height: h * scale, kernel: 'lanczos3' });
  const { data, info } = await img.png().toBuffer({ resolveWithObject: true });
  const density = typeof input === 'string' && meta.density && meta.density >= 70 ? meta.density : undefined;
  return { png: data, width: info.width, height: info.height, scale, density };
}

interface PageResult { label: string; text: string; confidence: number; words: OcrWord[]; skipped?: boolean }

async function hasText(js: JsDoc, pg: number): Promise<string | undefined> {
  const t = (await pageText(js, pg)).text;
  return t.replace(/\s/g, '').length >= 20 ? t : undefined;
}

const fmtWords = (rows: PageResult[], csv: boolean): string => {
  const flat = rows.flatMap((r) => r.words.map((w) => ({ page: r.label, text: w.text, confidence: w.confidence, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 })));
  if (!csv) return JSON.stringify(flat, null, 2);
  const q = (s: string | number) => (typeof s === 'number' ? String(s) : /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return ['page,text,confidence,x0,y0,x1,y1', ...flat.map((f) => [f.page, f.text, f.confidence, f.x0, f.y0, f.x1, f.y1].map(q).join(','))].join('\n');
};

export const ocr = defineTool({
  name: 'ocr',
  title: 'Read text from scans and photos (OCR)',
  category: 'image',
  description:
    'Optical character recognition, on this computer. text: the text in photos, screenshots, scanned documents and scanned PDF pages (pages that already have real text are read directly unless force). searchable_pdf: turn a scanned PDF, or photos of pages, into a PDF whose text can be searched, copied and redacted (the page images stay as they are; an invisible text layer is added). words: every word with its position and confidence (JSON or CSV), e.g. for receipts. Languages: eng (default), hin, mar, tam and other Tesseract codes, several at once (["eng","hin"]). Needs a one-time download: if missing, ask the user, then pass install_engine: true.',
  input: {
    file: z.string().optional().describe('An image or PDF.'),
    files: z.array(z.string()).optional().describe('Several images/PDFs or globs, in order. searchable_pdf joins images into one PDF.'),
    op: z.enum(['text', 'searchable_pdf', 'words']).default('text'),
    languages: z.array(z.string()).default(['eng']).describe(`Language codes: ${Object.entries(OCR_LANGUAGES).slice(0, 12).map(([k, v]) => `${k} (${v})`).join(', ')}, and others.`),
    pages: z.union([z.string(), z.number().int()]).optional().describe('PDF pages, e.g. "1-3,5". Default: all.'),
    password: z.string().optional().describe('Password, if the PDF is protected.'),
    force: z.boolean().default(false).describe('OCR PDF pages that already contain text too.'),
    layout: z.enum(['auto', 'block', 'line', 'sparse']).default('auto').describe('auto: pages with columns. block: one block of text. line: a single line. sparse: scattered text (receipts, labels, screenshots).'),
    dpi: z.number().int().min(150).max(600).default(300).describe('PDF pages are rendered at this resolution for OCR.'),
    output_file: z.string().optional().describe('text: .txt or .md. words: .json or .csv. searchable_pdf: the PDF. Default for searchable_pdf: next to the input with -searchable.'),
    output_dir: z.string().optional(),
    overwrite: z.boolean().default(false),
    keep_protection: z.boolean().default(true).describe('searchable_pdf from a protected PDF: protect the output the same way.'),
    install_engine: z.boolean().default(false).describe('Download the OCR engine and language data if missing (about 45 MB plus 3–15 MB per language). Ask the user first.'),
  },
  unavailable: () => (ocrStatus().runtime && ocrStatus().languages.includes('eng') ? undefined : 'the optional OCR engine is not installed (`getmcp engine install ocr`)'),
  selftest: () => ({ file: sample('sample.pdf'), op: 'text', pages: '1', force: true, dpi: 150 }),
  example: { file: '~/Documents/scanned-contract.pdf', op: 'searchable_pdf', languages: ['eng', 'hin'], force: false, layout: 'auto', dpi: 300, overwrite: false, keep_protection: true, install_engine: false },
  async run(a) {
    const langs = [...new Set(a.languages.map((l) => l.trim().toLowerCase()))];
    if (!langs.length) throw new Error('Give at least one language, e.g. ["eng"].');
    const inputs = await resolveInputs(a);
    const installed = await ensureOcr(langs, { install: a.install_engine });
    const psm = LAYOUT[a.layout];
    const langLabel = langs.map(langName).join(' + ');
    const tail = installed.length ? `\n(Installed ${installed.join(', ')} into getmcp's OCR engine folder.)` : '';

    // ------------------------------------------------ searchable PDF
    if (a.op === 'searchable_pdf') {
      const L = await pdfLib();
      const pdfs = inputs.filter((p) => extname(p).toLowerCase() === '.pdf');
      if (pdfs.length && pdfs.length !== inputs.length) throw new Error('searchable_pdf takes one PDF, or images only (joined into one PDF), not a mix.');
      if (pdfs.length > 1) throw new Error('searchable_pdf takes one PDF at a time.');
      let added = 0, skipped = 0;
      const confs: number[] = [];
      let doc: import('@cantoo/pdf-lib').PDFDocument;
      let out: string;
      const overlay = async (page: import('@cantoo/pdf-lib').PDFPage, layer: Uint8Array, m: [number, number, number, number, number, number]) => {
        const [emb] = await doc.embedPdf(layer, [0]);
        const [ka, kb, kc, kd, ke, kf] = m;
        page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(ka / emb!.width, kb / emb!.width, kc / emb!.height, kd / emb!.height, ke, kf));
        page.drawPage(emb!, { x: 0, y: 0, width: emb!.width, height: emb!.height });
        page.pushOperators(L.popGraphicsState());
      };
      if (pdfs.length) {
        const path = pdfs[0]!;
        const bytes = readPdfBytes(path);
        doc = await loadPdf(path, a.password);
        const js = await openPdfJs(bytes, a.password, basename(path));
        try {
          const idx = parsePages(a.pages, js.numPages).map((i) => i + 1);
          if (idx.length > MAX_PAGES) throw new Error(`That is ${idx.length} pages; OCR takes up to ${MAX_PAGES} per call. Use pages to do it in parts.`);
          for (const pg of idx) {
            if (!a.force && (await hasText(js, pg))) { skipped++; continue; }
            const jsPage = await js.getPage(pg);
            const vp = jsPage.getViewport({ scale: a.dpi / 72 });
            const shot = await renderPage(js, pg, a.dpi);
            const prep = await prepare(shot);
            const r = await recognize(prep.png, langs, { pdf: true, psm, dpi: a.dpi * prep.scale });
            confs.push(r.confidence);
            if (!r.words.length || !r.pdf) continue;
            // Map the layer (which covers the rendered image, origin bottom-left) onto page space, rotation included.
            const P = (x: number, y: number) => vp.convertToPdfPoint(x, y) as [number, number];
            const [x00, y00] = P(0, shot.height), [x10, y10] = P(shot.width, shot.height), [x01, y01] = P(0, 0);
            await overlay(doc.getPage(pg - 1), r.pdf, [x10 - x00, y10 - y00, x01 - x00, y01 - y00, x00, y00]);
            added++;
          }
        } finally {
          await js.loadingTask.destroy();
        }
        out = outputPathFor(path, a, { suffix: 'searchable', ext: '.pdf', multi: false });
      } else {
        // Photos or scans of pages: one PDF page per image, sized from its DPI (or to A4 when it has none).
        doc = await L.PDFDocument.create();
        const sharp = await getSharp();
        for (const img of inputs) {
          const meta = await sharp(img).metadata();
          const w = meta.autoOrient?.width ?? meta.width ?? 1, h = meta.autoOrient?.height ?? meta.height ?? 1;
          const dens = meta.density && meta.density >= 150 && meta.density <= 1200 ? meta.density : undefined;
          const k = dens ? 72 / dens : 842 / Math.max(w, h);
          const [pw, ph] = [w * k, h * k];
          const jpg = await sharp(img).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 85, mozjpeg: true }).toBuffer();
          const page = doc.addPage([pw, ph]);
          page.drawImage(await doc.embedJpg(jpg), { x: 0, y: 0, width: pw, height: ph });
          const prep = await prepare(img);
          const r = await recognize(prep.png, langs, { pdf: true, psm, dpi: (prep.density ?? 300) * prep.scale });
          confs.push(r.confidence);
          if (r.words.length && r.pdf) { await overlay(page, r.pdf, [pw, 0, 0, ph, 0, 0]); added++; }
        }
        out = outputPathFor(inputs[0]!, a, { suffix: 'searchable', ext: '.pdf', multi: false });
      }
      if (!added && !skipped) throw new Error(`No text was found (${langLabel}). Check the languages, or try a higher dpi.`);
      if (!added) return { text: `Every page already has text; nothing to do. Pass force: true to OCR them anyway.${tail}` };
      const r = await savePdf(doc, out, a.overwrite);
      const avg = Math.round(confs.reduce((s, c) => s + c, 0) / Math.max(1, confs.length));
      return {
        text: `Saved ${r.out} (${humanBytes(r.bytes)}): text layer added to ${added} page${added === 1 ? '' : 's'}${skipped ? `, ${skipped} already had text` : ''}. Language: ${langLabel}; average confidence ${avg}%.${avg < 60 ? ' Low confidence: check the language, or rescan sharper and straighter.' : ''}${tail}`,
        data: { file: r.out, pages_ocr: added, pages_skipped: skipped, confidence: avg, languages: langs },
      };
    }

    // ------------------------------------------------ text and words
    const rows: PageResult[] = [];
    for (const path of inputs) {
      if (extname(path).toLowerCase() === '.pdf') {
        const js = await openPdfJs(readPdfBytes(path), a.password, basename(path));
        try {
          const idx = parsePages(a.pages, js.numPages).map((i) => i + 1);
          if (idx.length > MAX_PAGES) throw new Error(`That is ${idx.length} pages; OCR takes up to ${MAX_PAGES} per call. Use pages to do it in parts.`);
          for (const pg of idx) {
            const label = `${basename(path)} p${pg}`;
            const existing = !a.force && a.op === 'text' ? await hasText(js, pg) : undefined;
            if (existing) { rows.push({ label, text: existing, confidence: 100, words: [], skipped: true }); continue; }
            const prep = await prepare(await renderPage(js, pg, a.dpi));
            const r = await recognize(prep.png, langs, { psm, dpi: a.dpi * prep.scale });
            rows.push({ label, text: r.text.trim(), confidence: r.confidence, words: r.words });
          }
        } finally {
          await js.loadingTask.destroy();
        }
      } else {
        if (statSync(path).size > 100 * 1024 * 1024) throw new Error(`${path} is larger than 100 MB.`);
        const prep = await prepare(path);
        const r = await recognize(prep.png, langs, { psm, dpi: (prep.density ?? 300) * prep.scale });
        rows.push({ label: basename(path), text: r.text.trim(), confidence: r.confidence, words: r.words });
      }
    }
    const ocrd = rows.filter((r) => !r.skipped);
    const avg = ocrd.length ? Math.round(ocrd.reduce((s, r) => s + r.confidence, 0) / ocrd.length) : 100;
    const low = ocrd.filter((r) => r.confidence < 60 && r.text).map((r) => r.label);
    if (low.length) addNote(`Low confidence on ${low.slice(0, 8).join(', ')}${low.length > 8 ? ` and ${low.length - 8} more` : ''}: check the language, or rescan sharper and straighter.`);
    const summary = `${ocrd.length ? `OCR (${langLabel}) on ${ocrd.length} ${ocrd.length === 1 ? 'image/page' : 'images/pages'}, average confidence ${avg}%` : 'All pages already had text; read directly'}${rows.length > ocrd.length && ocrd.length ? `; ${rows.length - ocrd.length} page(s) already had text and were read directly` : ''}.`;

    if (a.op === 'words') {
      const csv = !!a.output_file && extname(a.output_file).toLowerCase() === '.csv';
      const body = fmtWords(rows, csv);
      const count = ocrd.reduce((s, r) => s + r.words.length, 0);
      if (a.output_file || body.length > MAX_INLINE_CHARS) {
        const out = a.output_file ? expandPath(a.output_file) : outputPathFor(inputs[0]!, { ...a, output_file: undefined }, { suffix: 'words', ext: '.json', multi: false });
        writeOutputFile(out, body, a.overwrite);
        return { text: `${summary}\nSaved ${count} words with positions to ${out}.${tail}`, data: { file: out, words: count, confidence: avg } };
      }
      return { text: `${summary} ${count} words (pixel boxes on the image as read; PDF pages at ${a.dpi} DPI):\n${body}${tail}`, data: { words: count, confidence: avg } };
    }

    const many = rows.length > 1;
    const text = rows.map((r) => (many ? `--- ${r.label} ---\n` : '') + (r.text || '(no text found)')).join('\n\n');
    if (!rows.some((r) => r.text)) throw new Error(`No text was found (${langLabel}). Check the languages${inputs.some((p) => p.endsWith('.pdf')) ? ', or try a higher dpi' : ''}.`);
    if (a.output_file || text.length > MAX_INLINE_CHARS) {
      const out = a.output_file ? expandPath(a.output_file) : outputPathFor(inputs[0]!, { ...a, output_file: undefined }, { suffix: 'ocr', ext: '.txt', multi: false });
      writeOutputFile(out, text, a.overwrite);
      return { text: `${summary}\nSaved the text (${text.length.toLocaleString('en')} characters) to ${out}.${tail}`, data: { file: out, confidence: avg, pages: rows.length } };
    }
    return { text: `${summary}\n\n${text}${tail}`, data: { confidence: avg, pages: rows.length, languages: langs } };
  },
});

export const OCR_TOOLS = [ocr];
