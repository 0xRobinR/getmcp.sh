import { mkdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import type * as ExcelJSNs from 'exceljs';
import { defineTool } from '../registry.js';
import { MAX_INLINE_CHARS, expandPath, resolveInputPath, writeOutputFile } from '../lib/io.js';
import { humanBytes, outputPathFor } from '../lib/image.js';
import { type Row, cellText, checkUnzippedSize, loadRows, readOffice, safeFileName } from '../lib/office.js';

type Workbook = ExcelJSNs.Workbook;
type Worksheet = ExcelJSNs.Worksheet;
const MAX_ROWS = 1_048_575;

async function excel() {
  return (await import('exceljs')).default;
}

async function openBook(path: string): Promise<Workbook> {
  const buf = readOffice(path, ['.xlsx', '.xlsm']);
  await checkUnzippedSize(buf);
  const wb = new (await excel()).Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch (e) {
    throw new Error(`Cannot read ${basename(path)}: ${(e as Error).message}. It may be password-protected or damaged.`);
  }
  return wb;
}

function pickSheets(wb: Workbook, sheet: string | number | undefined, all: boolean): Worksheet[] {
  if (all) return wb.worksheets;
  if (sheet === undefined) {
    const first = wb.worksheets.find((w) => w.state === 'visible') ?? wb.worksheets[0];
    if (!first) throw new Error('The workbook has no sheets.');
    return [first];
  }
  const ws = typeof sheet === 'number' ? wb.worksheets[sheet - 1] : wb.getWorksheet(sheet) ?? wb.worksheets.find((w) => w.name.toLowerCase() === String(sheet).toLowerCase());
  if (!ws) throw new Error(`No sheet ${JSON.stringify(sheet)}. Sheets: ${wb.worksheets.map((w) => w.name).join(', ')}.`);
  return [ws];
}

/** Sheet cells as rows of plain values (formulas give their last calculated result). */
function sheetValues(ws: Worksheet, o: { skipTotals?: boolean } = {}): unknown[][] {
  const out: unknown[][] = [];
  ws.eachRow({ includeEmpty: true }, (row, n) => {
    // A totals row (SUBTOTAL formulas, as getmcp writes them) is not data.
    if (o.skipTotals && n > 1 && (row.values as unknown[]).some((v) => typeof v === 'object' && v !== null && /^SUBTOTAL\(\s*(9|109)\s*,/i.test(String((v as { formula?: string }).formula ?? '')))) return;
    const vals = (row.values as unknown[]).slice(1).map(cellText);
    out[n - 1] = vals;
  });
  for (let i = 0; i < out.length; i++) out[i] ??= [];
  if (o.skipTotals) for (let i = out.length - 1; i > 0; i--) if (!out[i]!.length) out.splice(i, 1);
  while (out.length && out[out.length - 1]!.every((v) => v === '' || v === undefined)) out.pop();
  return out;
}

function toObjects(values: unknown[][]): Row[] {
  const head = (values[0] ?? []).map((h, i) => String(h ?? '').trim() || `Column ${i + 1}`);
  const seen = new Map<string, number>();
  const keys = head.map((h) => { const n = (seen.get(h) ?? 0) + 1; seen.set(h, n); return n > 1 ? `${h} ${n}` : h; });
  return values.slice(1).filter((r) => r.some((v) => v !== '' && v !== undefined)).map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

function csvOf(values: unknown[][]): string {
  const q = (v: unknown) => {
    const s = v === undefined || v === null ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const width = Math.max(0, ...values.map((r) => r.length));
  return values.map((r) => Array.from({ length: width }, (_, i) => q(r[i])).join(',')).join('\n');
}

// ---------------------------------------------------------------- writing

const FORMATS: Record<string, string> = {
  number: '#,##0.##',
  integer: '#,##0',
  decimal2: '#,##0.00',
  percent: '0.0%',
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm',
  // Indian grouping (12,34,567.00) needs conditional sections in Excel's format language.
  inr: '[>=10000000]"₹"##\\,##\\,##\\,##0.00;[>=100000]"₹"##\\,##\\,##0.00;"₹"#,##0.00',
  indian: '[>=10000000]##\\,##\\,##\\,##0.00;[>=100000]##\\,##\\,##0.00;#,##0.00',
  usd: '"$"#,##0.00',
  eur: '"€"#,##0.00',
  gbp: '"£"#,##0.00',
  text: '@',
};

/** A cell value from text: numbers and ISO dates become real numbers and dates; codes with leading zeros stay text. */
function typed(v: unknown, formulas: boolean): unknown {
  if (typeof v !== 'string') return v ?? null;
  const s = v.trim();
  if (formulas && s.startsWith('=') && s.length > 1) return { formula: s.slice(1) };
  if (/^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(s)) return Number(s);
  if (/^-?\d{1,3}(,\d{2,3})+(\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const d = new Date(`${s}T00:00:00Z`); if (!Number.isNaN(+d)) return d; }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(s)) { const d = new Date(`${s.replace(' ', 'T')}Z`); if (!Number.isNaN(+d)) return d; }
  return v;
}

interface SheetSpec { name: string; rows: Row[] }
interface Style { header: boolean; freeze: boolean; filter: boolean; formulas: boolean; formats: Record<string, string>; totals: string[] }

function addSheet(wb: Workbook, spec: SheetSpec, st: Style): Worksheet {
  const keys = [...new Set(spec.rows.flatMap((r) => Object.keys(r)))];
  if (spec.rows.length > MAX_ROWS) throw new Error(`Sheet "${spec.name}" would have ${spec.rows.length} rows; Excel's limit is ${MAX_ROWS}.`);
  const ws = wb.addWorksheet(sheetName(spec.name, wb), { views: st.freeze && keys.length ? [{ state: 'frozen', ySplit: 1 }] : [] });
  ws.columns = keys.map((k) => ({ header: k, key: k }));
  // A column with codes such as 011001 or 0098 stays text throughout (PIN codes, IDs, phone numbers).
  const asText = new Set(keys.filter((k) => !st.formats[k] && spec.rows.some((r) => typeof r[k] === 'string' && /^0\d+$/.test((r[k] as string).trim()))));
  for (const r of spec.rows) ws.addRow(Object.fromEntries(keys.map((k) => [k, asText.has(k) ? (r[k] === undefined || r[k] === null ? null : String(r[k])) : typed(r[k], st.formulas)])));
  const last = ws.rowCount;
  keys.forEach((k, i) => {
    const col = ws.getColumn(i + 1);
    const f = st.formats[k];
    if (f) col.numFmt = FORMATS[f] ?? f;
    else if (asText.has(k)) col.numFmt = '@';
    else {
      const vals = spec.rows.map((r) => typed(r[k], false));
      if (vals.some((v) => v instanceof Date)) col.numFmt = FORMATS.date!;
      else if (vals.length && vals.every((v) => typeof v === 'number' || v === null || v === '') && vals.some((v) => typeof v === 'number' && !Number.isInteger(v))) col.numFmt = FORMATS.decimal2!;
    }
    let w = k.length;
    ws.getColumn(i + 1).eachCell({ includeEmpty: false }, (c) => { w = Math.max(w, displayLen(c.value)); });
    col.width = Math.min(60, Math.max(8, w + 2));
  });
  if (st.totals.length && spec.rows.length) {
    const tr = ws.addRow({});
    tr.getCell(1).value = 'Total';
    for (const t of st.totals) {
      const i = keys.indexOf(t);
      if (i < 0) throw new Error(`totals: no column "${t}". Columns: ${keys.join(', ')}.`);
      const L = ws.getColumn(i + 1).letter;
      // The sum is stored with the formula, so readers that do not calculate still see it.
      const sum = spec.rows.reduce((acc, r) => { const v = typed(r[t], false); return acc + (typeof v === 'number' ? v : 0); }, 0);
      tr.getCell(i + 1).value = { formula: `SUBTOTAL(109,${L}2:${L}${last})`, result: Math.round(sum * 1e6) / 1e6 } as ExcelJSNs.CellFormulaValue;
    }
    tr.font = { bold: true };
    tr.eachCell((c) => { c.border = { top: { style: 'thin' } }; });
  }
  if (st.header && keys.length) {
    const h = ws.getRow(1);
    h.font = { bold: true };
    h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }; c.border = { bottom: { style: 'thin', color: { argb: 'FF9CA3AF' } } }; });
  }
  if (st.filter && keys.length && spec.rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: last, column: keys.length } };
  return ws;
}

function displayLen(v: unknown): number {
  const t = cellText(v);
  if (t instanceof Date) return 10;
  if (typeof t === 'number') return t.toLocaleString('en-IN', { maximumFractionDigits: 2 }).length + 2;
  return Math.max(...String(t ?? '').split('\n').map((l) => l.length));
}

/** Excel sheet names: 31 characters, none of []:*?/\, unique. */
function sheetName(s: string, wb: Workbook): string {
  const base = (s.replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim() || 'Sheet').slice(0, 31);
  let name = base;
  for (let n = 2; wb.worksheets.some((w) => w.name.toLowerCase() === name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  return name;
}

async function saveBook(wb: Workbook, out: string, overwrite: boolean): Promise<number> {
  wb.creator = 'getmcp';
  wb.calcProperties = { fullCalcOnLoad: true };
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  writeOutputFile(out, buf, overwrite);
  return buf.length;
}

/** Rows from any input the tool accepts: .xlsx (a sheet), .csv/.tsv/.json/.ndjson. */
async function rowsFrom(path: string, sheet?: string | number): Promise<{ name: string; rows: Row[] }[]> {
  const ext = extname(path).toLowerCase();
  if (ext === '.xlsx' || ext === '.xlsm') {
    const wb = await openBook(path);
    return pickSheets(wb, sheet, false).map((ws) => ({ name: ws.name, rows: toObjects(sheetValues(ws, { skipTotals: true })) }));
  }
  return [{ name: basename(path, ext), rows: (await loadRows({ data_file: path }))! }];
}

const styleArgs = {
  header_style: z.boolean().default(true).describe('Bold, shaded header row.'),
  freeze_header: z.boolean().default(true),
  filter: z.boolean().default(true).describe('Add filter buttons to the header.'),
  formats: z.record(z.string(), z.string()).default({}).describe(`Number formats by column name: ${Object.keys(FORMATS).join(', ')} (inr = ₹ with Indian grouping), or an Excel format code such as "0.000".`),
  totals: z.array(z.string()).default([]).describe('Columns to total in a last row (a live SUBTOTAL formula, so filtering keeps it right).'),
  formulas: z.boolean().default(false).describe('Treat text starting with = as a formula. Off by default, so data cannot inject formulas.'),
};

export const excelTool = defineTool({
  name: 'excel',
  title: 'Work with Excel spreadsheets',
  category: 'office',
  description:
    'Excel (.xlsx) files without Excel. info: sheets, sizes, header row, formulas, merged cells. to_csv / to_json: a sheet (or all) as CSV or JSON (formulas give their saved results; dates as ISO). create: a formatted .xlsx from rows, a CSV/JSON file, or several sheets: bold frozen header with filters, sensible column widths, real numbers and dates, number formats per column (₹ with Indian grouping, $, %, dates…) and live totals. merge: several workbooks/CSVs into one, a sheet each or stacked into one sheet with a source column. split: one sheet into a sheet (or a file) per value of a column, e.g. per region. Old .xls files are not supported.',
  input: {
    op: z.enum(['info', 'to_csv', 'to_json', 'create', 'merge', 'split']),
    file: z.string().optional().describe('The .xlsx (info, to_csv, to_json, split), or a CSV/JSON file to turn into .xlsx (create).'),
    files: z.array(z.string()).optional().describe('merge: .xlsx, .csv or .json files, in order.'),
    sheet: z.union([z.string(), z.number().int().min(1)]).optional().describe('Sheet name or number (1 = first). Default: the first visible sheet.'),
    all_sheets: z.boolean().default(false).describe('to_csv / to_json: every sheet (CSV: one file per sheet).'),
    rows: z.array(z.record(z.string(), z.unknown())).optional().describe('create: the data, as objects (keys become the header).'),
    sheets: z.array(z.object({ name: z.string(), rows: z.array(z.record(z.string(), z.unknown())) })).optional().describe('create: several sheets.'),
    sheet_name: z.string().optional().describe('create / merge stack: name of the sheet.'),
    mode: z.enum(['sheets', 'stack', 'files']).optional().describe('merge: sheets (default, one per input) or stack (all rows in one sheet). split: sheets (default, in one workbook) or files (one .xlsx each).'),
    by: z.string().optional().describe('split: the column whose values divide the rows.'),
    ...styleArgs,
    output_file: z.string().optional(),
    output_dir: z.string().optional(),
    overwrite: z.boolean().default(false),
  },
  selftest: (tmp) => ({ op: 'create', rows: [{ Item: 'Tea', Amount: 10.5 }, { Item: 'Coffee', Amount: 12 }], formats: { Amount: 'inr' }, totals: ['Amount'], output_file: `${tmp}/test.xlsx` }),
  example: { op: 'split', file: '~/Documents/sales-2026.xlsx', by: 'Region', mode: 'sheets', all_sheets: false, header_style: true, freeze_header: true, filter: true, formats: { Amount: 'inr' }, totals: ['Amount'], formulas: false, overwrite: false },
  async run(a) {
    const st: Style = { header: a.header_style, freeze: a.freeze_header, filter: a.filter, formulas: a.formulas, formats: a.formats, totals: a.totals };
    const needFile = () => resolveInputPath(a.file ?? (() => { throw new Error('Give the spreadsheet as file.'); })());

    switch (a.op) {
      case 'info': {
        const path = needFile();
        const wb = await openBook(path);
        const sheets = wb.worksheets.map((ws) => {
          let formulas = 0;
          ws.eachRow((r) => r.eachCell((c) => { if (c.type === ExcelTypeFormula) formulas++; }));
          const vals = sheetValues(ws);
          return { name: ws.name, state: ws.state, rows: vals.length, columns: Math.max(0, ...vals.map((r) => r.length)), header: (vals[0] ?? []).map((v) => String(v ?? '')), formulas, merged: Object.keys((ws as unknown as { _merges?: Record<string, unknown> })._merges ?? {}).length };
        });
        const lines = sheets.map((s) => `- ${s.name}${s.state !== 'visible' ? ` (${s.state})` : ''}: ${s.rows.toLocaleString('en')} rows × ${s.columns} columns${s.formulas ? `, ${s.formulas} formulas` : ''}${s.merged ? `, ${s.merged} merged ranges` : ''}${s.header.length ? `\n  Header: ${s.header.slice(0, 20).join(' | ')}${s.header.length > 20 ? ' …' : ''}` : ''}`);
        return { text: `${basename(path)}: ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}${wb.creator ? `, created by ${wb.creator}` : ''}${wb.modified ? `, modified ${wb.modified.toISOString().slice(0, 10)}` : ''}.\n${lines.join('\n')}`, data: { sheets } };
      }

      case 'to_csv':
      case 'to_json': {
        const path = needFile();
        const wb = await openBook(path);
        const list = pickSheets(wb, a.sheet, a.all_sheets);
        const json = a.op === 'to_json';
        if (json) {
          const obj = list.length === 1 ? toObjects(sheetValues(list[0]!, { skipTotals: true })) : Object.fromEntries(list.map((ws) => [ws.name, toObjects(sheetValues(ws, { skipTotals: true }))]));
          const body = JSON.stringify(obj, null, 2);
          const count = list.reduce((s, ws) => s + Math.max(0, sheetValues(ws, { skipTotals: true }).length - 1), 0);
          if (a.output_file || body.length > MAX_INLINE_CHARS) {
            const out = a.output_file ? expandPath(a.output_file) : outputPathFor(path, { overwrite: a.overwrite, output_dir: a.output_dir }, { suffix: '', ext: '.json', multi: false });
            writeOutputFile(out, body, a.overwrite);
            return { text: `Saved ${count.toLocaleString('en')} rows from ${list.map((w) => w.name).join(', ')} to ${out}.`, data: { file: out, rows: count } };
          }
          return { text: body, data: { rows: count } };
        }
        if (list.length === 1 && !a.all_sheets) {
          const body = csvOf(sheetValues(list[0]!));
          if (a.output_file || a.output_dir || body.length > MAX_INLINE_CHARS) {
            const out = a.output_file ? expandPath(a.output_file) : outputPathFor(path, { overwrite: a.overwrite, output_dir: a.output_dir }, { suffix: '', ext: '.csv', multi: false });
            writeOutputFile(out, body, a.overwrite);
            return { text: `Saved sheet "${list[0]!.name}" to ${out}.`, data: { file: out } };
          }
          return { text: body };
        }
        const dir = a.output_dir ? expandPath(a.output_dir) : dirname(path);
        const stem = basename(path, extname(path));
        const saved = list.map((ws) => writeOutputFile(join(dir, `${stem} - ${safeFileName(ws.name, 'sheet')}.csv`), csvOf(sheetValues(ws)), a.overwrite));
        return { text: `Saved ${saved.length} CSV files:\n${saved.map((s) => `  ${s}`).join('\n')}`, data: { files: saved } };
      }

      case 'create': {
        const specs: SheetSpec[] = a.sheets ? a.sheets.map((s) => ({ name: s.name, rows: s.rows }))
          : a.rows ? [{ name: a.sheet_name ?? 'Sheet1', rows: a.rows }]
          : a.file ? (await rowsFrom(resolveInputPath(a.file), a.sheet)).map((s) => ({ ...s, name: a.sheet_name ?? s.name }))
          : [];
        if (!specs.length) throw new Error('Give rows, sheets, or a CSV/JSON file.');
        const out = a.output_file ? (extname(a.output_file) ? expandPath(a.output_file) : `${expandPath(a.output_file)}.xlsx`) : a.file ? outputPathFor(resolveInputPath(a.file), a, { suffix: '', ext: '.xlsx', multi: false }) : undefined;
        if (!out) throw new Error('Give output_file (where to save the .xlsx).');
        const wb = new (await excel()).Workbook();
        for (const s of specs) addSheet(wb, s, st);
        const bytes = await saveBook(wb, out, a.overwrite);
        return { text: `Saved ${out} (${humanBytes(bytes)}): ${specs.map((s) => `"${s.name}" ${s.rows.length.toLocaleString('en')} rows`).join(', ')}.`, data: { file: out, sheets: specs.map((s) => ({ name: s.name, rows: s.rows.length })) } };
      }

      case 'merge': {
        const paths = (a.files ?? []).map(resolveInputPath);
        if (paths.length < 2) throw new Error('Give at least two files to merge.');
        const mode = a.mode ?? 'sheets';
        if (mode === 'files') throw new Error('merge mode is sheets or stack.');
        const wb = new (await excel()).Workbook();
        let total = 0;
        if (mode === 'stack') {
          const all: Row[] = [];
          for (const p of paths) for (const s of await rowsFrom(p, a.sheet)) for (const r of s.rows) all.push({ Source: paths.length > 1 ? `${basename(p)}${s.name !== basename(p, extname(p)) ? ` / ${s.name}` : ''}` : s.name, ...r });
          total = all.length;
          addSheet(wb, { name: a.sheet_name ?? 'Combined', rows: all }, st);
        } else {
          for (const p of paths) for (const s of await rowsFrom(p, a.sheet)) {
            total += s.rows.length;
            addSheet(wb, { name: paths.length > 1 && extname(p).toLowerCase().startsWith('.xls') ? `${basename(p, extname(p))} ${s.name}` : s.name, rows: s.rows }, st);
          }
        }
        const out = a.output_file ? expandPath(a.output_file) : join(a.output_dir ? expandPath(a.output_dir) : dirname(paths[0]!), 'merged.xlsx');
        const bytes = await saveBook(wb, out, a.overwrite);
        return { text: `Saved ${out} (${humanBytes(bytes)}): ${total.toLocaleString('en')} rows from ${paths.length} files, ${mode === 'stack' ? 'stacked in one sheet with a Source column' : `${wb.worksheets.length} sheets`}.`, data: { file: out, rows: total, sheets: wb.worksheets.map((w) => w.name) } };
      }

      case 'split': {
        const path = needFile();
        if (!a.by) throw new Error('Give by: the column to split on.');
        const [src] = await rowsFrom(path, a.sheet);
        const rows = src!.rows;
        const key = Object.keys(rows[0] ?? {}).find((k) => k.toLowerCase() === a.by!.toLowerCase());
        if (!key) throw new Error(`No column "${a.by}". Columns: ${Object.keys(rows[0] ?? {}).join(', ')}.`);
        const groups = new Map<string, Row[]>();
        for (const r of rows) { const v = String(cellText(r[key]) ?? '').trim() || '(blank)'; (groups.get(v) ?? groups.set(v, []).get(v)!).push(r); }
        if (groups.size > 500) throw new Error(`"${key}" has ${groups.size} different values; the limit is 500 groups.`);
        const stem = basename(path, extname(path));
        if ((a.mode ?? 'sheets') === 'files') {
          const dir = a.output_dir ? expandPath(a.output_dir) : join(dirname(path), `${stem} by ${safeFileName(key, 'group')}`);
          mkdirSync(dir, { recursive: true });
          const saved: string[] = [];
          for (const [v, rs] of groups) {
            const wb = new (await excel()).Workbook();
            addSheet(wb, { name: v, rows: rs }, st);
            const out = join(dir, `${safeFileName(v, 'blank')}.xlsx`);
            await saveBook(wb, out, a.overwrite);
            saved.push(out);
          }
          return { text: `Split ${rows.length.toLocaleString('en')} rows by ${key} into ${saved.length} files in ${dir}:\n${[...groups].slice(0, 15).map(([v, rs]) => `  ${v}: ${rs.length}`).join('\n')}${groups.size > 15 ? `\n  … ${groups.size - 15} more` : ''}`, data: { dir, files: saved } };
        }
        const wb = new (await excel()).Workbook();
        for (const [v, rs] of groups) addSheet(wb, { name: v, rows: rs }, st);
        const out = a.output_file ? expandPath(a.output_file) : outputPathFor(path, a, { suffix: `by-${safeFileName(key, 'group').toLowerCase().replace(/\s+/g, '-')}`, ext: '.xlsx', multi: false });
        const bytes = await saveBook(wb, out, a.overwrite);
        return { text: `Saved ${out} (${humanBytes(bytes)}): ${rows.length.toLocaleString('en')} rows split by ${key} into ${groups.size} sheets:\n${[...groups].slice(0, 15).map(([v, rs]) => `  ${v}: ${rs.length}`).join('\n')}${groups.size > 15 ? `\n  … ${groups.size - 15} more` : ''}`, data: { file: out, groups: Object.fromEntries([...groups].map(([v, rs]) => [v, rs.length])) } };
      }
    }
  },
});

/** ExcelJS ValueType.Formula (kept as a number so the library loads only when used). */
const ExcelTypeFormula = 6;

export const EXCEL_TOOLS = [excelTool];
