import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import type { PDFDocument, PDFFont } from '@cantoo/pdf-lib';
import { expandPath, resolveInputPath, writeOutputFile } from './io.js';
import { bundledFontFiles } from './render.js';
import { humanBytes } from './image.js';
import { addNote, runContext } from './run-context.js';

const require = createRequire(import.meta.url);

export type PdfLib = typeof import('@cantoo/pdf-lib');
let libMod: PdfLib | undefined;
/** pdf-lib (the @cantoo fork, which adds AES encryption) is loaded on first use. */
export async function pdfLib(): Promise<PdfLib> {
  return (libMod ??= await import('@cantoo/pdf-lib'));
}

export const MAX_PDF_BYTES = 500 * 1024 * 1024;

export const pdfIn = {
  file: z.string().optional().describe('Path of the PDF.'),
  files: z.array(z.string()).optional().describe('Several PDFs, or glob patterns such as "~/Docs/*.pdf".'),
  password: z.string().optional().describe('Password, if the PDF is protected.'),
};

export const pdfOut = {
  output_file: z.string().optional().describe('Where to save the result. Default: next to the input, with a suffix.'),
  output_dir: z.string().optional().describe('Folder for the results (handy for batches).'),
  overwrite: z.boolean().default(false).describe('Allow replacing existing files.'),
  keep_protection: z.boolean().default(true).describe('If the input PDF is password-protected or restricted, protect the output the same way (default). false writes an unprotected copy.'),
};

export const pagesArg = z
  .union([z.string(), z.number().int()])
  .optional()
  .describe('Pages, e.g. "1-3,5", "2-last", "odd", "even", "last". Default: all.');

/** Expand `file` / `files` (globs allowed) to PDF paths. */
export async function resolvePdfs(args: { file?: string; files?: string[] }, opts: { min?: number } = {}): Promise<string[]> {
  const specs = [...(args.file ? [args.file] : []), ...(args.files ?? [])];
  if (!specs.length) throw new Error('Give `file` (one PDF) or `files` (paths or globs).');
  const out: string[] = [];
  for (const spec of specs) {
    if (/[*?[\]{}]/.test(spec)) {
      const { glob } = await import('tinyglobby');
      const hits = (await glob(expandPath(spec).replace(/\\/g, '/'), { absolute: true, onlyFiles: true, caseSensitiveMatch: false }))
        .filter((h) => extname(h).toLowerCase() === '.pdf')
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (!hits.length) throw new Error(`No PDFs match ${spec}.`);
      out.push(...hits);
    } else out.push(resolveInputPath(spec));
  }
  if (opts.min && out.length < opts.min) throw new Error(`Give at least ${opts.min} PDFs.`);
  if (out.length > 500) throw new Error(`That is ${out.length} PDFs; the limit is 500 per call.`);
  return out;
}

export function readPdfBytes(path: string): Buffer {
  const size = statSync(path).size;
  if (size > MAX_PDF_BYTES) throw new Error(`${path} is ${humanBytes(size)}; the limit is ${humanBytes(MAX_PDF_BYTES)}.`);
  const buf = readFileSync(path);
  if (buf.subarray(0, 1024).indexOf('%PDF') < 0) throw new Error(`${path} is not a PDF (no %PDF header).`);
  return buf;
}

/** Open a PDF for editing, with clear errors for protected files. */
export async function loadPdf(path: string, password?: string): Promise<PDFDocument> {
  const { PDFDocument } = await pdfLib();
  const bytes = readPdfBytes(path);
  let doc: PDFDocument;
  let used = password ?? '';
  try {
    doc = await PDFDocument.load(bytes, { ...(password ? { password } : {}), updateMetadata: false });
  } catch (e) {
    const err = e as Error;
    if (err.constructor?.name === 'EncryptedPDFError' && !password) {
      // Restrictions only (no open password): viewers open these with the empty password, so do we.
      try {
        doc = await PDFDocument.load(bytes, { password: '', updateMetadata: false });
        used = '';
      } catch {
        throw new Error(`${path} is password-protected. Pass its password.`);
      }
    } else if (err.constructor?.name === 'EncryptedPDFError') throw new Error(`${path} is password-protected. Pass its password.`);
    else if (/password incorrect/i.test(err.message)) throw new Error(`Wrong password for ${path}.`);
    else throw new Error(`Cannot read ${path} as a PDF: ${err.message}`);
  }
  await rememberProtection(doc, path, used);
  return doc;
}

/** Note in the current run that `path` was protected, so PDFs written by this run keep that protection. */
async function rememberProtection(doc: PDFDocument, path: string, userPassword: string): Promise<void> {
  const ctx = runContext.getStore();
  if (!ctx || ctx.protections.some((x) => x.file === path)) return;
  // After decryption the loader drops /Encrypt from the trailer but keeps the security handler's
  // dictionary as an ordinary object: find it there.
  const L = await pdfLib();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFDict)) continue;
    if (obj.get(L.PDFName.of('Filter')) !== L.PDFName.of('Standard') || !obj.has(L.PDFName.of('O')) || !obj.has(L.PDFName.of('U'))) continue;
    const p = (obj.get(L.PDFName.of('P')) as { asNumber?: () => number } | undefined)?.asNumber?.();
    ctx.protections.push({ file: path, userPassword, flags: (p ?? -1) | 0 });
    return;
  }
}

const PERM_NAMES: [number, string][] = [[4, 'printing'], [16, 'copying'], [8, 'editing'], [32, 'comments'], [256, 'form filling']];

/**
 * Save a document. Object streams make files smaller. A trailer /Encrypt left over from a file
 * that was opened with its password is removed, unless `keepEncryption` (the document was
 * encrypted on purpose by pdf_security).
 *
 * When a PDF opened during this tool run was protected, the output is protected the same way
 * (same open password, same limits, a new owner password), unless `unprotect` (pdf_security
 * unlock) or the call passed keep_protection: false. The result text says so.
 */
export async function savePdf(doc: PDFDocument, path: string, overwrite: boolean, opts: SaveOpts = {}): Promise<{ out: string; bytes: number }> {
  return writePdfBytes(await serializePdf(doc, opts), path, overwrite);
}

export interface SaveOpts { keepEncryption?: boolean; unprotect?: boolean }

export function writePdfBytes(data: Uint8Array, path: string, overwrite: boolean): { out: string; bytes: number } {
  return { out: writeOutputFile(path, data, overwrite), bytes: data.length };
}

/** The bytes savePdf would write, after dropping stale cross-reference and encryption objects. */
export async function serializePdf(doc: PDFDocument, opts: SaveOpts = {}): Promise<Uint8Array> {
  const L = await pdfLib();
  const ctx = runContext.getStore();
  const carry = !opts.keepEncryption && !opts.unprotect && ctx?.args.keep_protection !== false ? ctx?.protections[0] : undefined;
  if (!opts.keepEncryption) {
    const t = doc.context.trailerInfo as { Encrypt?: unknown };
    delete t.Encrypt;
  }
  // The loader keeps a source file's old cross-reference streams (and, after unlocking, its
  // encryption dictionary) as ordinary objects; writing them out would add stale /Encrypt and
  // /Prev entries. Drop them: the writer builds a fresh cross-reference table.
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    // An encrypted file's old cross-reference stream fails to parse after decryption and is kept raw.
    if (obj instanceof L.PDFInvalidObject && Buffer.from((obj as unknown as { data: Uint8Array }).data).includes('/XRef')) {
      doc.context.delete(ref);
      continue;
    }
    const dict = obj instanceof L.PDFDict ? obj : obj instanceof L.PDFRawStream ? obj.dict : undefined;
    if (!dict) continue;
    if (dict.get(L.PDFName.of('Type')) === L.PDFName.of('XRef')) doc.context.delete(ref);
    else if (!opts.keepEncryption && dict.get(L.PDFName.of('Filter')) === L.PDFName.of('Standard') && dict.has(L.PDFName.of('O')) && dict.has(L.PDFName.of('U'))) doc.context.delete(ref);
  }
  if (carry && ctx) {
    ctx.ownerPassword ??= randomBytes(18).toString('base64url');
    const f = carry.flags;
    doc.encrypt({
      userPassword: carry.userPassword,
      ownerPassword: ctx.ownerPassword,
      permissions: {
        printing: !(f & 4) ? false : f & 2048 ? 'highResolution' : 'lowResolution',
        copying: !!(f & 16), modifying: !!(f & 8), annotating: !!(f & 32), fillingForms: !!(f & 256),
        contentAccessibility: !!(f & 512), documentAssembly: !!(f & 1024),
      },
    });
    const limits = PERM_NAMES.filter(([bit]) => !(f & bit)).map(([, n]) => `no ${n}`);
    const from = basename(carry.file);
    addNote(
      `Protection kept: ${from} was protected, so the output is too (AES-256): ` +
      (carry.userPassword ? 'same open password' : 'no open password, as before') +
      (limits.length ? `, same limits (${limits.join(', ')})` : ', no limits') +
      `. New owner password (save it to change the limits later): ${ctx.ownerPassword}. ` +
      'For an unprotected copy, pass keep_protection: false or use pdf_security unlock.',
    );
  }
  return doc.save({ useObjectStreams: true });
}

/**
 * Parse a page selection into 0-based indexes, in the order given.
 * Accepts "all", "3", "1-4", "4-1" (reversed), "5-" / "5-last", "last", "last-2", "odd", "even", joined by commas.
 */
export function parsePages(input: string | number | undefined, count: number): number[] {
  const spec = input === undefined ? undefined : String(input);
  if (!spec || /^\s*all\s*$/i.test(spec)) return [...Array(count).keys()];
  const num = (s: string): number => {
    s = s.trim().toLowerCase();
    if (s === 'last' || s === 'end' || s === '') return count;
    const m = /^last\s*-\s*(\d+)$/.exec(s);
    if (m) return count - Number(m[1]);
    if (!/^\d+$/.test(s)) throw new Error(`Cannot read page "${s}". Use numbers like "1-3,5", "last", "odd" or "even".`);
    return Number(s);
  };
  const out: number[] = [];
  for (const raw of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const part = raw.toLowerCase();
    if (part === 'odd' || part === 'even') {
      for (let i = part === 'odd' ? 0 : 1; i < count; i += 2) out.push(i);
      continue;
    }
    const range = /^(last\s*-\s*\d+|\d+|last)?\s*-\s*(last|end|\d+)?$/.exec(part);
    if (range && part.includes('-') && !/^last\s*-\s*\d+$/.test(part)) {
      const a = range[1] ? num(range[1]) : 1;
      const b = range[2] ? num(range[2]) : count;
      check(a, count); check(b, count);
      if (a <= b) for (let i = a; i <= b; i++) out.push(i - 1);
      else for (let i = a; i >= b; i--) out.push(i - 1);
    } else {
      const n = num(part);
      check(n, count);
      out.push(n - 1);
    }
  }
  if (!out.length) throw new Error('No pages selected.');
  return out;
}
function check(n: number, count: number) {
  if (n < 1 || n > count) throw new Error(`Page ${n} does not exist (the PDF has ${count} page${count === 1 ? '' : 's'}).`);
}

/** A compact description like "1–3, 5". */
export function describePages(idx: number[]): string {
  const s = [...new Set(idx)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    parts.push(j > i ? `${s[i]! + 1}–${s[j]! + 1}` : `${s[i]! + 1}`);
    i = j;
  }
  return parts.join(', ');
}

export const fontFileArg = z
  .string()
  .optional()
  .describe('A TTF or OTF font for scripts the bundled DejaVu font lacks (Chinese, Japanese, Korean, Arabic, Devanagari…).');

interface FontkitFont { hasGlyphForCodePoint(cp: number): boolean }
let fontkitMod: { create(buf: Buffer): FontkitFont } | undefined;
async function fontkit() {
  return (fontkitMod ??= (await import('fontkit')) as unknown as { create(buf: Buffer): FontkitFont });
}

/**
 * Embed a Unicode font, subset: the bundled DejaVu Sans (Latin, Greek, Cyrillic, symbols) or
 * `fontFile`. When `text` is given, every character must have a glyph, so text never turns into
 * empty boxes silently.
 */
function fontBytes(variant: 'regular' | 'bold' | 'mono', fontFile?: string): Buffer {
  if (fontFile) {
    const p = resolveInputPath(fontFile);
    if (/\.(ttc|otc|dfont)$/i.test(p)) throw new Error('Font collections (.ttc) are not supported; pass a single .ttf or .otf file.');
    return readFileSync(p);
  }
  const name = { regular: 'DejaVuSans.ttf', bold: 'DejaVuSans-Bold.ttf', mono: 'DejaVuSansMono.ttf' }[variant];
  return readFileSync(bundledFontFiles().find((f) => f.endsWith(`/${name}`) || f.endsWith(`\\${name}`))!);
}

/** Characters of `text` (ignoring whitespace) that the font has no glyph for. */
export async function missingGlyphs(text: string, variant: 'regular' | 'bold' | 'mono' = 'regular', fontFile?: string): Promise<string[]> {
  const font = (await fontkit()).create(fontBytes(variant, fontFile));
  return [...new Set([...text].filter((ch) => !/\s/.test(ch) && !font.hasGlyphForCodePoint(ch.codePointAt(0)!)))];
}

export async function unicodeFont(doc: PDFDocument, variant: 'regular' | 'bold' | 'mono' = 'regular', opts: { text?: string; fontFile?: string } = {}): Promise<PDFFont> {
  const fk = await fontkit();
  doc.registerFontkit(fk as never);
  const bytes = fontBytes(variant, opts.fontFile);
  if (opts.text) {
    const missing = await missingGlyphs(opts.text, variant, opts.fontFile);
    if (missing.length) {
      throw new Error(`${opts.fontFile ? 'That font' : 'The bundled font'} has no glyphs for: ${missing.slice(0, 12).join(' ')}${missing.length > 12 ? ' …' : ''}. Pass font_file: a .ttf or .otf that covers them (for example Noto Sans CJK, Noto Sans Arabic or Noto Sans Devanagari).`);
    }
  }
  return doc.embedFont(bytes, { subset: true });
}

// ---------------------------------------------------------------- pdf.js (reading, text, rendering)

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let jsMod: PdfJs | undefined;
/** pdf.js does text extraction and page rendering (it needs Node 22.13+, below getmcp's minimum). */
async function pdfjs(): Promise<PdfJs> {
  return (jsMod ??= await import('pdfjs-dist/legacy/build/pdf.mjs'));
}
const assetDir = (sub: string) => `${join(dirname(require.resolve('pdfjs-dist/package.json')), sub)}/`;

export type JsDoc = Awaited<ReturnType<PdfJs['getDocument']>['promise']>;

/** Open with pdf.js for text and rendering. */
export async function openPdfJs(bytes: Uint8Array | Buffer, password?: string, label = 'the PDF'): Promise<JsDoc> {
  const lib = await pdfjs();
  try {
    return await lib.getDocument({
      data: new Uint8Array(bytes),
      password,
      verbosity: 0,
      standardFontDataUrl: assetDir('standard_fonts'),
      cMapUrl: assetDir('cmaps'),
      cMapPacked: true,
      disableFontFace: true,
      useSystemFonts: false,
    }).promise;
  } catch (e) {
    const err = e as Error & { name?: string; code?: number };
    if (err.name === 'PasswordException') throw new Error(password ? `Wrong password for ${label}.` : `${label} is password-protected. Pass its password.`);
    throw new Error(`Cannot read ${label}: ${err.message}`);
  }
}

/** Render one page (1-based) to RGBA pixels at a DPI. White background. */
export async function renderPage(doc: JsDoc, pageNo: number, dpi = 150): Promise<{ rgba: Buffer; width: number; height: number }> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: dpi / 72 });
  const w = Math.max(1, Math.round(vp.width)), h = Math.max(1, Math.round(vp.height));
  if (w * h > 60_000_000) throw new Error(`Page ${pageNo} at ${dpi} DPI would be ${w}×${h} pixels; use a lower dpi.`);
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  await page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport: vp }).promise;
  const rgba = Buffer.from(ctx.getImageData(0, 0, w, h).data.buffer);
  page.cleanup();
  return { rgba, width: w, height: h };
}

export interface TextItem { str: string; x: number; y: number; w: number; h: number }

/** Text of a page with positions in PDF points (origin bottom-left), plus the plain text with line breaks. */
export async function pageText(doc: JsDoc, pageNo: number): Promise<{ items: TextItem[]; text: string; width: number; height: number }> {
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items: TextItem[] = [];
  let text = '';
  let lastY: number | null = null;
  for (const it of tc.items as { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean }[]) {
    if (typeof it.str !== 'string') continue;
    const [a, b, , d, e, f] = it.transform as [number, number, number, number, number, number];
    const size = Math.hypot(a, b) || Math.abs(d) || it.height;
    items.push({ str: it.str, x: e, y: f, w: it.width, h: size });
    if (lastY !== null && Math.abs(f - lastY) > size * 0.5 && !text.endsWith('\n')) text += '\n';
    text += it.str;
    if (it.hasEOL) text += '\n';
    lastY = f;
  }
  return { items, text: text.replace(/[ \t]+\n/g, '\n').trim(), width: vp.width, height: vp.height };
}

/** Standard paper sizes in points. */
export const PAPER: Record<string, [number, number]> = {
  a3: [841.89, 1190.55], a4: [595.28, 841.89], a5: [419.53, 595.28], a6: [297.64, 419.53],
  letter: [612, 792], legal: [612, 1008], tabloid: [792, 1224], executive: [521.86, 756],
};

/** Parse a colour for pdf-lib: hex or a few names. */
export async function pdfColor(c: string) {
  const { rgb } = await pdfLib();
  const named: Record<string, string> = { black: '000000', white: 'ffffff', red: 'dc2626', gray: '6b7280', grey: '6b7280', blue: '2563eb', green: '16a34a' };
  let h = (named[c.toLowerCase()] ?? c).replace(/^#/, '');
  if (h.length === 3) h = h.replace(/./g, (x) => x + x);
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`Cannot read colour "${c}". Use hex like #dc2626.`);
  return rgb(parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255);
}
