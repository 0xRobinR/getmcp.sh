import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, fmt, outputFile, readTextInput, textInput } from '../lib/io.js';
import { convertCase } from './text.js';
import { runRegex } from '../lib/safe-regex.js';

// ---------------------------------------------------------------- CSV helpers

export interface Table {
  headers: string[];
  rows: string[][];
  delimiter: string;
}

export async function readCsv(text: string, delimiter?: string): Promise<Table> {
  const Papa = (await import('papaparse')).default;
  const res = Papa.parse<string[]>(text.replace(/^﻿/, ''), { header: false, skipEmptyLines: false, delimiter: delimiter ?? '' });
  const all = res.data;
  while (all.length && all[all.length - 1]!.every((c) => c === '')) all.pop();
  if (!all.length) throw new Error('The CSV is empty.');
  const headers = all[0]!.map((h, i) => h.trim() || `column_${i + 1}`);
  return { headers, rows: all.slice(1), delimiter: res.meta.delimiter };
}

export async function writeCsv(t: Pick<Table, 'headers' | 'rows'>, delimiter = ','): Promise<string> {
  const Papa = (await import('papaparse')).default;
  return Papa.unparse([t.headers, ...t.rows], { delimiter }) + '\n';
}

const isNum = (s: string) => /^\s*[-+]?(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][-+]?\d+)?\s*$/.test(s) && /\d/.test(s);
const toNum = (s: string) => Number(s.replace(/,/g, ''));
const isEmpty = (s: string | undefined) => s === undefined || s.trim() === '' || /^(null|na|n\/a|nan|none|-)$/i.test(s.trim());

function colIndex(t: Table, name: string): number {
  let i = t.headers.indexOf(name);
  if (i === -1) i = t.headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  if (i === -1 && /^\d+$/.test(name) && Number(name) >= 1 && Number(name) <= t.headers.length) i = Number(name) - 1;
  if (i === -1) throw new Error(`No column "${name}". Columns: ${t.headers.join(', ')}`);
  return i;
}

function detectType(values: string[]): string {
  const present = values.filter((v) => !isEmpty(v));
  if (!present.length) return 'empty';
  if (present.every((v) => /^(true|false|yes|no)$/i.test(v.trim()))) return 'boolean';
  if (present.every(isNum)) return present.every((v) => Number.isInteger(toNum(v))) ? 'integer' : 'number';
  if (present.every((v) => /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v.trim()))) return 'date';
  if (present.every((v) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(v.trim()))) return 'email';
  return 'text';
}

/** Render rows as an aligned plain-text table for previews. */
export function textTable(headers: string[], rows: string[][], maxWidth = 30): string {
  const cut = (s: string) => (s.length > maxWidth ? s.slice(0, maxWidth - 1) + '…' : s);
  const widths = headers.map((h, i) => Math.max(cut(h).length, ...rows.map((r) => cut(r[i] ?? '').length)));
  const line = (cells: string[]) => cells.map((c, i) => cut(c ?? '').padEnd(widths[i]!)).join(' │ ');
  return [line(headers), widths.map((w) => '─'.repeat(w)).join('─┼─'), ...rows.map(line)].join('\n');
}

// ---------------------------------------------------------------- statistics

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

export function describe(values: number[], percentiles: number[] = []) {
  const n = values.length;
  if (!n) throw new Error('No numbers to analyse.');
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((s, v) => s + v, 0);
  const mean = sum / n;
  const sq = values.reduce((s, v) => s + (v - mean) ** 2, 0);
  const popVar = sq / n;
  const sampleVar = n > 1 ? sq / (n - 1) : NaN;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const maxCount = Math.max(...counts.values());
  const mode = maxCount > 1 ? [...counts.entries()].filter(([, c]) => c === maxCount).map(([v]) => v).sort((a, b) => a - b) : [];
  const q1 = percentile(sorted, 25);
  const q3 = percentile(sorted, 75);
  const iqr = q3 - q1;
  const sd = Math.sqrt(sampleVar);
  const skew = n > 2 && sd > 0 ? (n / ((n - 1) * (n - 2))) * values.reduce((s, v) => s + ((v - mean) / sd) ** 3, 0) : NaN;
  const allPositive = values.every((v) => v > 0);
  return {
    count: n,
    sum,
    mean,
    median: percentile(sorted, 50),
    mode,
    min: sorted[0]!,
    max: sorted[n - 1]!,
    range: sorted[n - 1]! - sorted[0]!,
    std_dev_sample: sd,
    std_dev_population: Math.sqrt(popVar),
    variance_sample: sampleVar,
    variance_population: popVar,
    q1,
    q3,
    iqr,
    skewness: skew,
    geometric_mean: allPositive ? Math.exp(values.reduce((s, v) => s + Math.log(v), 0) / n) : NaN,
    harmonic_mean: allPositive ? n / values.reduce((s, v) => s + 1 / v, 0) : NaN,
    outliers: values.filter((v) => v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr),
    percentiles: Object.fromEntries(percentiles.map((p) => [`p${p}`, percentile(sorted, p)])),
  };
}

export const statistics = defineTool({
  name: 'statistics',
  title: 'Descriptive statistics',
  category: 'data',
  description:
    'Descriptive statistics for a list of numbers (or numbers found in text, or a CSV column): count, sum, mean, median, mode, min/max, range, standard deviation and variance (sample and population), quartiles, IQR, skewness, geometric/harmonic mean, outliers, any percentiles, and z-scores.',
  input: {
    values: z.array(z.number()).optional().describe('The numbers.'),
    ...textInput,
    column: z.string().optional().describe('If the text/file is CSV: column name (or 1-based number) to analyse.'),
    percentiles: z.array(z.number().min(0).max(100)).default([5, 10, 90, 95, 99]),
    z_score_of: z.array(z.number()).default([]).describe('Values to compute z-scores for.'),
  },
  example: { values: [2, 4, 4, 4, 5, 5, 7, 9], percentiles: [90], z_score_of: [9] },
  async run(args) {
    let values = args.values;
    if (!values) {
      const text = readTextInput(args);
      if (args.column) {
        const t = await readCsv(text);
        const i = colIndex(t, args.column);
        values = t.rows.map((r) => r[i] ?? '').filter((v) => !isEmpty(v) && isNum(v)).map(toNum);
      } else values = (text.match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/g) ?? []).map(Number);
    }
    const s = describe(values, args.percentiles);
    const f = (n: number) => (Number.isNaN(n) ? 'n/a' : fmt(n, 6));
    const lines = [
      `Count: ${s.count}   Sum: ${f(s.sum)}`,
      `Mean: ${f(s.mean)}   Median: ${f(s.median)}   Mode: ${s.mode.length ? s.mode.map(f).join(', ') : 'none (all values unique)'}`,
      `Min: ${f(s.min)}   Max: ${f(s.max)}   Range: ${f(s.range)}`,
      `Std dev: ${f(s.std_dev_sample)} (sample), ${f(s.std_dev_population)} (population)`,
      `Variance: ${f(s.variance_sample)} (sample), ${f(s.variance_population)} (population)`,
      `Q1: ${f(s.q1)}   Q3: ${f(s.q3)}   IQR: ${f(s.iqr)}   Skewness: ${f(s.skewness)}`,
      `Geometric mean: ${f(s.geometric_mean)}   Harmonic mean: ${f(s.harmonic_mean)}`,
      `Percentiles: ${Object.entries(s.percentiles).map(([k, v]) => `${k}=${f(v)}`).join('  ') || 'none requested'}`,
      `Outliers (1.5×IQR): ${s.outliers.length ? s.outliers.map(f).join(', ') : 'none'}`,
    ];
    const z = args.z_score_of.map((v) => ({ value: v, z: (v - s.mean) / s.std_dev_sample }));
    if (z.length) lines.push(`Z-scores: ${z.map((x) => `${f(x.value)} → ${f(x.z)}`).join('  ')}`);
    return { text: lines.join('\n'), data: { ...s, z_scores: z } };
  },
});

// ---------------------------------------------------------------- csv_tool

const CSV_OPS = ['preview', 'analyze', 'clean', 'dedupe', 'missing', 'fill_missing', 'drop_missing', 'split_column', 'merge_columns', 'sort', 'filter', 'select', 'validate', 'change_delimiter'] as const;
const FILTER_OPS = ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with', 'gt', 'gte', 'lt', 'lte', 'regex', 'empty', 'not_empty'] as const;

export const csvTool = defineTool({
  name: 'csv_tool',
  title: 'CSV toolkit',
  category: 'data',
  description: [
    'Work with CSV/TSV data (delimiter auto-detected).',
    'preview (first rows as a table), analyze (column types, missing and unique counts, numeric summaries),',
    'clean (trim cells, drop empty rows/columns, normalise headers to snake_case, dedupe), dedupe (by all or some columns),',
    'missing (report empty cells), fill_missing (with a value, or the column mean/median/mode), drop_missing,',
    'split_column (by a delimiter into new columns), merge_columns, sort (numbers sort numerically), filter (equals, contains, gt, lt, regex, empty…),',
    'select (keep/reorder/rename columns), validate (rows with the wrong number of fields), change_delimiter.',
  ].join(' '),
  input: {
    ...textInput,
    op: z.enum(CSV_OPS),
    columns: z.array(z.string()).optional().describe('Columns to act on (names or 1-based numbers). dedupe/missing/drop_missing/fill_missing/merge_columns/select/sort.'),
    column: z.string().optional().describe('Single column for split_column or filter.'),
    descending: z.boolean().default(false).describe('sort: largest first.'),
    filter_op: z.enum(FILTER_OPS).default('equals'),
    value: z.string().optional().describe('filter: value to compare. fill_missing: fill value (or "mean", "median", "mode").'),
    case_insensitive: z.boolean().default(true).describe('filter/dedupe: ignore case.'),
    separator: z.string().default(' ').describe('split_column: delimiter to split on. merge_columns: text placed between values.'),
    new_columns: z.array(z.string()).optional().describe('split_column: names for the new columns. merge_columns: [name of merged column]. select: new names in the same order as `columns`.'),
    keep_original: z.boolean().default(false).describe('split_column/merge_columns: keep the source column(s).'),
    delimiter: z.enum([',', ';', '\t', '|']).optional().describe('Input delimiter (default: auto-detect).'),
    output_delimiter: z.enum([',', ';', '\t', '|']).optional().describe('Output delimiter (default: same as input; change_delimiter needs it).'),
    rows: z.number().int().min(1).max(1000).default(10).describe('preview: number of rows.'),
    ...outputFile,
  },
  example: { text: 'name,age\nAnn,31\nBo,\nAnn,31\n', op: 'analyze', descending: false, filter_op: 'equals', case_insensitive: true, separator: ' ', keep_original: false, rows: 10, overwrite: false },
  async run(args) {
    const t = await readCsv(readTextInput(args), args.delimiter);
    const outDelim = args.output_delimiter ?? t.delimiter;
    const cols = (names?: string[]) => (names?.length ? names.map((n) => colIndex(t, n)) : t.headers.map((_, i) => i));
    const finish = async (headers: string[], rows: string[][], summary: string) => deliver(await writeCsv({ headers, rows }, outDelim), args, summary);
    const n = t.rows.length;

    switch (args.op) {
      case 'preview': {
        return { text: `${n} row(s) × ${t.headers.length} column(s). Showing ${Math.min(args.rows, n)}:\n\n${textTable(t.headers, t.rows.slice(0, args.rows))}`, data: { headers: t.headers, rows: t.rows.slice(0, args.rows), total_rows: n } };
      }
      case 'analyze': {
        const report = t.headers.map((h, i) => {
          const vals = t.rows.map((r) => r[i] ?? '');
          const present = vals.filter((v) => !isEmpty(v));
          const type = detectType(vals);
          const col: Record<string, unknown> = { column: h, type, missing: n - present.length, unique: new Set(present).size };
          if ((type === 'integer' || type === 'number') && present.length) {
            const nums = present.map(toNum);
            const d = describe(nums);
            Object.assign(col, { min: d.min, max: d.max, mean: d.mean, median: d.median });
          } else {
            const freq = new Map<string, number>();
            for (const v of present) freq.set(v, (freq.get(v) ?? 0) + 1);
            col.top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([v, c]) => `${v} (${c})`);
          }
          return col;
        });
        const lines = report.map((c) => {
          const extra = 'mean' in c ? `min ${fmt(c.min as number)}, max ${fmt(c.max as number)}, mean ${fmt(c.mean as number)}, median ${fmt(c.median as number)}` : `top: ${(c.top as string[]).join(', ') || '—'}`;
          return `- ${c.column} [${c.type}] missing ${c.missing}, unique ${c.unique}; ${extra}`;
        });
        const dupRows = n - new Set(t.rows.map((r) => JSON.stringify(r))).size;
        const ragged = t.rows.filter((r) => r.length !== t.headers.length).length;
        return {
          text: `${n} row(s) × ${t.headers.length} column(s), delimiter ${JSON.stringify(t.delimiter)}. Duplicate rows: ${dupRows}. Rows with wrong field count: ${ragged}.\n${lines.join('\n')}`,
          data: { rows: n, columns: report, duplicate_rows: dupRows, ragged_rows: ragged },
        };
      }
      case 'clean': {
        let rows = t.rows.map((r) => r.map((c) => c.trim()));
        const before = rows.length;
        const overflow = rows.filter((r) => r.length > t.headers.length && r.slice(t.headers.length).some((c) => c !== '')).length;
        rows = rows.filter((r) => r.some((c) => c !== ''));
        const keep = t.headers.map((_, i) => rows.some((r) => (r[i] ?? '') !== ''));
        const seen = new Set<string>();
        rows = rows.filter((r) => (seen.has(JSON.stringify(r)) ? false : (seen.add(JSON.stringify(r)), true)));
        const used = new Map<string, number>();
        const headers = t.headers
          .map((h) => convertCase(h, 'snake') || 'column')
          .map((h) => {
            const c = used.get(h) ?? 0;
            used.set(h, c + 1);
            return c ? `${h}_${c + 1}` : h;
          })
          .filter((_, i) => keep[i]);
        rows = rows.map((r) => r.filter((_, i) => keep[i]));
        const droppedCols = keep.filter((k) => !k).length;
        return finish(headers, rows, `Trimmed cells, normalised headers, removed ${before - rows.length} empty/duplicate row(s) and ${droppedCols} empty column(s).${overflow ? ` ${overflow} row(s) had more fields than headers; the extra fields were dropped (run validate to see them).` : ''}`);
      }
      case 'dedupe': {
        const idx = cols(args.columns);
        const seen = new Set<string>();
        const rows = t.rows.filter((r) => {
          const key = JSON.stringify(idx.map((i) => (args.case_insensitive ? (r[i] ?? '').trim().toLowerCase() : (r[i] ?? ''))));
          return seen.has(key) ? false : (seen.add(key), true);
        });
        return finish(t.headers, rows, `Removed ${n - rows.length} duplicate row(s); ${rows.length} left.`);
      }
      case 'missing': {
        const idx = cols(args.columns);
        const perCol = idx.map((i) => ({ column: t.headers[i]!, missing: t.rows.filter((r) => isEmpty(r[i])).length }));
        const rowsWith = t.rows.map((r, ri) => ({ row: ri + 2, cols: idx.filter((i) => isEmpty(r[i])).map((i) => t.headers[i]!) })).filter((x) => x.cols.length);
        const lines = perCol.map((c) => `- ${c.column}: ${c.missing} missing (${fmt((c.missing / Math.max(1, n)) * 100, 1)}%)`);
        const sample = rowsWith.slice(0, 20).map((x) => `  line ${x.row}: ${x.cols.join(', ')}`);
        return { text: `${rowsWith.length} of ${n} row(s) have missing values.\n${lines.join('\n')}${sample.length ? `\nFirst rows with gaps:\n${sample.join('\n')}` : ''}`, data: { per_column: perCol, rows: rowsWith } };
      }
      case 'fill_missing': {
        if (args.value === undefined) throw new Error('fill_missing needs `value` (a literal, or "mean", "median", "mode").');
        const idx = cols(args.columns);
        const fills = new Map<number, string>();
        for (const i of idx) {
          const present = t.rows.map((r) => r[i] ?? '').filter((v) => !isEmpty(v));
          if (args.value === 'mean' || args.value === 'median') {
            const nums = present.filter(isNum).map(toNum);
            if (!nums.length) continue;
            const d = describe(nums);
            fills.set(i, String(Number((args.value === 'mean' ? d.mean : d.median).toFixed(6))));
          } else if (args.value === 'mode') {
            const freq = new Map<string, number>();
            for (const v of present) freq.set(v, (freq.get(v) ?? 0) + 1);
            const top = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
            if (top) fills.set(i, top[0]);
          } else fills.set(i, args.value);
        }
        let filled = 0;
        const rows = t.rows.map((r) => t.headers.map((_, i) => (fills.has(i) && isEmpty(r[i]) ? (filled++, fills.get(i)!) : (r[i] ?? ''))));
        return finish(t.headers, rows, `Filled ${filled} cell(s).`);
      }
      case 'drop_missing': {
        const idx = cols(args.columns);
        const rows = t.rows.filter((r) => idx.every((i) => !isEmpty(r[i])));
        return finish(t.headers, rows, `Dropped ${n - rows.length} row(s) with missing values; ${rows.length} left.`);
      }
      case 'split_column': {
        if (!args.column) throw new Error('split_column needs `column`.');
        const i = colIndex(t, args.column);
        const parts = t.rows.map((r) => (r[i] ?? '').split(args.separator).map((s) => s.trim()));
        const width = args.new_columns?.length ?? Math.max(...parts.map((p) => p.length));
        const names = args.new_columns ?? Array.from({ length: width }, (_, k) => `${t.headers[i]}_${k + 1}`);
        const headers = [...t.headers.slice(0, i + (args.keep_original ? 1 : 0)), ...names, ...t.headers.slice(i + 1)];
        const rows = t.rows.map((r, ri) => {
          const p = parts[ri]!;
          const pieces = width < p.length ? [...p.slice(0, width - 1), p.slice(width - 1).join(args.separator)] : [...p, ...Array(width - p.length).fill('')];
          return [...r.slice(0, i + (args.keep_original ? 1 : 0)), ...pieces, ...r.slice(i + 1)];
        });
        return finish(headers, rows, `Split "${t.headers[i]}" into ${names.join(', ')}.`);
      }
      case 'merge_columns': {
        const idx = cols(args.columns);
        if (idx.length < 2) throw new Error('merge_columns needs at least two `columns`.');
        const name = args.new_columns?.[0] ?? idx.map((i) => t.headers[i]).join('_');
        const first = Math.min(...idx);
        const drop = new Set(args.keep_original ? [] : idx);
        const headers: string[] = [];
        const build = (r: string[], isHeader: boolean) => {
          const out: string[] = [];
          t.headers.forEach((_, i) => {
            if (i === first) out.push(isHeader ? name : idx.map((j) => r[j] ?? '').filter((v) => v !== '').join(args.separator));
            if (!drop.has(i)) out.push(isHeader ? t.headers[i]! : (r[i] ?? ''));
          });
          return out;
        };
        headers.push(...build(t.headers, true));
        return finish(headers, t.rows.map((r) => build(r, false)), `Merged ${idx.map((i) => t.headers[i]).join(', ')} into "${name}".`);
      }
      case 'sort': {
        const idx = cols(args.columns?.length ? args.columns : [t.headers[0]!]);
        const numeric = idx.map((i) => t.rows.every((r) => isEmpty(r[i]) || isNum(r[i]!)));
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        const rows = [...t.rows].sort((a, b) => {
          for (let k = 0; k < idx.length; k++) {
            const i = idx[k]!;
            const av = a[i] ?? '';
            const bv = b[i] ?? '';
            if (isEmpty(av) !== isEmpty(bv)) return isEmpty(av) ? 1 : -1; // empty cells last
            const c = numeric[k] ? toNum(av) - toNum(bv) : collator.compare(av, bv);
            if (c !== 0) return args.descending ? -c : c;
          }
          return 0;
        });
        return finish(t.headers, rows, `Sorted ${n} row(s) by ${idx.map((i) => t.headers[i]).join(', ')}${args.descending ? ' (descending)' : ''}.`);
      }
      case 'filter': {
        if (!args.column) throw new Error('filter needs `column`.');
        const i = colIndex(t, args.column);
        const norm = (s: string) => (args.case_insensitive ? s.toLowerCase() : s);
        const v = args.value ?? '';
        // Regex filters run in the time-limited sandbox, all cells in one go.
        const regexHits =
          args.filter_op === 'regex'
            ? runRegex(v, args.case_insensitive ? 'i' : '', JSON.stringify(t.rows.map((r) => r[i] ?? '')), (re, input) => (JSON.parse(input) as string[]).map((c) => re.test(c)))
            : [];
        const test = (cell: string) => {
          switch (args.filter_op) {
            case 'equals': return norm(cell.trim()) === norm(v);
            case 'not_equals': return norm(cell.trim()) !== norm(v);
            case 'contains': return norm(cell).includes(norm(v));
            case 'not_contains': return !norm(cell).includes(norm(v));
            case 'starts_with': return norm(cell).startsWith(norm(v));
            case 'ends_with': return norm(cell).endsWith(norm(v));
            case 'gt': return isNum(cell) && toNum(cell) > Number(v);
            case 'gte': return isNum(cell) && toNum(cell) >= Number(v);
            case 'lt': return isNum(cell) && toNum(cell) < Number(v);
            case 'lte': return isNum(cell) && toNum(cell) <= Number(v);
            case 'regex': return false; // handled via regexHits
            case 'empty': return isEmpty(cell);
            case 'not_empty': return !isEmpty(cell);
          }
        };
        const rows = t.rows.filter((r, ri) => (args.filter_op === 'regex' ? regexHits[ri] : test(r[i] ?? '')));
        return finish(t.headers, rows, `${rows.length} of ${n} row(s) where ${t.headers[i]} ${args.filter_op.replace('_', ' ')}${['empty', 'not_empty'].includes(args.filter_op) ? '' : ` ${JSON.stringify(v)}`}.`);
      }
      case 'select': {
        if (!args.columns?.length) throw new Error('select needs `columns`.');
        const idx = cols(args.columns);
        const headers = idx.map((i, k) => args.new_columns?.[k] ?? t.headers[i]!);
        return finish(headers, t.rows.map((r) => idx.map((i) => r[i] ?? '')), `Kept ${headers.length} column(s).`);
      }
      case 'validate': {
        const bad = t.rows.map((r, ri) => ({ line: ri + 2, fields: r.length })).filter((x) => x.fields !== t.headers.length);
        const dupHeaders = t.headers.filter((h, i) => t.headers.indexOf(h) !== i);
        const problems = [
          ...(dupHeaders.length ? [`Duplicate column names: ${[...new Set(dupHeaders)].join(', ')}`] : []),
          ...bad.slice(0, 50).map((b) => `Line ${b.line}: ${b.fields} field(s), expected ${t.headers.length}`),
        ];
        return { text: problems.length ? `${bad.length} problem row(s).\n${problems.join('\n')}` : `Valid: ${n} row(s), all with ${t.headers.length} field(s).`, data: { valid: problems.length === 0, bad_rows: bad, duplicate_headers: dupHeaders } };
      }
      case 'change_delimiter': {
        if (!args.output_delimiter) throw new Error('change_delimiter needs `output_delimiter`.');
        return finish(t.headers, t.rows, `Changed delimiter ${JSON.stringify(t.delimiter)} → ${JSON.stringify(args.output_delimiter)}.`);
      }
    }
  },
});

export const DATA_TOOLS = [csvTool, statistics];
