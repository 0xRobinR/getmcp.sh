import { basename } from 'node:path';
import { z } from 'zod';
import type { PDFArray, PDFDict, PDFDocument, PDFFont, PDFPage, PDFRef } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { describePages, fontFileArg, loadPdf, openPdfJs, pagesArg, parsePages, pdfColor, pdfIn, pdfLib, pdfOut, readPdfBytes, resolvePdfs, savePdf } from '../lib/pdf.js';
import { MM, findTextRuns, fontFor, toPage, vsize } from './pdf-edit.js';

// Annotation kinds getmcp writes, and the PDF subtype each one becomes.
const KINDS = {
  highlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut', squiggly: 'Squiggly',
  note: 'Text', text_box: 'FreeText', rectangle: 'Square', ellipse: 'Circle', line: 'Line', arrow: 'Line', ink: 'Ink',
} as const;
type Kind = keyof typeof KINDS;
const MARKUP = new Set<Kind>(['highlight', 'underline', 'strikeout', 'squiggly']);
const DEFAULT_COLOR: Record<Kind, string> = {
  highlight: '#fde047', underline: '#2563eb', strikeout: '#dc2626', squiggly: '#dc2626', note: '#facc15',
  text_box: '#111827', rectangle: '#dc2626', ellipse: '#dc2626', line: '#dc2626', arrow: '#dc2626', ink: '#2563eb',
};
// Subtypes `list`, `remove` and `flatten` treat as comments. Links and form fields are left alone.
const COMMENT_SUBTYPES = ['Text', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'FileAttachment', 'Sound', 'Redact'];
const NAME_FOR: Record<string, string> = { Text: 'note', FreeText: 'text_box', Square: 'rectangle', Circle: 'ellipse', Highlight: 'highlight', Underline: 'underline', StrikeOut: 'strikeout', Squiggly: 'squiggly', Ink: 'ink', Line: 'line' };
const ICONS = ['Comment', 'Note', 'Help', 'Key', 'Insert', 'Paragraph', 'NewParagraph'] as const;

const num = (n: number) => (Math.round(n * 1000) / 1000).toString();

const annotation = z.object({
  type: z.enum(Object.keys(KINDS) as [Kind, ...Kind[]]).describe('highlight, underline, strikeout, squiggly: mark text (by `text`/`regex`) or an area. note: a sticky note at x,y. text_box: visible text in an area. rectangle, ellipse: shapes in an area. line, arrow: from x,y to x2,y2. ink: freehand strokes.'),
  page: z.number().int().min(1).optional().describe('Page number. Required for everything except text matches, which search every page (or `pages`) when it is left out.'),
  text: z.string().min(1).optional().describe('Text-markup types: words or a phrase to mark, case-insensitive; every match is marked.'),
  regex: z.string().optional().describe('Text-markup types: a regular expression to mark.'),
  x: z.number().optional().describe('mm from the left edge of the page as displayed.'),
  y: z.number().optional().describe('mm from the top edge of the page as displayed.'),
  width: z.number().positive().optional().describe('mm (areas).'),
  height: z.number().positive().optional().describe('mm (areas).'),
  x2: z.number().optional().describe('line/arrow: end point, mm from the left.'),
  y2: z.number().optional().describe('line/arrow: end point, mm from the top.'),
  strokes: z.array(z.array(z.tuple([z.number(), z.number()])).min(2)).optional().describe('ink: strokes, each a list of [x, y] points in mm from the top-left.'),
  content: z.string().optional().describe('The comment text shown in the viewer (note, and the pop-up of any other type); for text_box, the text drawn on the page.'),
  color: z.string().optional().describe('Hex colour of the mark, line or text.'),
  fill: z.string().optional().describe('rectangle, ellipse, text_box: fill colour; none when left out.'),
  opacity: z.number().min(0.05).max(1).optional().describe('0.05–1. Highlights default to 1 drawn as a marker (multiply), others to 1.'),
  line_width: z.number().min(0.25).max(20).optional().describe('Points; default 1.5 (ink 2).'),
  font_size: z.number().min(4).max(96).optional().describe('text_box: points; default 12.'),
  icon: z.enum(ICONS).optional().describe('note: icon; default Comment.'),
});
type Spec = z.infer<typeof annotation>;

interface Ctx { L: Awaited<ReturnType<typeof pdfLib>>; doc: PDFDocument; author?: string; now: Date; fontFile?: string }

/** Visual mm (from top-left as displayed) to page user space. */
function pt(p: PDFPage, xmm: number, ymm: number): [number, number] {
  const { h } = vsize(p);
  const r = toPage(p, xmm * MM, h - ymm * MM);
  return [r.x, r.y];
}
function areaRect(p: PDFPage, s: Spec, what: string): [number, number, number, number] {
  if (s.x === undefined || s.y === undefined || !s.width || !s.height) throw new Error(`${what} needs x, y, width and height (mm from the top-left of the page).`);
  const [ax, ay] = pt(p, s.x, s.y), [bx, by] = pt(p, s.x + s.width, s.y + s.height);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}
async function rgb(c: string): Promise<[number, number, number]> {
  const v = await pdfColor(c);
  return [v.red, v.green, v.blue];
}
const rg = (c: number[], op: 'rg' | 'RG') => `${c.map(num).join(' ')} ${op}`;

/** Register an annotation with a normal appearance stream drawn in page space (BBox = Rect). */
function addAnnot(c: Ctx, page: PDFPage, subtype: string, rect: number[], ops: string, extra: Record<string, unknown>, o: { content?: string; resources?: Record<string, unknown>; bbox?: number[]; matrix?: number[]; flags?: number } = {}): PDFRef {
  const { L, doc } = c;
  const ctx = doc.context;
  const ap = ctx.register(ctx.flateStream(ops, {
    Type: 'XObject', Subtype: 'Form', FormType: 1,
    BBox: o.bbox ?? rect, ...(o.matrix ? { Matrix: o.matrix } : {}),
    Resources: (o.resources ?? {}) as never,
  }));
  const dict = ctx.obj({
    Type: 'Annot', Subtype: subtype, Rect: rect, F: o.flags ?? 4,
    NM: L.PDFString.of(`getmcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`),
    M: L.PDFString.fromDate(c.now), CreationDate: L.PDFString.fromDate(c.now),
    ...extra,
    AP: { N: ap },
  }) as PDFDict;
  if (o.content) dict.set(L.PDFName.of('Contents'), L.PDFHexString.fromText(o.content));
  if (c.author) dict.set(L.PDFName.of('T'), L.PDFHexString.fromText(c.author));
  const ref = ctx.register(dict);
  dict.set(L.PDFName.of('P'), page.ref);
  page.node.addAnnot(ref);
  return ref;
}

/** Text markup over quads (each [x0, y0, x1, y1] in page space). */
async function markup(c: Ctx, page: PDFPage, kind: Kind, quads: [number, number, number, number][], s: Spec) {
  const col = await rgb(s.color ?? DEFAULT_COLOR[kind]);
  const op = s.opacity ?? 1;
  const rect = [Math.min(...quads.map((q) => q[0])) - 1, Math.min(...quads.map((q) => q[1])) - 1, Math.max(...quads.map((q) => q[2])) + 1, Math.max(...quads.map((q) => q[3])) + 1];
  const qp: number[] = [];
  let ops = `q /G0 gs ${rg(col, 'rg')} ${rg(col, 'RG')} `;
  for (const [x0, y0, x1, y1] of quads) {
    qp.push(x0, y1, x1, y1, x0, y0, x1, y0); // upper-left, upper-right, lower-left, lower-right
    const h = y1 - y0, lw = Math.max(0.5, h / 14);
    if (kind === 'highlight') ops += `${num(x0)} ${num(y0)} ${num(x1 - x0)} ${num(h)} re f `;
    else if (kind === 'underline') ops += `${num(lw)} w ${num(x0)} ${num(y0 + h * 0.12)} m ${num(x1)} ${num(y0 + h * 0.12)} l S `;
    else if (kind === 'strikeout') ops += `${num(lw)} w ${num(x0)} ${num(y0 + h * 0.45)} m ${num(x1)} ${num(y0 + h * 0.45)} l S `;
    else {
      const amp = Math.max(0.8, h / 12), step = amp * 2, base = y0 + amp;
      ops += `${num(lw)} w ${num(x0)} ${num(base)} m `;
      for (let x = x0 + step, up = true; x <= x1 + 0.01; x += step, up = !up) ops += `${num(x)} ${num(base + (up ? amp : -amp))} l `;
      ops += 'S ';
    }
  }
  ops += 'Q';
  const gs = kind === 'highlight' ? { BM: 'Multiply', ca: op, CA: op } : { ca: op, CA: op };
  addAnnot(c, page, KINDS[kind], rect, ops, { QuadPoints: qp, C: col, CA: op }, { content: s.content, resources: { ExtGState: { G0: { Type: 'ExtGState', ...gs } } } });
}

/** Kappa for drawing an ellipse with four Bézier curves. */
const K = 0.5522847498;
function ellipseOps(x0: number, y0: number, x1: number, y1: number): string {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2, ox = rx * K, oy = ry * K;
  const n = num;
  return `${n(cx + rx)} ${n(cy)} m ${n(cx + rx)} ${n(cy + oy)} ${n(cx + ox)} ${n(cy + ry)} ${n(cx)} ${n(cy + ry)} c ` +
    `${n(cx - ox)} ${n(cy + ry)} ${n(cx - rx)} ${n(cy + oy)} ${n(cx - rx)} ${n(cy)} c ` +
    `${n(cx - rx)} ${n(cy - oy)} ${n(cx - ox)} ${n(cy - ry)} ${n(cx)} ${n(cy - ry)} c ` +
    `${n(cx + ox)} ${n(cy - ry)} ${n(cx + rx)} ${n(cy - oy)} ${n(cx + rx)} ${n(cy)} c `;
}

async function shape(c: Ctx, page: PDFPage, kind: 'rectangle' | 'ellipse', s: Spec) {
  const [x0, y0, x1, y1] = areaRect(page, s, kind);
  const col = await rgb(s.color ?? DEFAULT_COLOR[kind]);
  const fill = s.fill ? await rgb(s.fill) : undefined;
  const w = s.line_width ?? 1.5, op = s.opacity ?? 1, h = w / 2;
  const path = kind === 'rectangle' ? `${num(x0 + h)} ${num(y0 + h)} ${num(x1 - x0 - w)} ${num(y1 - y0 - w)} re ` : ellipseOps(x0 + h, y0 + h, x1 - h, y1 - h);
  const ops = `q /G0 gs ${num(w)} w ${rg(col, 'RG')} ${fill ? rg(fill, 'rg') : ''} ${path}${fill ? 'B' : 'S'} Q`;
  addAnnot(c, page, KINDS[kind], [x0, y0, x1, y1], ops, { C: col, ...(fill ? { IC: fill } : {}), BS: { W: w, S: 'S' }, CA: op },
    { content: s.content, resources: { ExtGState: { G0: { Type: 'ExtGState', ca: op, CA: op } } } });
}

async function line(c: Ctx, page: PDFPage, kind: 'line' | 'arrow', s: Spec) {
  if (s.x === undefined || s.y === undefined || s.x2 === undefined || s.y2 === undefined) throw new Error(`${kind} needs x, y (start) and x2, y2 (end), in mm from the top-left.`);
  const [ax, ay] = pt(page, s.x, s.y), [bx, by] = pt(page, s.x2, s.y2);
  const col = await rgb(s.color ?? DEFAULT_COLOR[kind]);
  const w = s.line_width ?? 1.5, op = s.opacity ?? 1;
  let ops = `q /G0 gs 1 J 1 j ${num(w)} w ${rg(col, 'RG')} ${num(ax)} ${num(ay)} m ${num(bx)} ${num(by)} l S `;
  const head = Math.max(6, w * 4);
  if (kind === 'arrow') {
    const ang = Math.atan2(by - ay, bx - ax), spread = Math.PI / 7;
    const p1 = [bx - head * Math.cos(ang - spread), by - head * Math.sin(ang - spread)], p2 = [bx - head * Math.cos(ang + spread), by - head * Math.sin(ang + spread)];
    ops += `${num(p1[0]!)} ${num(p1[1]!)} m ${num(bx)} ${num(by)} l ${num(p2[0]!)} ${num(p2[1]!)} l S `;
  }
  ops += 'Q';
  const pad = head + w;
  const rect = [Math.min(ax, bx) - pad, Math.min(ay, by) - pad, Math.max(ax, bx) + pad, Math.max(ay, by) + pad];
  addAnnot(c, page, 'Line', rect, ops, { L: [ax, ay, bx, by], LE: ['None', kind === 'arrow' ? 'OpenArrow' : 'None'], C: col, BS: { W: w, S: 'S' }, CA: op },
    { content: s.content, resources: { ExtGState: { G0: { Type: 'ExtGState', ca: op, CA: op } } } });
}

async function ink(c: Ctx, page: PDFPage, s: Spec) {
  if (!s.strokes?.length) throw new Error('ink needs strokes: lists of [x, y] points in mm from the top-left.');
  const col = await rgb(s.color ?? DEFAULT_COLOR.ink);
  const w = s.line_width ?? 2, op = s.opacity ?? 1;
  const paths = s.strokes.map((st) => st.map(([x, y]) => pt(page, x, y)));
  const all = paths.flat();
  const rect = [Math.min(...all.map((p) => p[0])) - w, Math.min(...all.map((p) => p[1])) - w, Math.max(...all.map((p) => p[0])) + w, Math.max(...all.map((p) => p[1])) + w];
  let ops = `q /G0 gs 1 J 1 j ${num(w)} w ${rg(col, 'RG')} `;
  for (const p of paths) ops += p.map(([x, y], i) => `${num(x)} ${num(y)} ${i ? 'l' : 'm'}`).join(' ') + ' S ';
  ops += 'Q';
  addAnnot(c, page, 'Ink', rect, ops, { InkList: paths.map((p) => p.flat()), C: col, BS: { W: w, S: 'S' }, CA: op },
    { content: s.content, resources: { ExtGState: { G0: { Type: 'ExtGState', ca: op, CA: op } } } });
}

async function note(c: Ctx, page: PDFPage, s: Spec) {
  if (s.x === undefined || s.y === undefined) throw new Error('note needs x and y: where its icon goes, in mm from the top-left.');
  if (!s.content) throw new Error('note needs content: the comment text.');
  const [x, yTop] = pt(page, s.x, s.y);
  const size = 20, col = await rgb(s.color ?? DEFAULT_COLOR.note);
  const rect = [x, yTop - size, x + size, yTop];
  const [x0, y0] = [rect[0]!, rect[1]!];
  // A speech-bubble icon: coloured rounded square with three text lines and a tail.
  const n = num;
  const ops = `q ${rg(col, 'rg')} 0.35 0.3 0.05 RG 0.8 w ${n(x0 + 1)} ${n(y0 + 5)} ${n(size - 2)} ${n(size - 6)} re B ` +
    `${n(x0 + 5)} ${n(y0 + 5)} m ${n(x0 + 4)} ${n(y0 + 1)} l ${n(x0 + 9)} ${n(y0 + 5)} l f ` +
    `0.25 0.2 0.05 RG 1 w ${[0, 1, 2].map((i) => `${n(x0 + 4)} ${n(y0 + 15 - i * 3.5)} m ${n(x0 + size - 4 - (i === 2 ? 4 : 0))} ${n(y0 + 15 - i * 3.5)} l S`).join(' ')} Q`;
  addAnnot(c, page, 'Text', rect, ops, { Name: s.icon ?? 'Comment', C: col, Open: false }, { content: s.content, flags: 4 | 8 | 16 });
}

/** Greedy word wrap by measured width. */
function wrap(text: string, font: PDFFont, size: number, max: number): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let cur = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = cur ? `${cur} ${word}` : word;
      if (cur && font.widthOfTextAtSize(next, size) > max) { lines.push(cur); cur = word; } else cur = next;
    }
    lines.push(cur);
  }
  return lines;
}

async function textBox(c: Ctx, page: PDFPage, s: Spec) {
  if (!s.content) throw new Error('text_box needs content: the text to show.');
  const rect = areaRect(page, s, 'text_box');
  const { rot } = vsize(page);
  // Draw in the box's own upright space (vw × vh) and let the matrix turn it with the page.
  const vw = rot % 180 ? rect[3] - rect[1] : rect[2] - rect[0], vh = rot % 180 ? rect[2] - rect[0] : rect[3] - rect[1];
  const font = await fontFor(c.doc, s.content, false, c.fontFile);
  const size = s.font_size ?? 12, pad = 4, lead = size * 1.25;
  const col = await rgb(s.color ?? DEFAULT_COLOR.text_box);
  const fill = s.fill ? await rgb(s.fill) : undefined;
  const lines = wrap(s.content, font, size, Math.max(10, vw - pad * 2));
  const fit = Math.max(1, Math.floor((vh - pad * 2 + (lead - size)) / lead));
  if (lines.length > fit) throw new Error(`text_box: the text needs ${lines.length} lines at ${size} pt but the box fits ${fit}. Make it taller or use a smaller font_size.`);
  const op = s.opacity ?? 1;
  let ops = `q /G0 gs `;
  if (fill) ops += `${rg(fill, 'rg')} 0 0 ${num(vw)} ${num(vh)} re f `;
  if (s.line_width) ops += `${num(s.line_width)} w ${rg(col, 'RG')} ${num(s.line_width / 2)} ${num(s.line_width / 2)} ${num(vw - s.line_width)} ${num(vh - s.line_width)} re S `;
  ops += `BT /F1 ${num(size)} Tf ${rg(col, 'rg')} `;
  lines.forEach((ln, i) => {
    const y = vh - pad - size * 0.9 - i * lead;
    ops += `1 0 0 1 ${num(pad)} ${num(y)} Tm ${font.encodeText(ln).toString()} Tj `;
  });
  ops += 'ET Q';
  const R = [[1, 0, 0, 1], [0, 1, -1, 0], [-1, 0, 0, -1], [0, -1, 1, 0]][rot / 90]!;
  const hex = col.map(num).join(' ');
  addAnnot(c, page, 'FreeText', rect, ops, {
    DA: c.L.PDFString.of(`/Helv ${num(size)} Tf ${hex} rg`), Q: 0,
    ...(fill ? { C: fill } : {}), BS: { W: s.line_width ?? 0 }, CA: op, Rotate: rot,
  }, { content: s.content, bbox: [0, 0, vw, vh], matrix: [...R, 0, 0], resources: { Font: { F1: font.ref }, ExtGState: { G0: { Type: 'ExtGState', ca: op, CA: op } } } });
}

// ---------------------------------------------------------------- reading and removing

interface Found { page: number; index: number; subtype: string; contents?: string; author?: string; rect: number[]; ref?: PDFRef; dict: PDFDict }

function annotsOf(c: Ctx, page: PDFPage): { arr?: PDFArray; items: { dict: PDFDict; ref?: PDFRef }[] } {
  const { L, doc } = c;
  const arr = page.node.lookupMaybe(L.PDFName.of('Annots'), L.PDFArray);
  if (!arr) return { items: [] };
  const items: { dict: PDFDict; ref?: PDFRef }[] = [];
  for (let i = 0; i < arr.size(); i++) {
    const raw = arr.get(i);
    const dict = doc.context.lookup(raw);
    if (dict instanceof L.PDFDict) items.push({ dict, ref: raw instanceof L.PDFRef ? raw : undefined });
  }
  return { arr, items };
}

function describe(c: Ctx, page: PDFPage, pageNo: number, d: PDFDict, index: number, ref?: PDFRef): Found {
  const { L } = c;
  const txt = (k: string) => { const v = d.lookup(L.PDFName.of(k)); return v instanceof L.PDFString || v instanceof L.PDFHexString ? v.decodeText() : undefined; };
  const st = d.lookup(L.PDFName.of('Subtype'));
  const rect = d.lookupMaybe(L.PDFName.of('Rect'), L.PDFArray)?.asRectangle();
  let mm: number[] = [];
  if (rect) {
    // Report in mm from the top-left as displayed.
    const { w, h, rot } = vsize(page);
    const box = page.getMediaBox();
    const corners = [[rect.x, rect.y], [rect.x + rect.width, rect.y + rect.height]].map(([px, py]) => {
      const x = px! - box.x, y = py! - box.y;
      const { width: W, height: H } = page.getSize();
      const [vx, vy] = rot === 90 ? [y, W - x] : rot === 180 ? [W - x, H - y] : rot === 270 ? [H - y, x] : [x, y];
      return [vx / MM, (h - vy) / MM];
    });
    void w;
    const xs = corners.map((q) => q[0]!), ys = corners.map((q) => q[1]!);
    mm = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map((v) => Math.round(v * 10) / 10);
  }
  return { page: pageNo, index, subtype: st instanceof L.PDFName ? st.decodeText() : '?', contents: txt('Contents'), author: txt('T'), rect: mm, ref, dict: d };
}

/** getmcp's name for an annotation: an arrow is a Line with an arrowhead at either end. */
function kindOf(f: Found): string {
  if (f.subtype === 'Line') {
    const le = f.dict.entries().find(([k]) => k.decodeText() === 'LE')?.[1];
    if (le && /Arrow/.test(String(le))) return 'arrow';
  }
  return NAME_FOR[f.subtype] ?? f.subtype.toLowerCase();
}

/** Draw an annotation's normal appearance into the page content, the way a viewer shows it. */
function flattenOne(c: Ctx, page: PDFPage, d: PDFDict): boolean {
  const { L, doc } = c;
  const flags = (d.lookup(L.PDFName.of('F')) as { asNumber?: () => number } | undefined)?.asNumber?.() ?? 0;
  if (flags & 2) return true; // hidden: nothing to draw, just drop it
  const apDict = d.lookupMaybe(L.PDFName.of('AP'), L.PDFDict);
  let n = apDict?.get(L.PDFName.of('N'));
  const nObj = n ? doc.context.lookup(n) : undefined;
  if (nObj instanceof L.PDFDict) { // appearance states: pick the current one
    const as = d.lookupMaybe(L.PDFName.of('AS'), L.PDFName);
    n = as ? nObj.get(as) : undefined;
  }
  if (!(n instanceof L.PDFRef)) return false;
  const stream = doc.context.lookup(n) as { dict: PDFDict } | undefined;
  const rect = d.lookupMaybe(L.PDFName.of('Rect'), L.PDFArray)?.asRectangle();
  if (!stream || !rect) return false;
  const bboxArr = stream.dict.lookupMaybe(L.PDFName.of('BBox'), L.PDFArray)?.asArray().map((v) => (v as unknown as { asNumber: () => number }).asNumber()) ?? [0, 0, 1, 1];
  const m = stream.dict.lookupMaybe(L.PDFName.of('Matrix'), L.PDFArray)?.asArray().map((v) => (v as unknown as { asNumber: () => number }).asNumber()) ?? [1, 0, 0, 1, 0, 0];
  // Transform the BBox by Matrix, then map that box onto Rect (PDF 32000-1 §12.5.5).
  const pts = [[bboxArr[0]!, bboxArr[1]!], [bboxArr[2]!, bboxArr[1]!], [bboxArr[0]!, bboxArr[3]!], [bboxArr[2]!, bboxArr[3]!]].map(([x, y]) => [m[0]! * x! + m[2]! * y! + m[4]!, m[1]! * x! + m[3]! * y! + m[5]!]);
  const tx0 = Math.min(...pts.map((p) => p[0]!)), ty0 = Math.min(...pts.map((p) => p[1]!)), tx1 = Math.max(...pts.map((p) => p[0]!)), ty1 = Math.max(...pts.map((p) => p[1]!));
  const sx = tx1 - tx0 ? rect.width / (tx1 - tx0) : 1, sy = ty1 - ty0 ? rect.height / (ty1 - ty0) : 1;
  const A = [sx, 0, 0, sy, rect.x - tx0 * sx, rect.y - ty0 * sy];
  const cm = [A[0]! * m[0]!, A[3]! * m[1]!, A[0]! * m[2]!, A[3]! * m[3]!, A[0]! * m[4]! + A[4]!, A[3]! * m[5]! + A[5]!];
  const name = page.node.newXObject('GetmcpAnnot', n);
  page.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(...(cm as [number, number, number, number, number, number])), L.drawObject(name), L.popGraphicsState());
  return true;
}

// ---------------------------------------------------------------- tool

export const pdfAnnotate = defineTool({
  name: 'pdf_annotate',
  title: 'Annotate a PDF: highlights, comments, shapes, arrows',
  category: 'pdf',
  description:
    'Add real PDF annotations that any viewer shows and can edit or delete: highlight, underline, strike out or squiggle text (found by words or regex, or an area), sticky notes with comments, text boxes, rectangles, ellipses, lines, arrows and freehand ink. Positions are mm from the top-left of the page as displayed. Also lists the comments in a PDF, removes them (all, or by type or author), or flattens them into the page so they can no longer be edited.',
  input: {
    ...pdfIn,
    action: z.enum(['add', 'list', 'remove', 'flatten']).default('add').describe('add: the `annotations` below. list: report existing comments. remove: delete comments (see `types`, `author`). flatten: burn comments into the page.'),
    annotations: z.array(annotation).max(500).optional().describe('For add: what to draw.'),
    pages: pagesArg.describe('Pages for text searches, list, remove and flatten (default all).'),
    author: z.string().max(100).optional().describe('add: author name stored on each annotation. remove: only remove this author\'s annotations.'),
    types: z.array(z.enum(Object.keys(KINDS) as [Kind, ...Kind[]])).optional().describe('remove/flatten: only these types (default every comment type; links and form fields are never touched).'),
    font_file: fontFileArg,
    ...pdfOut,
  },
  example: {
    file: '~/Documents/contract.pdf', action: 'add', author: 'Reviewer', overwrite: false, keep_protection: true,
    annotations: [
      { type: 'highlight', text: 'termination' },
      { type: 'note', page: 1, x: 180, y: 40, content: 'Check this date with legal.' },
      { type: 'arrow', page: 2, x: 30, y: 60, x2: 80, y2: 90, color: '#dc2626' },
    ],
  },
  selftest: (tmp) => ({ file: sample('sample.pdf'), annotations: [{ type: 'highlight', text: 'Revenue' }, { type: 'note', page: 1, x: 150, y: 30, content: 'Self-test' }], output_file: `${tmp}/a.pdf` }),
  async run(a) {
    const L = await pdfLib();
    const [path] = await resolvePdfs(a);
    const doc = await loadPdf(path!, a.password);
    const c: Ctx = { L, doc, author: a.author, now: new Date(), fontFile: a.font_file };
    const pages = doc.getPages();
    const scope = parsePages(a.pages, pages.length);
    const wanted = a.types?.length ? new Set(a.types.map((t) => KINDS[t] as string)) : new Set(COMMENT_SUBTYPES);

    if (a.action === 'list' || a.action === 'remove' || a.action === 'flatten') {
      const found: Found[] = [];
      for (const i of scope) annotsOf(c, pages[i]!).items.forEach((it, k) => found.push(describe(c, pages[i]!, i + 1, it.dict, k, it.ref)));
      const comments = found.filter((f) => COMMENT_SUBTYPES.includes(f.subtype));
      if (a.action === 'list') {
        const label = kindOf;
        const lines = comments.map((f) => `  page ${f.page}: ${label(f)}${f.author ? ` by ${f.author}` : ''} at ${f.rect.length ? `${f.rect[0]}, ${f.rect[1]} mm (${f.rect[2]} × ${f.rect[3]} mm)` : '?'}${f.contents ? `: ${JSON.stringify(f.contents.length > 120 ? `${f.contents.slice(0, 120)}…` : f.contents)}` : ''}`);
        const other = found.length - comments.length;
        return {
          text: comments.length ? `${comments.length} comment${comments.length === 1 ? '' : 's'} in ${basename(path!)}:\n${lines.join('\n')}${other ? `\n(plus ${other} link${other === 1 ? '' : 's'}/form field${other === 1 ? '' : 's'}, not listed)` : ''}` : `No comments in ${basename(path!)}${other ? ` (${other} links or form fields)` : ''}.`,
          data: { comments: comments.map((f) => ({ page: f.page, type: kindOf(f), author: f.author ?? null, content: f.contents ?? null, rect_mm: f.rect })) },
        };
      }
      const targets = comments.filter((f) => wanted.has(f.subtype) && (!a.author || f.author === a.author));
      if (!targets.length) return { text: `Nothing to ${a.action}: no matching comments${a.author ? ` by ${a.author}` : ''}. No file written.` };
      const drop = new Set(targets.map((t) => t.dict));
      let unflattened = 0;
      for (const i of scope) {
        const page = pages[i]!;
        const { arr, items } = annotsOf(c, page);
        if (!arr) continue;
        // Popups belong to the comment they open; they go with it.
        const gone = (d: PDFDict) => drop.has(d) || (d.lookup(L.PDFName.of('Subtype')) === L.PDFName.of('Popup') && [...drop].some((x) => x.get(L.PDFName.of('Popup')) && doc.context.lookup(x.get(L.PDFName.of('Popup'))) === d));
        if (a.action === 'flatten') for (const it of items) if (drop.has(it.dict) && !flattenOne(c, page, it.dict)) unflattened++;
        const keep = items.filter((it) => !gone(it.dict));
        const next = doc.context.obj(keep.map((it) => it.ref ?? it.dict));
        page.node.set(L.PDFName.of('Annots'), next);
        if (!keep.length) page.node.delete(L.PDFName.of('Annots'));
      }
      const out = outputPathFor(path!, a, { suffix: a.action === 'flatten' ? 'flattened' : 'clean', ext: '.pdf', multi: false });
      const r = await savePdf(doc, out, a.overwrite);
      const pgs = describePages([...new Set(targets.map((t) => t.page - 1))]);
      return {
        text: `${a.action === 'flatten' ? 'Flattened' : 'Removed'} ${targets.length} comment${targets.length === 1 ? '' : 's'} on page${pgs.includes(',') || pgs.includes('–') ? 's' : ''} ${pgs} → ${r.out} (${humanBytes(r.bytes)})${unflattened ? `\n${unflattened} had no appearance to draw and were removed without trace.` : ''}`,
        data: { output_file: r.out, count: targets.length },
      };
    }

    // add
    if (!a.annotations?.length) throw new Error('Give `annotations` to add, or set action to list, remove or flatten.');
    let js: Awaited<ReturnType<typeof openPdfJs>> | undefined;
    const summary: string[] = [];
    let added = 0;
    const notFound: string[] = [];
    try {
      for (const [i, s] of a.annotations.entries()) {
        const label = `annotation ${i + 1} (${s.type})`;
        const pageOf = () => {
          if (!s.page) throw new Error(`${label} needs page.`);
          if (s.page > pages.length) throw new Error(`${label}: page ${s.page} does not exist (the PDF has ${pages.length} pages).`);
          return pages[s.page - 1]!;
        };
        if (MARKUP.has(s.type) && (s.text || s.regex)) {
          js ??= await openPdfJs(readPdfBytes(path!), a.password, basename(path!));
          const search = s.page ? [s.page - 1] : scope;
          let hits = 0;
          for (const pi of search) {
            if (pi >= pages.length) throw new Error(`${label}: page ${pi + 1} does not exist.`);
            const runs = await findTextRuns(js, pi + 1, { terms: s.text ? [s.text] : undefined, regex: s.regex });
            if (!runs.length) continue;
            // One annotation per match, with a quad for each run it spans (so phrases across lines stay one comment).
            const groups: (typeof runs)[] = [];
            for (const r of runs) { if (r.first || !groups.length) groups.push([]); groups[groups.length - 1]!.push(r); }
            for (const g of groups) {
              await markup(c, pages[pi]!, s.type, g.map((r) => [r.x0, r.y - r.h * 0.22, r.x1, r.y + r.h * 0.88]), s);
              hits++;
            }
          }
          if (!hits) notFound.push(s.text ?? `/${s.regex}/`);
          else summary.push(`${s.type} "${s.text ?? `/${s.regex}/`}" ×${hits}`);
          added += hits;
          continue;
        }
        const page = pageOf();
        if (MARKUP.has(s.type)) await markup(c, page, s.type, [areaRect(page, s, s.type)], s);
        else if (s.type === 'rectangle' || s.type === 'ellipse') await shape(c, page, s.type, s);
        else if (s.type === 'line' || s.type === 'arrow') await line(c, page, s.type, s);
        else if (s.type === 'ink') await ink(c, page, s);
        else if (s.type === 'note') await note(c, page, s);
        else await textBox(c, page, s);
        summary.push(`${s.type} on page ${s.page}`);
        added++;
      }
    } finally {
      if (js) await js.loadingTask.destroy();
    }
    if (!added) return { text: `Nothing added: ${notFound.map((t) => JSON.stringify(t)).join(', ')} not found in the text. No file written.${notFound.length ? ' Scanned pages have no text; run OCR first, or mark an area instead.' : ''}` };
    const out = outputPathFor(path!, a, { suffix: 'annotated', ext: '.pdf', multi: false });
    const r = await savePdf(doc, out, a.overwrite);
    return {
      text: `Added ${added} annotation${added === 1 ? '' : 's'} → ${r.out} (${humanBytes(r.bytes)})\n  ${summary.join('\n  ')}${notFound.length ? `\nNot found: ${notFound.map((t) => JSON.stringify(t)).join(', ')}` : ''}\nThey are real comments: viewers show them in the comments panel and can edit or delete them. Use action "flatten" to make them permanent.`,
      data: { output_file: r.out, added, not_found: notFound },
    };
  },
});

export const PDF_ANNOTATE_TOOLS = [pdfAnnotate];
