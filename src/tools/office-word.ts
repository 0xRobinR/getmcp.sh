import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { MAX_INLINE_CHARS, expandPath, resolveInputPath, writeOutputFile } from '../lib/io.js';
import { getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { type Row, loadRows, lookup, readOffice, safeFileName, unzipOffice, xmlEscape, xmlUnescape } from '../lib/office.js';

// ---------------------------------------------------------------- placeholders

const PLACEHOLDER = /\{\{\s*([\p{L}\p{N}_.\- ]+?)\s*\}\}/gu;
const PARTS = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;

/**
 * Replace {{key}} in one WordprocessingML part. Word often splits a placeholder over several
 * runs ("{{cust" + "omer}}"), so the text of all <w:t> elements is read as one stream (with a
 * break at each paragraph end), and the replacement goes into the run where the placeholder
 * starts, keeping that run's formatting.
 */
export function fillXml(xml: string, value: (key: string) => string | undefined): { xml: string; used: Set<string>; missing: Set<string> } {
  const re = /<w:t(\s[^>]*)?>([^<]*)<\/w:t>/g;
  const segs: { start: number; end: number; attrs: string; text: string; pos: number }[] = [];
  let full = '';
  let last = 0;
  for (let m; (m = re.exec(xml)); ) {
    if (segs.length && /<\/w:p>/.test(xml.slice(last, m.index))) full += '\u0000';
    segs.push({ start: m.index, end: m.index + m[0].length, attrs: m[1] ?? '', text: xmlUnescape(m[2]!), pos: full.length });
    full += xmlUnescape(m[2]!);
    last = m.index + m[0].length;
  }
  const used = new Set<string>();
  const missing = new Set<string>();
  const texts = segs.map((s) => s.text);
  const segAt = (p: number) => {
    let lo = 0, hi = segs.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (segs[mid]!.pos <= p) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const matches = [...full.matchAll(PLACEHOLDER)];
  for (const m of matches.reverse()) {
    const key = m[1]!.trim();
    const v = value(key);
    if (v === undefined) { missing.add(key); continue; }
    used.add(key);
    const s = m.index!, e = s + m[0].length;
    const i = segAt(s), j = segAt(e - 1);
    const os = s - segs[i]!.pos, oe = e - segs[j]!.pos;
    if (i === j) texts[i] = texts[i]!.slice(0, os) + v + texts[i]!.slice(oe);
    else {
      texts[i] = texts[i]!.slice(0, os) + v;
      for (let k = i + 1; k < j; k++) texts[k] = '';
      texts[j] = texts[j]!.slice(oe);
    }
  }
  if (!used.size) return { xml, used, missing };
  let out = '';
  let at = 0;
  segs.forEach((s, k) => {
    out += xml.slice(at, s.start);
    const attrs = /xml:space=/.test(s.attrs) ? s.attrs : `${s.attrs} xml:space="preserve"`;
    // Line breaks in a value become real line breaks inside the run.
    out += `<w:t${attrs}>${texts[k]!.split('\n').map(xmlEscape).join(`</w:t><w:br/><w:t${attrs}>`)}</w:t>`;
    at = s.end;
  });
  return { xml: out + xml.slice(at), used, missing };
}

const show = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

async function fillDocx(buf: Buffer, row: Row): Promise<{ bytes: Uint8Array; used: Set<string>; missing: Set<string> }> {
  const { zipSync } = await import('fflate');
  const files = await unzipOffice(buf);
  const used = new Set<string>(), missing = new Set<string>();
  const dec = new TextDecoder();
  for (const name of Object.keys(files)) {
    if (!PARTS.test(name)) continue;
    const r = fillXml(dec.decode(files[name]), (k) => { const v = lookup(row, k); return v === undefined ? undefined : show(v); });
    r.used.forEach((k) => used.add(k));
    r.missing.forEach((k) => missing.add(k));
    if (r.used.size) files[name] = new TextEncoder().encode(r.xml);
  }
  return { bytes: zipSync(files, { level: 6 }), used, missing };
}

/** Placeholders a template contains. */
async function placeholders(buf: Buffer): Promise<string[]> {
  const files = await unzipOffice(buf);
  const found = new Set<string>();
  const dec = new TextDecoder();
  for (const name of Object.keys(files)) if (PARTS.test(name)) [...fillXml(dec.decode(files[name]), () => undefined).missing].reverse().forEach((k) => found.add(k));
  return [...found];
}

// ---------------------------------------------------------------- Markdown → .docx

type Tok = { type: string; text?: string; raw?: string; depth?: number; tokens?: Tok[]; items?: { tokens: Tok[]; task?: boolean; checked?: boolean }[]; ordered?: boolean; start?: number | ''; header?: { tokens: Tok[] }[]; rows?: { tokens: Tok[] }[][]; href?: string; lang?: string; align?: (string | null)[] };

async function markdownToDocx(md: string, o: { baseDir: string; paper: 'a4' | 'letter'; landscape: boolean; marginMm: number; font: string; size: number; title?: string; header?: string; pageNumbers: boolean }): Promise<{ bytes: Buffer; notes: string[] }> {
  const D = await import('docx');
  const { marked } = await import('marked');
  const notes: string[] = [];
  const mono = 'Consolas';
  const children: (InstanceType<typeof D.Paragraph> | InstanceType<typeof D.Table>)[] = [];
  let olInstance = 0;

  type RunOpts = { bold?: boolean; italics?: boolean; strike?: boolean; code?: boolean; color?: string };
  const inline = async (toks: Tok[] | undefined, st: RunOpts = {}): Promise<(InstanceType<typeof D.TextRun> | InstanceType<typeof D.ExternalHyperlink> | InstanceType<typeof D.ImageRun>)[]> => {
    const out: (InstanceType<typeof D.TextRun> | InstanceType<typeof D.ExternalHyperlink> | InstanceType<typeof D.ImageRun>)[] = [];
    for (const t of toks ?? []) {
      const run = (text: string, extra: RunOpts = {}) => {
        const s = { ...st, ...extra };
        return new D.TextRun({ text, bold: s.bold, italics: s.italics, strike: s.strike, color: s.color, ...(s.code ? { font: mono, shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' } } : {}) });
      };
      switch (t.type) {
        case 'strong': out.push(...(await inline(t.tokens, { ...st, bold: true }))); break;
        case 'em': out.push(...(await inline(t.tokens, { ...st, italics: true }))); break;
        case 'del': out.push(...(await inline(t.tokens, { ...st, strike: true }))); break;
        case 'codespan': out.push(run(xmlUnescape(t.text ?? ''), { code: true })); break;
        case 'br': out.push(new D.TextRun({ break: 1 })); break;
        case 'link': out.push(new D.ExternalHyperlink({ link: t.href ?? '', children: (await inline(t.tokens, { ...st, color: '1D4ED8' })) as InstanceType<typeof D.TextRun>[] })); break;
        case 'image': {
          const src = t.href ?? '';
          const p = /^[a-z]+:\/\//i.test(src) ? undefined : resolveInputPathSafe(src, o.baseDir);
          if (!p) { notes.push(`Image ${src} skipped (only local files are embedded).`); out.push(run(`[${t.text ?? 'image'}]`)); break; }
          const sharp = await getSharp();
          const png = await sharp(p).rotate().png().toBuffer({ resolveWithObject: true });
          const maxW = 600;
          const k = Math.min(1, maxW / png.info.width);
          out.push(new D.ImageRun({ type: 'png', data: png.data, transformation: { width: Math.round(png.info.width * k), height: Math.round(png.info.height * k) }, altText: { name: t.text ?? 'image', description: t.text ?? '', title: t.text ?? '' } }));
          break;
        }
        case 'text': out.push(...(t.tokens ? await inline(t.tokens, st) : [run(xmlUnescape(t.text ?? ''))])); break;
        case 'escape': out.push(run(t.text ?? '')); break;
        case 'html': out.push(run((t.text ?? '').replace(/<[^>]+>/g, ''))); break;
        default: if (t.text) out.push(run(xmlUnescape(t.text)));
      }
    }
    return out;
  };

  const block = async (toks: Tok[], level: number, quote: boolean) => {
    for (const t of toks) {
      const quoteStyle = quote ? { indent: { left: 567 }, border: { left: { style: D.BorderStyle.SINGLE, size: 12, color: 'D1D5DB', space: 8 } } } : {};
      switch (t.type) {
        case 'heading': {
          const lv = [D.HeadingLevel.HEADING_1, D.HeadingLevel.HEADING_2, D.HeadingLevel.HEADING_3, D.HeadingLevel.HEADING_4, D.HeadingLevel.HEADING_5, D.HeadingLevel.HEADING_6][(t.depth ?? 1) - 1];
          children.push(new D.Paragraph({ heading: lv, children: await inline(t.tokens) }));
          break;
        }
        case 'paragraph':
          children.push(new D.Paragraph({ children: await inline(t.tokens, quote ? { italics: true, color: '4B5563' } : {}), ...quoteStyle }));
          break;
        case 'code':
          for (const line of (t.text ?? '').split('\n')) children.push(new D.Paragraph({ spacing: { after: 0 }, shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' }, children: [new D.TextRun({ text: line || ' ', font: mono, size: Math.round(o.size * 1.8) })] }));
          children.push(new D.Paragraph({ children: [] }));
          break;
        case 'blockquote': await block(t.tokens ?? [], level, true); break;
        case 'hr': children.push(new D.Paragraph({ border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: 'D1D5DB', space: 1 } }, children: [] })); break;
        case 'list': {
          const inst = ++olInstance;
          for (const item of t.items ?? []) {
            let first = true;
            for (const sub of item.tokens) {
              if (sub.type === 'list') { await block([sub], level + 1, quote); continue; }
              const runs = sub.type === 'text' || sub.type === 'paragraph' ? await inline(sub.tokens ?? [{ type: 'text', text: sub.text }]) : [];
              if (!runs.length && sub.type !== 'text' && sub.type !== 'paragraph') { await block([sub], level + 1, quote); continue; }
              if (first && item.task) runs.unshift(new D.TextRun({ text: item.checked ? '☑ ' : '☐ ' }));
              children.push(new D.Paragraph({
                children: runs,
                spacing: { after: 40 },
                ...(first && !item.task ? (t.ordered ? { numbering: { reference: 'getmcp-ol', level: Math.min(level, 8), instance: inst } } : { bullet: { level: Math.min(level, 8) } }) : { indent: { left: 720 * (level + 1) - (item.task ? 360 : 0) } }),
              }));
              first = false;
            }
          }
          break;
        }
        case 'table': {
          const cols = t.header?.length ?? 0;
          const cell = async (c: { tokens: Tok[] }, head: boolean, ci: number) => new D.TableCell({
            shading: head ? { type: D.ShadingType.CLEAR, color: 'auto', fill: 'F3F4F6' } : undefined,
            margins: { top: 60, bottom: 60, left: 100, right: 100 },
            children: [new D.Paragraph({ spacing: { after: 0 }, alignment: t.align?.[ci] === 'right' ? D.AlignmentType.RIGHT : t.align?.[ci] === 'center' ? D.AlignmentType.CENTER : D.AlignmentType.LEFT, children: await inline(c.tokens, head ? { bold: true } : {}) })],
          });
          const rows = [new D.TableRow({ tableHeader: true, children: await Promise.all((t.header ?? []).map((c, i) => cell(c, true, i))) })];
          for (const r of t.rows ?? []) rows.push(new D.TableRow({ children: await Promise.all(Array.from({ length: cols }, (_, i) => cell(r[i] ?? { tokens: [] }, false, i))) }));
          children.push(new D.Table({ rows, width: { size: 100, type: D.WidthType.PERCENTAGE } }));
          children.push(new D.Paragraph({ children: [] }));
          break;
        }
        case 'space': break;
        case 'html': if ((t.text ?? '').trim()) children.push(new D.Paragraph({ children: [new D.TextRun((t.text ?? '').replace(/<[^>]+>/g, '').trim())] })); break;
        default: if (t.text) children.push(new D.Paragraph({ children: [new D.TextRun(t.text)] }));
      }
    }
  };
  await block(marked.lexer(md) as unknown as Tok[], 0, false);

  const [w, h] = o.paper === 'letter' ? [215.9, 279.4] : [210, 297];
  const tw = (mm: number) => D.convertMillimetersToTwip(mm);
  const doc = new D.Document({
    creator: 'getmcp', lastModifiedBy: 'getmcp', title: o.title ?? /^#\s+(.+)$/m.exec(md)?.[1] ?? 'Document',
    styles: { default: { document: { run: { font: o.font, size: Math.round(o.size * 2) }, paragraph: { spacing: { after: 120, line: 276, lineRule: D.LineRuleType.AUTO } } } } },
    numbering: { config: [{ reference: 'getmcp-ol', levels: Array.from({ length: 9 }, (_, i) => ({ level: i, format: [D.LevelFormat.DECIMAL, D.LevelFormat.LOWER_LETTER, D.LevelFormat.LOWER_ROMAN][i % 3]!, text: `%${i + 1}.`, alignment: D.AlignmentType.START, style: { paragraph: { indent: { left: 720 * (i + 1), hanging: 360 } } } })) }] },
    sections: [{
      properties: { page: { size: { width: tw(w), height: tw(h), orientation: o.landscape ? D.PageOrientation.LANDSCAPE : D.PageOrientation.PORTRAIT }, margin: { top: tw(o.marginMm), bottom: tw(o.marginMm), left: tw(o.marginMm), right: tw(o.marginMm) } } },
      headers: o.header ? { default: new D.Header({ children: [new D.Paragraph({ alignment: D.AlignmentType.RIGHT, children: [new D.TextRun({ text: o.header, color: '6B7280', size: 18 })] })] }) } : undefined,
      footers: o.pageNumbers ? { default: new D.Footer({ children: [new D.Paragraph({ alignment: D.AlignmentType.CENTER, children: [new D.TextRun({ children: ['Page ', D.PageNumber.CURRENT, ' of ', D.PageNumber.TOTAL_PAGES], color: '6B7280', size: 18 })] })] }) } : undefined,
      children: children.length ? children : [new D.Paragraph({ children: [] })],
    }],
  });
  return { bytes: await D.Packer.toBuffer(doc), notes };
}

function resolveInputPathSafe(src: string, baseDir: string): string | undefined {
  const p = src.startsWith('~') || /^([a-z]:)?[\\/]/i.test(src) ? expandPath(src) : join(baseDir, decodeURI(src));
  return existsSync(p) ? p : undefined;
}

// ---------------------------------------------------------------- the tool

async function mammothLib() {
  return (await import('mammoth')).default;
}

export const wordDocument = defineTool({
  name: 'word_document',
  title: 'Read, create and fill Word documents',
  category: 'office',
  description:
    'Word (.docx) files. read: the content as Markdown (default), HTML or plain text, images optionally saved alongside. create: a .docx from Markdown (headings, bold/italic, links, lists, tables, quotes, code, local images), with page size, margins, font, header and page numbers. fill: replace {{placeholders}} in a .docx template, keeping its formatting; with rows (or a CSV/Excel/JSON data_file) it is a mail merge: one document per row, e.g. certificates or offer letters. info: word count, headings, author and dates, pages (as Word last saved them), tracked changes, comments, images and the template\'s placeholders. For PDF, convert the result with pdf_from (needs LibreOffice).',
  input: {
    op: z.enum(['read', 'create', 'fill', 'info']),
    file: z.string().optional().describe('read/info: the .docx. fill: the template .docx. create: a Markdown file (or use text).'),
    text: z.string().optional().describe('create: Markdown content.'),
    to: z.enum(['markdown', 'html', 'text']).default('markdown').describe('read: output form.'),
    save_images: z.boolean().default(false).describe('read: save embedded images into a folder next to output_file (Markdown/HTML link to them).'),
    data: z.record(z.string(), z.unknown()).optional().describe('fill: values for one document, e.g. {"name": "Asha", "date": "12 Dec 2026"}. Nested objects work as {{customer.name}}.'),
    rows: z.array(z.record(z.string(), z.unknown())).optional().describe('fill: one document per row (mail merge).'),
    data_file: z.string().optional().describe('fill: rows from a CSV, TSV, JSON, NDJSON or Excel file (first sheet, first row = names).'),
    name_template: z.string().optional().describe('fill with rows: file name for each document, e.g. "{{name}} - certificate". Default: template name plus the row number.'),
    paper: z.enum(['a4', 'letter']).default('a4'),
    landscape: z.boolean().default(false),
    margin_mm: z.number().min(5).max(60).default(25),
    font: z.string().default('Calibri').describe('create: body font name (Word substitutes if missing).'),
    font_size: z.number().min(6).max(36).default(11),
    title: z.string().optional().describe('create: document title (default: the first heading).'),
    header: z.string().optional().describe('create: text in the page header.'),
    page_numbers: z.boolean().default(true).describe('create: "Page N of M" in the footer.'),
    output_file: z.string().optional(),
    output_dir: z.string().optional().describe('fill with rows: folder for the documents.'),
    overwrite: z.boolean().default(false),
  },
  selftest: (tmp) => ({ op: 'create', text: '# Test\n\nHello **{{name}}**.\n\n| A | B |\n|---|---|\n| 1 | 2 |', output_file: `${tmp}/test.docx` }),
  example: { op: 'fill', file: '~/Documents/offer-template.docx', data_file: '~/Documents/new-joiners.csv', name_template: '{{name}} - offer letter', to: 'markdown', save_images: false, paper: 'a4', landscape: false, margin_mm: 25, font: 'Calibri', font_size: 11, page_numbers: true, overwrite: false },
  async run(a) {
    switch (a.op) {
      case 'create': {
        if (!a.text && !a.file) throw new Error('Give the Markdown as text, or a Markdown file.');
        const md = a.text ?? readFileSync(resolveInputPath(a.file!), 'utf8');
        const baseDir = a.file ? dirname(resolveInputPath(a.file)) : process.cwd();
        const out = a.output_file ? (extname(a.output_file) ? expandPath(a.output_file) : `${expandPath(a.output_file)}.docx`) : a.file ? outputPathFor(resolveInputPath(a.file), a, { suffix: '', ext: '.docx', multi: false }) : undefined;
        if (!out) throw new Error('Give output_file (where to save the .docx).');
        const r = await markdownToDocx(md, { baseDir, paper: a.paper, landscape: a.landscape, marginMm: a.margin_mm, font: a.font, size: a.font_size, title: a.title, header: a.header, pageNumbers: a.page_numbers });
        writeOutputFile(out, r.bytes, a.overwrite);
        return { text: `Saved ${out} (${humanBytes(r.bytes.length)}).${r.notes.length ? `\n${r.notes.join('\n')}` : ''}`, data: { file: out, bytes: r.bytes.length } };
      }

      case 'read': {
        if (!a.file) throw new Error('Give the .docx as file.');
        const path = resolveInputPath(a.file);
        const buf = readOffice(path, ['.docx', '.docm', '.dotx']);
        const mammoth = await mammothLib();
        if (a.to === 'text') {
          const r = await mammoth.extractRawText({ buffer: buf });
          return deliverText(r.value.replace(/\n{3,}/g, '\n\n').trim(), a, path, '.txt', r.messages);
        }
        let n = 0;
        const imgDir = a.save_images && a.output_file ? join(dirname(expandPath(a.output_file)), `${basename(expandPath(a.output_file), extname(a.output_file))}_images`) : undefined;
        const convertImage = mammoth.images.imgElement(async (img) => {
          n++;
          if (!imgDir) return { src: '' };
          const ext = (img.contentType.split('/')[1] ?? 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
          const name = `image-${n}.${ext}`;
          mkdirSync(imgDir, { recursive: true });
          writeOutputFile(join(imgDir, name), Buffer.from(await img.read()), a.overwrite);
          return { src: `${basename(imgDir)}/${name}` };
        });
        const r = await mammoth.convertToHtml({ buffer: buf }, { convertImage });
        let body = r.value.replace(/<img src=""[^>]*>/g, '');
        if (a.to === 'markdown') {
          const { default: TurndownService } = await import('turndown');
          const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
          // GitHub-style pipe tables (Turndown keeps only the cell text otherwise).
          td.addRule('table', {
            filter: 'table',
            replacement: (_c, node) => {
              type El = { getElementsByTagName(t: string): ArrayLike<El>; nodeName: string; innerHTML: string };
              const cells = (tr: El) => Array.from(tr.getElementsByTagName('*')).filter((c) => c.nodeName === 'TD' || c.nodeName === 'TH');
              const rows = Array.from((node as unknown as El).getElementsByTagName('tr')).map((tr) =>
                cells(tr).map((c) => td.turndown(c.innerHTML).replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim()));
              if (!rows.length) return '';
              const n = Math.max(...rows.map((r) => r.length));
              const line = (r: string[]) => `| ${Array.from({ length: n }, (_, i) => r[i] ?? '').join(' | ')} |`;
              return `\n\n${[line(rows[0]!), `|${' --- |'.repeat(n)}`, ...rows.slice(1).map(line)].join('\n')}\n\n`;
            },
          });
          body = td.turndown(body).replace(/^(\s*)([-*]|\d+\.) {2,}/gm, '$1$2 ');
        }
        const res = deliverText(body, a, path, a.to === 'html' ? '.html' : '.md', r.messages);
        if (n && !imgDir) res.text += `\n(${n} image${n === 1 ? '' : 's'} left out; pass save_images with output_file to keep them.)`;
        else if (n) res.text += `\nSaved ${n} image${n === 1 ? '' : 's'} into ${imgDir}.`;
        return res;
      }

      case 'info': {
        if (!a.file) throw new Error('Give the .docx as file.');
        const path = resolveInputPath(a.file);
        const buf = readOffice(path, ['.docx', '.docm', '.dotx']);
        const files = await unzipOffice(buf);
        const dec = new TextDecoder();
        const xml = (n: string) => (files[n] ? dec.decode(files[n]) : '');
        const core = xml('docProps/core.xml'), app = xml('docProps/app.xml'), doc = xml('word/document.xml');
        const tag = (s: string, t: string) => { const m = new RegExp(`<${t}[^>]*>([^<]*)</${t}>`).exec(s); return m ? xmlUnescape(m[1]!) : undefined; };
        const mammoth = await mammothLib();
        const raw = (await mammoth.extractRawText({ buffer: buf })).value;
        const html = (await mammoth.convertToHtml({ buffer: buf }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) })).value;
        const heads = [...html.matchAll(/<h([1-3])[^>]*>(.*?)<\/h\1>/g)].map((m) => `${'  '.repeat(Number(m[1]) - 1)}${xmlUnescape(m[2]!.replace(/<[^>]+>/g, ''))}`);
        const words = (raw.match(/\S+/g) ?? []).length;
        const comments = (xml('word/comments.xml').match(/<w:comment\b/g) ?? []).length;
        const ins = (doc.match(/<w:ins\b/g) ?? []).length, del = (doc.match(/<w:del\b/g) ?? []).length;
        const images = Object.keys(files).filter((f) => f.startsWith('word/media/')).length;
        const ph = await placeholders(buf);
        const info = {
          title: tag(core, 'dc:title'), author: tag(core, 'dc:creator'), last_modified_by: tag(core, 'cp:lastModifiedBy'), created: tag(core, 'dcterms:created'), modified: tag(core, 'dcterms:modified'),
          pages: tag(app, 'Pages') ? Number(tag(app, 'Pages')) : undefined, words, characters: raw.replace(/\s/g, '').length, paragraphs: raw.split(/\n+/).filter((l) => l.trim()).length,
          tables: (doc.match(/<w:tbl>/g) ?? []).length, images, comments, tracked_insertions: ins, tracked_deletions: del, placeholders: ph,
        };
        const lines = [
          `${basename(path)}: ${words.toLocaleString('en')} words, ${info.paragraphs} paragraphs${info.pages ? `, ${info.pages} page${info.pages === 1 ? '' : 's'} (as last saved)` : ''}, ${info.tables} table${info.tables === 1 ? '' : 's'}, ${images} image${images === 1 ? '' : 's'}.`,
          info.title ? `Title: ${info.title}` : '',
          info.author ? `Author: ${info.author}${info.last_modified_by && info.last_modified_by !== info.author ? `; last edited by ${info.last_modified_by}` : ''}` : '',
          info.modified ? `Modified: ${info.modified}` : '',
          ins + del ? `Tracked changes: ${ins} insertion${ins === 1 ? '' : 's'}, ${del} deletion${del === 1 ? '' : 's'} not yet accepted.` : 'No tracked changes.',
          comments ? `Comments: ${comments}.` : '',
          ph.length ? `Placeholders: ${ph.map((p) => `{{${p}}}`).join(', ')}` : '',
          heads.length ? `Headings:\n${heads.slice(0, 60).map((h) => `  ${h}`).join('\n')}${heads.length > 60 ? `\n  … ${heads.length - 60} more` : ''}` : '',
        ].filter(Boolean);
        return { text: lines.join('\n'), data: info };
      }

      case 'fill': {
        if (!a.file) throw new Error('Give the template .docx as file.');
        const path = resolveInputPath(a.file);
        const buf = readOffice(path, ['.docx', '.dotx', '.docm']);
        const rows = await loadRows(a);
        if (!rows && !a.data) throw new Error('Give data (one document), or rows / data_file (one document per row).');
        const stem = basename(path, extname(path));
        if (!rows) {
          const r = await fillDocx(buf, a.data!);
          if (!r.used.size) throw new Error(`No placeholders were filled. The template's placeholders: ${(await placeholders(buf)).map((p) => `{{${p}}}`).join(', ') || 'none found'}.`);
          const out = a.output_file ? (extname(a.output_file) ? expandPath(a.output_file) : `${expandPath(a.output_file)}.docx`) : outputPathFor(path, a, { suffix: 'filled', ext: '.docx', multi: false });
          writeOutputFile(out, r.bytes, a.overwrite);
          return { text: `Saved ${out}: filled ${[...r.used].reverse().map((k) => `{{${k}}}`).join(', ')}.${r.missing.size ? `\nNot filled (no value given): ${[...r.missing].map((k) => `{{${k}}}`).join(', ')}.` : ''}`, data: { file: out, filled: [...r.used], missing: [...r.missing] } };
        }
        if (!rows.length) throw new Error('The data has no rows.');
        if (rows.length > 2000) throw new Error(`That is ${rows.length} rows; the limit is 2000 per call.`);
        const dir = a.output_dir ? expandPath(a.output_dir) : join(dirname(path), `${stem}-filled`);
        mkdirSync(dir, { recursive: true });
        const saved: string[] = [];
        const missing = new Set<string>();
        const names = new Set<string>();
        for (const [i, row] of rows.entries()) {
          const base = { ...(a.data ?? {}), ...row };
          const r = await fillDocx(buf, base);
          r.missing.forEach((k) => missing.add(k));
          let name = a.name_template ? safeFileName(a.name_template.replace(PLACEHOLDER, (_, k: string) => show(lookup(base, k.trim()))), `${stem}-${i + 1}`) : `${stem}-${String(i + 1).padStart(String(rows.length).length, '0')}`;
          if (names.has(name.toLowerCase())) name = `${name} (${i + 1})`;
          names.add(name.toLowerCase());
          saved.push(writeOutputFile(join(dir, `${name}.docx`), r.bytes, a.overwrite));
        }
        return {
          text: `Made ${saved.length} document${saved.length === 1 ? '' : 's'} in ${dir}:\n${saved.slice(0, 10).map((s) => `  ${basename(s)}`).join('\n')}${saved.length > 10 ? `\n  … ${saved.length - 10} more` : ''}${missing.size ? `\nNot filled in some documents (no value): ${[...missing].map((k) => `{{${k}}}`).join(', ')}.` : ''}`,
          data: { dir, files: saved, missing: [...missing] },
        };
      }
    }
  },
});

function deliverText(body: string, a: { output_file?: string; overwrite: boolean }, input: string, ext: string, messages: { type: string; message: string }[]) {
  const warn = [...new Set(messages.filter((m) => m.type === 'warning').map((m) => m.message.replace(/\.$/, '')))].slice(0, 5);
  const note = warn.length ? `\nNot converted: ${warn.join('; ')}.` : '';
  if (a.output_file || body.length > MAX_INLINE_CHARS) {
    const out = a.output_file ? expandPath(a.output_file) : outputPathFor(input, { overwrite: a.overwrite }, { suffix: '', ext, multi: false });
    writeOutputFile(out, body, a.overwrite);
    return { text: `Saved ${out} (${body.length.toLocaleString('en')} characters).${note}`, data: { file: out } as Record<string, unknown> };
  }
  return { text: body + note, data: { characters: body.length } as Record<string, unknown> };
}

export const WORD_TOOLS = [wordDocument];
