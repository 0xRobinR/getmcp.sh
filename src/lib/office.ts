// Shared helpers for the office tools: reading .docx/.xlsx (zip) safely and loading rows for merges.
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { humanBytes } from './image.js';
import { resolveInputPath } from './io.js';

export const MAX_OFFICE_BYTES = 100 * 1024 * 1024;
/** Uncompressed limit, so a small "zip bomb" cannot exhaust memory. */
export const MAX_UNZIPPED_BYTES = 600 * 1024 * 1024;

export function readOffice(path: string, exts: string[]): Buffer {
  const p = resolveInputPath(path);
  const ext = extname(p).toLowerCase();
  if (!exts.includes(ext)) {
    if (ext === '.doc' || ext === '.xls') throw new Error(`${p} is in the old binary ${ext} format. Save it as ${ext}x in Word/Excel or LibreOffice first.`);
    throw new Error(`${p}: expected ${exts.join(' or ')}.`);
  }
  const size = statSync(p).size;
  if (size > MAX_OFFICE_BYTES) throw new Error(`${p} is ${humanBytes(size)}; the limit is ${humanBytes(MAX_OFFICE_BYTES)}.`);
  const buf = readFileSync(p);
  if (buf.subarray(0, 2).toString('latin1') !== 'PK') throw new Error(`${p} is not a valid ${ext} file (it is not a zip package). It may be password-protected or damaged.`);
  return buf;
}

/** Refuse a package whose contents would expand beyond MAX_UNZIPPED_BYTES (nothing is decompressed). */
export async function checkUnzippedSize(buf: Uint8Array): Promise<void> {
  const { unzipSync } = await import('fflate');
  let total = 0;
  unzipSync(buf, { filter: (f) => { total += f.originalSize; return false; } });
  if (total > MAX_UNZIPPED_BYTES) throw new Error(`The file expands to more than ${humanBytes(MAX_UNZIPPED_BYTES)}; refusing to open it.`);
}

/** Unzip an Office package, refusing archives that expand beyond MAX_UNZIPPED_BYTES. */
export async function unzipOffice(buf: Uint8Array): Promise<Record<string, Uint8Array>> {
  const { unzipSync } = await import('fflate');
  let total = 0;
  return unzipSync(buf, {
    filter: (f) => {
      total += f.originalSize;
      if (total > MAX_UNZIPPED_BYTES) throw new Error(`The file expands to more than ${humanBytes(MAX_UNZIPPED_BYTES)}; refusing to open it.`);
      return true;
    },
  });
}

export const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const xmlUnescape = (s: string) =>
  s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    if (k === 'amp') return '&';
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });

export type Row = Record<string, unknown>;

/** Rows from inline data, or a CSV/TSV/JSON/NDJSON file. */
export async function loadRows(a: { rows?: Row[]; data_file?: string }): Promise<Row[] | undefined> {
  if (a.rows) return a.rows;
  if (!a.data_file) return undefined;
  const p = resolveInputPath(a.data_file);
  const ext = extname(p).toLowerCase();
  const text = readFileSync(p, 'utf8').replace(/^﻿/, '');
  if (ext === '.json') {
    const v = JSON.parse(text) as unknown;
    if (!Array.isArray(v)) throw new Error(`${p} should hold a JSON array of objects.`);
    return v as Row[];
  }
  if (ext === '.ndjson' || ext === '.jsonl') return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as Row);
  if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    const Papa = (await import('papaparse')).default;
    const r = Papa.parse<Row>(text, { header: true, skipEmptyLines: 'greedy', delimiter: ext === '.tsv' ? '\t' : '', transformHeader: (h) => h.trim() });
    if (r.errors.length && !r.data.length) throw new Error(`Could not read ${p}: ${r.errors[0]!.message}`);
    return r.data;
  }
  if (ext === '.xlsx') {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(readOffice(p, ['.xlsx']) as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new Error(`${p} has no sheets.`);
    const head: string[] = [];
    const rows: Row[] = [];
    ws.eachRow((row, n) => {
      const vals = (row.values as unknown[]).slice(1).map(cellText);
      if (n === 1) vals.forEach((v, i) => (head[i] = String(v ?? '').trim()));
      else rows.push(Object.fromEntries(head.map((h, i) => [h, vals[i] ?? ''])));
    });
    return rows;
  }
  throw new Error(`${p}: data_file should be .csv, .tsv, .json, .ndjson or .xlsx.`);
}

/** A readable value for an ExcelJS cell value (formulas give their cached result). */
export function cellText(v: unknown): unknown {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().replace(/T00:00:00\.000Z$/, '');
  if (typeof v === 'object') {
    const o = v as { result?: unknown; text?: unknown; richText?: { text: string }[]; hyperlink?: string; error?: string; formula?: string };
    if (o.richText) return o.richText.map((r) => r.text).join('');
    if ('result' in o) return cellText(o.result);
    if (o.formula !== undefined) return '';
    if (o.text !== undefined) return cellText(o.text);
    if (o.error) return o.error;
  }
  return v;
}

/** Look up a dotted key (customer.name) in a row. */
export function lookup(row: Row, key: string): unknown {
  if (key in row) return row[key];
  let cur: unknown = row;
  for (const part of key.split('.')) {
    if (cur === null || typeof cur !== 'object' || !(part in (cur as Row))) return undefined;
    cur = (cur as Row)[part];
  }
  return cur;
}

/** File-name-safe text. */
export function safeFileName(s: string, fallback: string): string {
  const t = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/[ .]+$/, '').slice(0, 150);
  return t || fallback;
}
