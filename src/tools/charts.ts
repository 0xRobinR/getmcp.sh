import { basename, dirname, extname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath, fmt, readTextInput, resolveInputPath, textInput, writeOutputFile } from '../lib/io.js';
import { FONT_MONO, FONT_SANS, svgToPng, textWidth, xml } from '../lib/render.js';
import { humanBytes } from '../lib/image.js';
import { readCsv } from './data.js';
import { GRADIENTS } from './image-edit.js';

/** Pick where an image goes: output_file, else next to the input file with a suffix (never replacing a file getmcp named). */
function imageTarget(a: { output_file?: string; file?: string; overwrite: boolean }, suffix: string, what: string): string {
  if (a.output_file) {
    const p = expandPath(a.output_file);
    return extname(p) ? p : `${p}.png`;
  }
  if (!a.file) throw new Error(`Give output_file (.png or .svg) when the ${what} is passed as text.`);
  const src = resolveInputPath(a.file);
  const base = join(dirname(src), `${basename(src, extname(src))}-${suffix}`);
  let p = `${base}.png`;
  for (let n = 2; !a.overwrite && existsSync(p); n++) p = `${base}-${n}.png`;
  return p;
}

async function saveImage(svg: string, path: string, scale: number, overwrite: boolean): Promise<{ out: string; size: string; dims: string }> {
  if (path.toLowerCase().endsWith('.svg')) {
    const out = writeOutputFile(path, svg, overwrite);
    return { out, size: humanBytes(Buffer.byteLength(svg)), dims: 'SVG' };
  }
  if (!path.toLowerCase().endsWith('.png')) throw new Error('Save charts and code images as .png or .svg (convert afterwards with image_convert).');
  const w = Number(/width="(\d+(?:\.\d+)?)"/.exec(svg)![1]);
  const r = await svgToPng(svg, { width: Math.round(w * scale) });
  const out = writeOutputFile(path, r.png, overwrite);
  return { out, size: humanBytes(r.png.length), dims: `${r.width}×${r.height}` };
}

// ---------------------------------------------------------------- csv_chart

/**
 * Colours and chrome follow a validated reference palette: categorical slots in a fixed order
 * (checked for colour-blind separation in both themes), recessive hairline grid, text in text inks.
 */
const THEMES = {
  light: {
    surface: '#ffffff', ink: '#191919', ink2: '#666666', grid: '#e7e7e7', axis: '#c2c2c2', other: '#9c9c9c',
    series: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  },
  dark: {
    surface: '#191919', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030', axis: '#474747', other: '#666666',
    series: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
  },
} as const;
/** Label colour inside a filled block: white, except near-black on light yellow. */
const insideInk = (fill: string) => (['#f2a600', '#d28e05'].includes(fill) ? '#0b0b0b' : '#ffffff');

const CHART_TYPES = ['bar', 'horizontal', 'stacked', 'line', 'area', 'scatter', 'part'] as const;
type ChartType = (typeof CHART_TYPES)[number];

const isNum = (s: string | undefined) => s !== undefined && /^\s*[-+]?[$€£¥]?\s*(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?([eE][-+]?\d+)?\s*%?\s*$/.test(s) && /\d/.test(s);
const toNum = (s: string) => Number(s.replace(/[,$€£¥%\s]/g, ''));
const isDate = (s: string) => /^\d{4}-\d{2}(-\d{2})?([T ][\d:.]+Z?)?$/.test(s.trim());

/** Round numbers for axis ticks: 0 / 250 / 500 rather than 0 / 233 / 466. */
function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (lo === hi) { hi = lo + 1; lo = Math.min(0, lo); }
  const span = hi - lo;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count + 0.5)!;
  const start = Math.floor(lo / step + 1e-9) * step;
  const out: number[] = [];
  for (let v = start; v <= hi + step * 0.999; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1]! < hi) out.push(out[out.length - 1]! + step);
  return out;
}

/** Axis numbers: in full under 10,000 (one style per axis), compact above it. */
function tickFormatter(maxAbs: number, unit: { prefix: string; suffix: string }) {
  const compact = maxAbs >= 10_000;
  return (v: number) => {
    const a = Math.abs(v);
    let s: string;
    if (compact) s = a >= 1e9 ? `${fmt(v / 1e9, 1)}B` : a >= 1e6 ? `${fmt(v / 1e6, 1)}M` : a >= 1e3 ? `${fmt(v / 1e3, 1)}K` : fmt(v, 1);
    else s = fmt(v, 2);
    return `${v < 0 ? '−' : ''}${unit.prefix}${s.replace(/^-/, '')}${unit.suffix}`;
  };
}

/** A bar with a 4px rounded data end and a square end at the baseline. */
function barPath(x: number, y: number, w: number, h: number, end: 'top' | 'bottom' | 'right' | 'left', r = 4): string {
  if (w <= 0 || h <= 0) return '';
  const rr = Math.min(r, (end === 'top' || end === 'bottom' ? h : w), (end === 'top' || end === 'bottom' ? w : h) / 2);
  const f = (n: number) => n.toFixed(2);
  switch (end) {
    case 'top': return `M${f(x)} ${f(y + h)}V${f(y + rr)}Q${f(x)} ${f(y)} ${f(x + rr)} ${f(y)}H${f(x + w - rr)}Q${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + rr)}V${f(y + h)}Z`;
    case 'bottom': return `M${f(x)} ${f(y)}V${f(y + h - rr)}Q${f(x)} ${f(y + h)} ${f(x + rr)} ${f(y + h)}H${f(x + w - rr)}Q${f(x + w)} ${f(y + h)} ${f(x + w)} ${f(y + h - rr)}V${f(y)}Z`;
    case 'right': return `M${f(x)} ${f(y)}H${f(x + w - rr)}Q${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + rr)}V${f(y + h - rr)}Q${f(x + w)} ${f(y + h)} ${f(x + w - rr)} ${f(y + h)}H${f(x)}Z`;
    case 'left': return `M${f(x + w)} ${f(y)}H${f(x + rr)}Q${f(x)} ${f(y)} ${f(x)} ${f(y + rr)}V${f(y + h - rr)}Q${f(x)} ${f(y + h)} ${f(x + rr)} ${f(y + h)}H${f(x + w)}Z`;
  }
}

interface Series { name: string; values: (number | null)[] }

export const csvChart = defineTool({
  name: 'csv_chart',
  title: 'Chart a CSV as a PNG or SVG image',
  category: 'data',
  description:
    'Draw a clean, colour-blind-safe chart from CSV data and save it as PNG or SVG (SVG marks carry hover titles). Types: bar (columns), horizontal (bars, best for long labels or rankings), stacked, line, area, scatter, part (one whole split into up to 6 parts, drawn as a segmented bar; pie and donut requests get this, because lengths compare better than angles). Pick x (labels) and y (one or more number columns), or a group column for long data (date,region,sales). Repeated x values are summed (aggregate: sum, mean, count, min, max). Returns the plotted numbers as a table too.',
  input: {
    ...textInput,
    type: z.preprocess((v) => (v === 'pie' || v === 'donut' ? 'part' : v === 'column' ? 'bar' : v), z.enum(CHART_TYPES)).default('bar'),
    x: z.string().optional().describe('Column for labels / the x axis (default: the first column).'),
    y: z.preprocess((v) => (typeof v === 'string' ? [v] : v), z.array(z.string())).optional().describe('Number column(s) to plot (default: every number column).'),
    group: z.string().optional().describe('Long data: a column whose values become separate series (needs exactly one y).'),
    aggregate: z.enum(['sum', 'mean', 'count', 'min', 'max']).default('sum'),
    sort: z.enum(['none', 'asc', 'desc']).default('none').describe('bar/horizontal/part: order by value.'),
    top: z.number().int().min(1).max(100).optional().describe('Keep the N largest categories and fold the rest into "Other".'),
    title: z.string().optional().describe('Say what the chart shows ("Monthly signups, 2026"), not a conclusion.'),
    subtitle: z.string().optional(),
    note: z.string().optional().describe('Source or caveat, printed under the chart.'),
    x_label: z.string().optional(),
    y_label: z.string().optional(),
    prefix: z.string().default('').describe('Before numbers, e.g. "$".'),
    suffix: z.string().default('').describe('After numbers, e.g. "%".'),
    zero: z.boolean().default(true).describe('line/scatter: start the value axis at zero (bars and areas always do).'),
    theme: z.enum(['light', 'dark']).default('light'),
    width: z.number().int().min(240).max(3000).default(800).describe('Layout width in px (the PNG is `scale` times larger).'),
    height: z.number().int().min(160).max(3000).optional().describe('Layout height (default 500; part charts size themselves).'),
    scale: z.number().min(1).max(4).default(2),
    output_file: z.string().optional().describe('Where to save: .png or .svg. Default: next to the CSV as <name>-chart.png.'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Desktop/sales.csv', type: 'line', x: 'month', y: ['revenue'], title: 'Monthly revenue, 2026', aggregate: 'sum', sort: 'none', prefix: '$', suffix: '', zero: true, theme: 'light', width: 800, scale: 2, overwrite: false },
  selftest: (tmp) => ({ text: 'month,a,b\nJan,3,5\nFeb,4,2\nMar,6,4\n', type: 'bar', title: 'Self-test', output_file: `${tmp}/c.png` }),
  async run(a) {
    const T = THEMES[a.theme];
    const table = await readCsv(readTextInput(a, 'text'));
    const H = table.headers;
    const col = (name: string) => {
      const i = H.indexOf(name);
      if (i >= 0) return i;
      const j = H.findIndex((h) => h.toLowerCase() === name.toLowerCase());
      if (j < 0) throw new Error(`No column "${name}". Columns: ${H.join(', ')}.`);
      return j;
    };
    const rows = table.rows.filter((r) => r.some((c) => c.trim() !== ''));
    if (!rows.length) throw new Error('The CSV has a header but no rows.');
    const numericCol = (i: number) => rows.filter((r) => (r[i] ?? '').trim() !== '').every((r) => isNum(r[i]));
    const xi = a.x !== undefined ? col(a.x) : 0;
    let yis = a.y?.length ? a.y.map(col) : H.map((_, i) => i).filter((i) => i !== xi && (a.group === undefined || i !== col(a.group)) && numericCol(i));
    if (!yis.length) throw new Error(`No number columns to plot. Columns: ${H.join(', ')}. Name them with y.`);
    for (const i of yis) if (!numericCol(i) && a.aggregate !== 'count') throw new Error(`Column "${H[i]}" has values that are not numbers.`);
    const type = a.type as ChartType;
    const notes: string[] = [];

    // ---- shape the data: labels × series, aggregating repeated labels
    const labels: string[] = [];
    const seen = new Map<string, number>();
    const buckets = new Map<string, Map<string, number[]>>(); // series → label → values
    const add = (series: string, label: string, v: number) => {
      if (!seen.has(label)) { seen.set(label, labels.length); labels.push(label); }
      const s = buckets.get(series) ?? new Map<string, number[]>();
      buckets.set(series, s);
      (s.get(label) ?? s.set(label, []).get(label)!).push(v);
    };
    if (a.group !== undefined) {
      if (yis.length !== 1) throw new Error('With group, give exactly one y column (the values).');
      const gi = col(a.group);
      for (const r of rows) { const c = r[yis[0]!] ?? ''; if (c.trim() !== '' || a.aggregate === 'count') add((r[gi] ?? '').trim() || '(blank)', (r[xi] ?? '').trim(), a.aggregate === 'count' ? 1 : toNum(c)); }
    } else {
      for (const r of rows) for (const i of yis) { const c = r[i] ?? ''; if (c.trim() !== '' || a.aggregate === 'count') add(H[i]!, (r[xi] ?? '').trim(), a.aggregate === 'count' ? 1 : toNum(c)); }
    }
    const reduce = (vs: number[] | undefined): number | null => {
      if (!vs?.length) return null;
      switch (a.aggregate) {
        case 'sum': case 'count': return vs.reduce((s, v) => s + v, 0);
        case 'mean': return vs.reduce((s, v) => s + v, 0) / vs.length;
        case 'min': return Math.min(...vs);
        case 'max': return Math.max(...vs);
      }
    };
    if ([...buckets.values()].some((m) => [...m.values()].some((v) => v.length > 1)) && type !== 'scatter') notes.push(`Repeated ${H[xi]} values were combined (${a.aggregate}).`);
    let series: Series[] = [...buckets.entries()].map(([name, m]) => ({ name, values: labels.map((l) => reduce(m.get(l))) }));

    // ---- order and fold
    const xNumeric = labels.every((l) => isNum(l));
    if ((type === 'line' || type === 'area') && !xNumeric && labels.every(isDate)) {
      const order = labels.map((l, i) => [l, i] as const).sort((p, q) => p[0].localeCompare(q[0]));
      const ls = order.map((o) => o[0]);
      series = series.map((s) => ({ ...s, values: order.map((o) => s.values[o[1]]!) }));
      labels.splice(0, labels.length, ...ls);
    }
    const total = (i: number) => series.reduce((s, ser) => s + (ser.values[i] ?? 0), 0);
    if (type === 'part') {
      if (series.length > 1) {
        // Several number columns and one row → the columns are the parts.
        if (labels.length === 1) { labels.splice(0, 1, ...series.map((s) => s.name)); series = [{ name: H[xi]!, values: series.map((s) => s.values[0]!) }]; }
        else throw new Error('part shows one whole: give one y column (or one row with several columns).');
      }
      if (series[0]!.values.some((v) => (v ?? 0) < 0)) throw new Error('part charts need values ≥ 0.');
    }
    let idx = labels.map((_, i) => i);
    const sortBy = type === 'part' && a.sort === 'none' ? 'desc' : a.sort; // parts read best largest first
    if (sortBy !== 'none' && ['bar', 'horizontal', 'stacked', 'part'].includes(type)) idx.sort((p, q) => (sortBy === 'asc' ? total(p) - total(q) : total(q) - total(p)));
    const maxParts = type === 'part' ? 6 : undefined;
    const keep = a.top ?? maxParts;
    if (keep !== undefined && idx.length > keep && ['bar', 'horizontal', 'stacked', 'part'].includes(type)) {
      const byValue = [...idx].sort((p, q) => total(q) - total(p));
      const kept = new Set(byValue.slice(0, keep - 1));
      const rest = idx.filter((i) => !kept.has(i));
      notes.push(`${rest.length} smaller categories folded into "Other".`);
      idx = idx.filter((i) => kept.has(i));
      labels.push('Other');
      series = series.map((s) => ({ ...s, values: [...s.values, rest.reduce((t, i) => t + (s.values[i] ?? 0), 0)] }));
      idx.push(labels.length - 1);
    }
    const L = idx.map((i) => labels[i]!);
    series = series.map((s) => ({ ...s, values: idx.map((i) => s.values[i]!) }));

    // Colour follows the series in a fixed order; past 8 (3 for scatter) the tail folds into "Other".
    const cap = type === 'scatter' ? 3 : 8;
    let colors = series.map((_, i) => T.series[i]!) as string[];
    if (series.length > cap) {
      if (type === 'scatter' || type === 'stacked') {
        const tail = series.slice(cap - 1);
        series = [...series.slice(0, cap - 1), { name: 'Other', values: type === 'stacked' ? L.map((_, j) => tail.reduce((t, s) => t + (s.values[j] ?? 0), 0)) : [] }];
        if (type === 'scatter') notes.push(`Scatter shows up to ${cap} groups clearly; ${tail.length} more are not drawn.`);
        else notes.push(`${tail.length} series folded into "Other".`);
        colors = [...T.series.slice(0, cap - 1), T.other];
      } else throw new Error(`${series.length} series is too many colours for one chart (max ${cap}). Pick fewer y columns, use top, or make several charts.`);
    }
    if (type === 'stacked' && series.some((s) => s.values.some((v) => (v ?? 0) < 0))) throw new Error('stacked charts need values ≥ 0; use bar for negatives.');
    if (type === 'scatter' && !xNumeric) throw new Error(`scatter needs a number column for x ("${H[xi]}" is not).`);

    // ---- layout
    const W = a.width;
    const pad = 24;
    const unit = { prefix: a.prefix, suffix: a.suffix };
    const yName = a.group !== undefined ? H[yis[0]!]! : series.length === 1 ? series[0]!.name : 'value';
    if (type === 'scatter') { a.x_label ??= H[xi]; a.y_label ??= yName; }
    const title = a.title ?? (type === 'scatter' ? `${yName} vs ${H[xi]}` : series.length === 1 ? `${series[0]!.name}${type !== 'part' ? ` by ${H[xi]}` : ''}` : `${series.map((s) => s.name).join(', ')} by ${H[xi]}`);
    const parts: string[] = [];
    let y = pad;
    const text = (x: number, yy: number, s: string, o: { size?: number; fill?: string; weight?: number; anchor?: string; extra?: string } = {}) =>
      `<text x="${x.toFixed(1)}" y="${yy.toFixed(1)}" font-family="${FONT_SANS}" font-size="${o.size ?? 12}" fill="${o.fill ?? T.ink2}"${o.weight ? ` font-weight="${o.weight}"` : ''}${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.extra ?? ''}>${xml(s)}</text>`;
    y += 18;
    parts.push(text(pad, y, title, { size: 18, fill: T.ink, weight: 700 }));
    if (a.subtitle) { y += 20; parts.push(text(pad, y, a.subtitle, { size: 13 })); }
    // Legend for two or more series: swatch + name in secondary ink.
    if (series.length >= 2) {
      y += 22;
      let lx = pad;
      for (const [i, s] of series.entries()) {
        const w = 18 + textWidth(s.name, 12) + 18;
        if (lx + w > W - pad && lx > pad) { lx = pad; y += 18; }
        parts.push(type === 'line' ? `<rect x="${lx}" y="${y - 6}" width="12" height="2" rx="1" fill="${colors[i]}"/>` : `<rect x="${lx}" y="${y - 9}" width="10" height="10" rx="2" fill="${colors[i]}"/>`);
        parts.push(text(lx + 16, y, s.name));
        lx += w;
      }
    }
    const fmtVal = (v: number) => `${v < 0 ? '−' : ''}${a.prefix}${fmt(Math.abs(v), 2)}${a.suffix}`;
    let height: number;

    if (type === 'part') {
      // Tall segmented bar: one whole, parts proportional, share printed inside where it fits.
      const vals = series[0]!.values.map((v) => v ?? 0);
      const sum = vals.reduce((s, v) => s + v, 0);
      if (sum <= 0) throw new Error('The parts add up to 0.');
      y += 24;
      const bw = W - pad * 2;
      const gap = 2;
      const live = vals.filter((v) => v > 0).length;
      const usable = bw - gap * (live - 1);
      let bx = pad;
      const narrow: number[] = [];
      vals.forEach((v, i) => {
        if (v <= 0) return;
        const w = (usable * v) / sum;
        const share = `${fmt((v / sum) * 100, v / sum < 0.1 ? 1 : 0)}%`;
        parts.push(`<path d="${roundedRect(bx, y, w, 28, 4)}" fill="${T.series[i]}"><title>${xml(`${L[i]}: ${fmtVal(v)} (${share})`)}</title></path>`);
        if (textWidth(share, 12, false, true) + 16 <= w) parts.push(text(bx + 8, y + 18.5, share, { fill: insideInk(T.series[i]!), weight: 700 }));
        else narrow.push(i);
        bx += w + gap;
      });
      y += 28 + 26;
      // Legend in block order; a part too narrow for its share gets it here.
      let lx = pad;
      vals.forEach((v, i) => {
        const label = narrow.includes(i) ? `${L[i]} ${fmt((v / sum) * 100, 1)}%` : L[i]!;
        const w = 18 + textWidth(label, 12) + 18;
        if (lx + w > W - pad && lx > pad) { lx = pad; y += 18; }
        parts.push(`<rect x="${lx}" y="${y - 9}" width="10" height="10" rx="2" fill="${T.series[i]}"/>`);
        parts.push(text(lx + 16, y, label));
        lx += w;
      });
      y += 8;
      height = a.height ?? 0;
    } else {
      height = a.height ?? 500;
      const top = y + (series.length >= 2 ? 22 : 24);
      const bottomText = (a.note || notes.length ? 30 : 0);
      const xAxisBand = (a.x_label ? 18 : 0) + 22;
      // value range
      const all = type === 'stacked' ? L.map((_, j) => series.reduce((s, ser) => s + (ser.values[j] ?? 0), 0)) : series.flatMap((s) => s.values.filter((v): v is number => v !== null));
      if (!all.length) throw new Error('Nothing to plot: every value is empty.');
      let lo = Math.min(...all), hi = Math.max(...all);
      if (type !== 'line' && type !== 'scatter' || a.zero) { lo = Math.min(0, lo); hi = Math.max(0, hi); }
      const ticks = niceTicks(lo, hi);
      const vlo = ticks[0]!, vhi = ticks[ticks.length - 1]!;
      const tf = tickFormatter(Math.max(Math.abs(vlo), Math.abs(vhi)), unit);
      const horiz = type === 'horizontal';
      const tickLabelW = Math.max(...ticks.map((t) => textWidth(tf(t), 11)));
      const catLabelW = horiz ? Math.min(W * 0.32, Math.max(...L.map((l) => textWidth(l, 12)))) : 0;
      let left = pad + (horiz ? catLabelW + 10 : tickLabelW + 10 + (a.y_label ? 18 : 0));
      const singleTipLabels = series.length === 1 && (type === 'bar' || type === 'horizontal') && L.length <= 15;
      const endLabels = type === 'line' || type === 'area';
      const right = W - pad - (endLabels ? Math.max(...series.map((s) => textWidth(fmtVal(lastValue(s) ?? 0), 12))) + 12 : horiz && singleTipLabels ? Math.max(...series[0]!.values.map((v) => textWidth(fmtVal(v ?? 0), 12))) + 8 : 0);
      let bottom = height - pad - bottomText - xAxisBand;
      // x labels for vertical charts: rotate when they collide, thin out on long line/area axes
      let rotate = false;
      let every = 1;
      if (!horiz && type !== 'scatter') {
        const slot = (right - left) / Math.max(1, L.length);
        const widest = Math.max(...L.map((l) => textWidth(l, 11)));
        if (widest + 6 > slot) {
          if (type === 'bar' || type === 'stacked') {
            rotate = true;
            bottom -= Math.min(widest, 140) * 0.64;
            // The first rotated label hangs left of its bar: make room so it is not cut off.
            const hang = Math.min(textWidth(L[0]!, 11), 140) * 0.77 + 4;
            const firstCentre = left + slot / 2;
            if (firstCentre - hang < pad) left += pad - (firstCentre - hang);
          }
          else every = Math.ceil((widest + 12) / slot);
        }
      }
      if (bottom - top < 60) throw new Error('Not enough room for the plot; increase height or shorten the labels.');
      const vScale = horiz ? (v: number) => left + ((v - vlo) / (vhi - vlo)) * (right - left) : (v: number) => bottom - ((v - vlo) / (vhi - vlo)) * (bottom - top);
      // grid + value-axis ticks (hairline, solid, recessive)
      for (const t of ticks) {
        if (horiz) {
          const gx = vScale(t);
          parts.push(`<line x1="${gx.toFixed(1)}" y1="${top}" x2="${gx.toFixed(1)}" y2="${bottom}" stroke="${t === 0 ? T.axis : T.grid}" stroke-width="1"/>`);
          parts.push(text(gx, bottom + 16, tf(t), { size: 11, anchor: 'middle' }));
        } else {
          const gy = vScale(t);
          parts.push(`<line x1="${left}" y1="${gy.toFixed(1)}" x2="${right}" y2="${gy.toFixed(1)}" stroke="${t === 0 ? T.axis : T.grid}" stroke-width="1"/>`);
          parts.push(text(left - 8, gy + 4, tf(t), { size: 11, anchor: 'end', extra: ' style="font-variant-numeric:tabular-nums"' }));
        }
      }
      if (a.y_label && !horiz) parts.push(text(pad + 10, (top + bottom) / 2, a.y_label, { size: 11, anchor: 'middle', extra: ` transform="rotate(-90 ${pad + 10} ${((top + bottom) / 2).toFixed(1)})"` }));
      if (a.x_label) parts.push(text((left + right) / 2, horiz ? bottom + 34 : height - pad - bottomText - 2, a.x_label, { size: 11, anchor: 'middle' }));
      const base = vScale(Math.max(vlo, Math.min(0, vhi)));

      if (type === 'bar' || type === 'stacked' || type === 'horizontal') {
        const n = type === 'stacked' ? 1 : series.length;
        const along = horiz ? bottom - top : right - left;
        const band = along / L.length;
        const thick = Math.max(2, Math.min(24, (band * 0.7 - (n - 1) * 2) / n));
        const groupW = n * thick + (n - 1) * 2;
        L.forEach((label, j) => {
          const c = (horiz ? top : left) + band * (j + 0.5);
          if (horiz) parts.push(text(left - 10, c + 4, clip(label, catLabelW), { anchor: 'end', fill: T.ink2 }));
          else if (j % every === 0) parts.push(rotate ? text(c, bottom + 14, clip(label, 140), { size: 11, anchor: 'end', extra: ` transform="rotate(-40 ${c.toFixed(1)} ${(bottom + 14).toFixed(1)})"` }) : text(c, bottom + 16, label, { size: 11, anchor: 'middle' }));
          let acc = 0;
          series.forEach((s, i) => {
            const v = s.values[j];
            if (v === null || v === undefined || v === 0) return;
            const tip = `${label} · ${s.name}: ${fmtVal(v)}`;
            if (type === 'stacked') {
              const isTop = series.slice(i + 1).every((q) => !q.values[j]);
              const y0 = vScale(acc), y1 = vScale(acc + v);
              const segH = Math.abs(y0 - y1) - (acc > 0 ? 2 : 0); // 2px surface gap between segments
              parts.push(`<path d="${isTop ? barPath(c - thick / 2, y1, thick, segH, 'top') : `M${(c - thick / 2).toFixed(2)} ${y1.toFixed(2)}h${thick.toFixed(2)}v${segH.toFixed(2)}h${(-thick).toFixed(2)}Z`}" fill="${colors[i]}"><title>${xml(tip)}</title></path>`);
              acc += v;
              return;
            }
            const off = -groupW / 2 + i * (thick + 2);
            if (horiz) {
              const x1 = vScale(v);
              parts.push(`<path d="${barPath(Math.min(base, x1), c + off, Math.abs(x1 - base), thick, v >= 0 ? 'right' : 'left')}" fill="${colors[i]}"><title>${xml(tip)}</title></path>`);
              if (singleTipLabels) parts.push(text(v >= 0 ? x1 + 6 : x1 - 6, c + 4, fmtVal(v), { fill: T.ink, anchor: v >= 0 ? 'start' : 'end' }));
            } else {
              const y1 = vScale(v);
              parts.push(`<path d="${barPath(c + off, Math.min(base, y1), thick, Math.abs(y1 - base), v >= 0 ? 'top' : 'bottom')}" fill="${colors[i]}"><title>${xml(tip)}</title></path>`);
              if (singleTipLabels && thick >= 14) parts.push(text(c + off + thick / 2, v >= 0 ? y1 - 6 : y1 + 14, fmtVal(v), { size: 11, fill: T.ink, anchor: 'middle' }));
            }
          });
        });
      } else {
        // line / area / scatter
        let xs: (j: number) => number;
        let xNum = (v: number) => v;
        if (type === 'scatter' || (xNumeric && L.length > 1)) {
          const nums = L.map(toNum);
          const xt = niceTicks(Math.min(...nums), Math.max(...nums));
          const xlo = type === 'scatter' ? xt[0]! : Math.min(...nums), xhi = type === 'scatter' ? xt[xt.length - 1]! : Math.max(...nums);
          xNum = (v) => left + ((v - xlo) / (xhi - xlo || 1)) * (right - left);
          xs = (j) => xNum(nums[j]!);
          const xf = tickFormatter(Math.max(Math.abs(xlo), Math.abs(xhi)), { prefix: '', suffix: '' });
          for (const t of xt) if (t >= xlo - 1e-9 && t <= xhi + 1e-9) {
            const gx = left + ((t - xlo) / (xhi - xlo || 1)) * (right - left);
            if (type === 'scatter') parts.push(`<line x1="${gx.toFixed(1)}" y1="${top}" x2="${gx.toFixed(1)}" y2="${bottom}" stroke="${T.grid}" stroke-width="1"/>`);
            parts.push(text(gx, bottom + 16, xf(t), { size: 11, anchor: 'middle' }));
          }
        } else {
          xs = (j) => (L.length === 1 ? (left + right) / 2 : left + (j / (L.length - 1)) * (right - left));
          L.forEach((l, j) => { if (j % every === 0 || j === L.length - 1 && every === 1) parts.push(text(xs(j), bottom + 16, l, { size: 11, anchor: j === 0 && L.length > 1 ? 'start' : j === L.length - 1 && L.length > 1 ? 'end' : 'middle' })); });
        }
        if (type === 'scatter') {
          // Scatter rows are points, not aggregated labels: re-read them per row.
          series.forEach((s, i) => {
            const pts = scatterPoints(rows, xi, s, a.group !== undefined ? col(a.group) : undefined, a.group === undefined ? H.indexOf(s.name) : yis[0]!);
            for (const [px, py] of pts) parts.push(`<circle cx="${xNum(px).toFixed(1)}" cy="${vScale(py).toFixed(1)}" r="4" fill="${colors[i]}" fill-opacity="0.85" stroke="${T.surface}" stroke-width="2"><title>${xml(`${s.name}: ${fmt(px, 3)}, ${fmtVal(py)}`)}</title></circle>`);
          });
        } else {
          series.forEach((s, i) => {
            const pts = s.values.map((v, j) => (v === null ? null : [xs(j), vScale(v)] as const));
            const runs: (readonly [number, number])[][] = [[]];
            for (const p of pts) { if (p) runs[runs.length - 1]!.push(p); else if (runs[runs.length - 1]!.length) runs.push([]); }
            for (const run of runs.filter((r) => r.length)) {
              const d = run.map((p, k) => `${k ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('');
              if (type === 'area') parts.push(`<path d="${d}L${run[run.length - 1]![0].toFixed(1)} ${base.toFixed(1)}L${run[0]![0].toFixed(1)} ${base.toFixed(1)}Z" fill="${colors[i]}" fill-opacity="0.1"/>`);
              parts.push(`<path d="${d}" fill="none" stroke="${colors[i]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
              if (run.length === 1) parts.push(`<circle cx="${run[0]![0].toFixed(1)}" cy="${run[0]![1].toFixed(1)}" r="4" fill="${colors[i]}" stroke="${T.surface}" stroke-width="2"/>`);
            }
            // invisible hover targets with values
            s.values.forEach((v, j) => { if (v !== null) parts.push(`<circle cx="${xs(j).toFixed(1)}" cy="${vScale(v).toFixed(1)}" r="10" fill="transparent"><title>${xml(`${L[j]} · ${s.name}: ${fmtVal(v)}`)}</title></circle>`); });
            // end dot (2px surface ring) + end value
            const lj = s.values.map((v, j) => (v === null ? -1 : j)).filter((j) => j >= 0).pop();
            if (lj !== undefined) {
              const ex = xs(lj), ey = vScale(s.values[lj]!);
              parts.push(`<circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="4" fill="${colors[i]}" stroke="${T.surface}" stroke-width="2"/>`);
              parts.push(text(ex + 9, ey + 4, fmtVal(s.values[lj]!), { fill: T.ink }));
            }
          });
        }
      }
      y = height - pad - (bottomText ? 10 : 0);
    }

    // note / caveat on the chart itself
    const foot = [a.note, ...notes].filter(Boolean).join(' ');
    if (foot) {
      if (type === 'part') { y += 18; parts.push(text(pad, y, foot, { size: 11 })); }
      else parts.push(text(pad, y, foot, { size: 11 }));
    }
    if (type === 'part') height = a.height ?? Math.ceil(y + pad);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" role="img" aria-label="${xml(title)}"><rect width="100%" height="100%" fill="${T.surface}"/>${parts.join('')}</svg>`;
    const target = imageTarget(a, 'chart', 'CSV');
    const saved = await saveImage(svg, target, a.scale, a.overwrite);

    // The numbers, as a table, so no value is only readable from the picture.
    const shown = L.slice(0, 40);
    const tbl = [`| ${H[xi]} | ${series.map((s) => s.name).join(' | ')} |`, `|${'---|'.repeat(series.length + 1)}`, ...shown.map((l, j) => `| ${l} | ${series.map((s) => (s.values[j] === null || s.values[j] === undefined ? '—' : fmtVal(s.values[j]!))).join(' | ')} |`)];
    if (L.length > shown.length) tbl.push(`… ${L.length - shown.length} more rows`);
    return {
      text: [`Saved ${type} chart "${title}" (${saved.dims}, ${saved.size}) to ${saved.out}`, ...notes.map((n) => `Note: ${n}`), '', type === 'scatter' ? `${series.length} group(s), ${rows.length} rows.` : tbl.join('\n')].join('\n'),
      data: { output_file: saved.out, labels: L, series },
    };
  },
});

function lastValue(s: Series): number | null {
  for (let i = s.values.length - 1; i >= 0; i--) if (s.values[i] !== null) return s.values[i]!;
  return null;
}

function clip(s: string, maxW: number, size = 12): string {
  if (textWidth(s, size) <= maxW) return s;
  let t = s;
  while (t.length > 1 && textWidth(`${t}…`, size) > maxW) t = t.slice(0, -1);
  return `${t}…`;
}

function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h / 2);
  const f = (n: number) => n.toFixed(2);
  return `M${f(x + rr)} ${f(y)}H${f(x + w - rr)}Q${f(x + w)} ${f(y)} ${f(x + w)} ${f(y + rr)}V${f(y + h - rr)}Q${f(x + w)} ${f(y + h)} ${f(x + w - rr)} ${f(y + h)}H${f(x + rr)}Q${f(x)} ${f(y + h)} ${f(x)} ${f(y + h - rr)}V${f(y + rr)}Q${f(x)} ${f(y)} ${f(x + rr)} ${f(y)}Z`;
}

function scatterPoints(rows: string[][], xi: number, s: Series, gi: number | undefined, yi: number): [number, number][] {
  const out: [number, number][] = [];
  for (const r of rows) {
    if (gi !== undefined && ((r[gi] ?? '').trim() || '(blank)') !== s.name) continue;
    if (!isNum(r[xi]) || !isNum(r[yi])) continue;
    out.push([toNum(r[xi]!), toNum(r[yi]!)]);
  }
  return out;
}

// ---------------------------------------------------------------- code_to_image

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx', py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', sh: 'bash', bash: 'bash', zsh: 'bash',
  json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', md: 'markdown', html: 'html', css: 'css', scss: 'scss', sql: 'sql', vue: 'vue', svelte: 'svelte',
  lua: 'lua', dart: 'dart', ex: 'elixir', exs: 'elixir', hs: 'haskell', scala: 'scala', r: 'r', dockerfile: 'dockerfile', xml: 'xml', graphql: 'graphql', sol: 'solidity',
};

export const codeToImage = defineTool({
  name: 'code_to_image',
  title: 'Turn code into a shareable image',
  category: 'dev',
  description:
    'Render source code as a polished PNG or SVG (like a code screenshot for posts, slides and docs): syntax highlighting for 200+ languages and 60+ editor themes (github-dark, dracula, nord, one-dark-pro, tokyo-night, catppuccin-mocha, github-light…), a macOS or Windows window frame with a file name, line numbers, highlighted lines, and a gradient or solid background. Works offline.',
  input: {
    ...textInput,
    language: z.string().optional().describe('Language id (typescript, python, bash…). Default: from the file extension, else plain text.'),
    theme: z.string().default('github-dark').describe('Editor theme (shiki theme name).'),
    frame: z.enum(['macos', 'windows', 'none']).default('macos'),
    title: z.string().optional().describe('Name shown in the window bar (default: the file name).'),
    line_numbers: z.boolean().default(false),
    start_line: z.number().int().min(0).default(1),
    highlight: z.string().optional().describe('Lines to highlight, e.g. "3,5-7".'),
    lines: z.string().optional().describe('Only these lines of the file, e.g. "10-40".'),
    background: z.string().default('purple').describe(`Gradient preset (${Object.keys(GRADIENTS).join(', ')}), a hex colour, or "none" for just the window.`),
    padding: z.number().int().min(0).max(200).default(48),
    font_size: z.number().min(8).max(40).default(15),
    max_columns: z.number().int().min(20).max(300).default(100).describe('Wrap longer lines.'),
    tab_size: z.number().int().min(1).max(8).default(2),
    scale: z.number().min(1).max(4).default(2),
    output_file: z.string().optional().describe('Where to save: .png or .svg. Default: next to the file as <name>-code.png.'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Projects/app/src/auth.ts', lines: '12-30', theme: 'github-dark', frame: 'macos', line_numbers: true, start_line: 1, highlight: '5', background: 'purple', padding: 48, font_size: 15, max_columns: 100, tab_size: 2, scale: 2, overwrite: false },
  selftest: (tmp) => ({ text: 'const greet = (name: string) => `Hello, ${name}!`;\nconsole.log(greet("getmcp"));', language: 'typescript', line_numbers: true, highlight: '2', output_file: `${tmp}/code.png` }),
  async run(a) {
    let code = readTextInput(a, 'text').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    let first = a.start_line;
    if (a.lines) {
      const m = /^(\d+)\s*-\s*(\d+)$/.exec(a.lines.trim()) ?? /^(\d+)$/.exec(a.lines.trim());
      if (!m) throw new Error('lines looks like "10-40".');
      const from = Number(m[1]), to = Number(m[2] ?? m[1]);
      const all = code.split('\n');
      if (from < 1 || from > all.length) throw new Error(`The code has ${all.length} lines.`);
      code = all.slice(from - 1, to).join('\n');
      first = from;
    }
    // Drop the common indent so a snippet from inside a function sits flush left.
    const ls0 = code.split('\n');
    const indent = Math.min(...ls0.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
    if (indent > 0 && Number.isFinite(indent)) code = ls0.map((l) => l.slice(indent)).join('\n');
    code = code.replace(/\t/g, ' '.repeat(a.tab_size));
    if (!code.trim()) throw new Error('There is no code to draw.');
    if (code.split('\n').length > 400) throw new Error('That is over 400 lines; pick a range with lines (e.g. "1-60").');

    const shiki = await import('shiki');
    const ext = a.file ? extname(a.file).slice(1).toLowerCase() || basename(a.file).toLowerCase() : '';
    let lang = (a.language ?? EXT_LANG[ext] ?? ext) || 'text';
    if (lang !== 'text' && !(lang in shiki.bundledLanguages)) {
      if (a.language) throw new Error(`Unknown language "${a.language}". Examples: typescript, python, bash, rust, go, json.`);
      lang = 'text';
    }
    if (!(a.theme in shiki.bundledThemes)) throw new Error(`Unknown theme "${a.theme}". Try: ${['github-dark', 'github-light', 'dracula', 'nord', 'one-dark-pro', 'tokyo-night', 'catppuccin-mocha', 'vitesse-dark', 'min-light'].join(', ')}.`);
    const res = await shiki.codeToTokens(code, { lang: lang as never, theme: a.theme as never });
    const fg = res.fg ?? '#e1e4e8', bg = res.bg ?? '#24292e';
    const k = await import('culori');
    const darkTheme = (k.wcagLuminance(bg) ?? 0) < 0.3;

    const hl = new Set<number>();
    for (const part of (a.highlight ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
      if (!m) throw new Error(`highlight looks like "3,5-7" (got "${part}").`);
      for (let n = Number(m[1]); n <= Number(m[2] ?? m[1]); n++) hl.add(n);
    }

    // Wrap long lines by columns, keeping token colours.
    type Tok = { content: string; color?: string; fontStyle?: number };
    const visual: { num: number | null; toks: Tok[]; src: number }[] = [];
    res.tokens.forEach((line, i) => {
      // Continuation rows start under the line's own indent (plus two), and breaks prefer a space.
      const lineIndent = /^ */.exec(line.map((t) => t.content).join(''))![0].length;
      const cont = Math.min(lineIndent + 2, Math.floor(a.max_columns / 2));
      let cur: Tok[] = [], col = 0, firstRow = true;
      for (const t of line) {
        let s = t.content;
        while (s.length) {
          const room = a.max_columns - col;
          let take = Math.min(room, s.length);
          if (s.length > room) {
            const sp = s.lastIndexOf(' ', room);
            if (sp > 0 && room - sp < 20) take = sp + 1;
            else if (col > cont && /^\S/.test(s) && room < 20 && t.content.length < a.max_columns - cont) take = 0; // move the whole word down
          }
          if (take > 0) cur.push({ ...t, content: s.slice(0, take) });
          col += take; s = s.slice(take);
          if (s.length && (col >= a.max_columns || take < room)) {
            visual.push({ num: firstRow ? first + i : null, toks: cur, src: first + i });
            cur = [{ content: ' '.repeat(cont) }]; col = cont; firstRow = false;
            s = s.replace(/^ +/, '');
          }
        }
      }
      visual.push({ num: firstRow ? first + i : null, toks: cur, src: first + i });
    });

    const fs = a.font_size;
    const cw = fs * 0.602, lh = Math.round(fs * 1.6);
    const cols = Math.max(20, ...visual.map((v) => v.toks.reduce((s, t) => s + t.content.length, 0)));
    const gutter = a.line_numbers ? (String(first + res.tokens.length - 1).length + 2) * cw : 0;
    const inPad = Math.round(fs * 1.4);
    const bar = a.frame === 'none' ? 0 : Math.round(fs * 2.6);
    const winW = Math.round(inPad * 2 + gutter + cols * cw);
    const winH = Math.round(bar + inPad * (a.frame === 'none' ? 2 : 1.2) + visual.length * lh + inPad * 0.6);
    const P = a.background === 'none' ? 0 : a.padding;
    const W = winW + P * 2, Hh = winH + P * 2;
    const title = a.title ?? (a.file ? basename(a.file) : '');
    const o: string[] = [];
    o.push('<defs>');
    const grad = GRADIENTS[a.background];
    if (grad) o.push(`<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${grad[0]}"/><stop offset="1" stop-color="${grad[1]}"/></linearGradient>`);
    o.push(`<filter id="sh" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="${Math.round(P / 4)}" stdDeviation="${Math.round(P / 3)}" flood-color="#000" flood-opacity="0.35"/></filter><clipPath id="win"><rect x="${P}" y="${P}" width="${winW}" height="${winH}" rx="10"/></clipPath></defs>`);
    if (grad) o.push(`<rect width="100%" height="100%" fill="url(#bg)"/>`);
    else if (a.background !== 'none') {
      if (!/^#[0-9a-f]{3,8}$/i.test(a.background)) throw new Error(`background: a preset (${Object.keys(GRADIENTS).join(', ')}), a hex colour, or "none".`);
      o.push(`<rect width="100%" height="100%" fill="${a.background}"/>`);
    }
    o.push(`<rect x="${P}" y="${P}" width="${winW}" height="${winH}" rx="10" fill="${bg}"${P ? ' filter="url(#sh)"' : ''}/>`);
    o.push(`<rect x="${P + 0.5}" y="${P + 0.5}" width="${winW - 1}" height="${winH - 1}" rx="10" fill="none" stroke="${darkTheme ? '#ffffff' : '#000000'}" stroke-opacity="0.1"/>`);
    o.push('<g clip-path="url(#win)">');
    const muted = darkTheme ? '#ffffff' : '#000000';
    if (a.frame === 'macos') {
      ['#ff5f57', '#febc2e', '#28c840'].forEach((c, i) => o.push(`<circle cx="${P + inPad * 0.9 + i * fs * 1.25}" cy="${P + bar / 2}" r="${(fs * 0.42).toFixed(1)}" fill="${c}"/>`));
    } else if (a.frame === 'windows') {
      const cx = P + winW - fs * 1.5, cy = P + bar / 2, s = fs * 0.32;
      o.push(`<g stroke="${muted}" stroke-opacity="0.6" stroke-width="1.2" fill="none"><path d="M${cx - s} ${cy - s}L${cx + s} ${cy + s}M${cx + s} ${cy - s}L${cx - s} ${cy + s}"/><rect x="${cx - fs * 2.5 - s}" y="${cy - s}" width="${s * 2}" height="${s * 2}"/><path d="M${cx - fs * 5 - s} ${cy}H${cx - fs * 5 + s}"/></g>`);
    }
    if (title && a.frame !== 'none') o.push(`<text x="${a.frame === 'windows' ? P + inPad : P + winW / 2}" y="${P + bar / 2 + fs * 0.32}" font-family="${FONT_SANS}" font-size="${(fs * 0.85).toFixed(1)}" fill="${muted}" fill-opacity="0.55"${a.frame === 'windows' ? '' : ' text-anchor="middle"'}>${xml(title)}</text>`);
    const y0 = P + bar + (a.frame === 'none' ? inPad : inPad * 0.6);
    visual.forEach((v, r) => {
      const ly = y0 + r * lh;
      if (hl.has(v.src)) o.push(`<rect x="${P}" y="${ly}" width="${winW}" height="${lh}" fill="${darkTheme ? '#ffffff' : '#000000'}" fill-opacity="${darkTheme ? 0.08 : 0.06}"/><rect x="${P}" y="${ly}" width="3" height="${lh}" fill="${darkTheme ? '#ffffff' : '#000000'}" fill-opacity="0.4"/>`);
      const by = (ly + lh / 2 + fs * 0.35).toFixed(1);
      if (a.line_numbers && v.num !== null) o.push(`<text x="${(P + inPad + gutter - cw * 2).toFixed(1)}" y="${by}" font-family="${FONT_MONO}" font-size="${fs}" fill="${fg}" fill-opacity="${hl.has(v.src) ? 0.8 : 0.35}" text-anchor="end">${v.num}</text>`);
      let col = 0;
      for (const t of v.toks) {
        const lead = /^ */.exec(t.content)![0].length;
        const body = t.content.slice(lead).replace(/ +$/, '');
        if (body) {
          const st = t.fontStyle ?? 0;
          o.push(`<text x="${(P + inPad + gutter + (col + lead) * cw).toFixed(1)}" y="${by}" font-family="${FONT_MONO}" font-size="${fs}" fill="${t.color ?? fg}"${st & 1 ? ' font-style="italic"' : ''}${st & 2 ? ' font-weight="bold"' : ''}${st & 4 ? ' text-decoration="underline"' : ''} xml:space="preserve">${xml(body)}</text>`);
        }
        col += t.content.length;
      }
    });
    o.push('</g>');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${Hh}" viewBox="0 0 ${W} ${Hh}">${o.join('')}</svg>`;
    const target = imageTarget(a, 'code', 'code');
    const saved = await saveImage(svg, target, a.scale, a.overwrite);
    return { text: `Saved ${saved.dims} code image (${lang}, ${a.theme}, ${res.tokens.length} lines, ${humanBytes(Buffer.byteLength(svg))} SVG source) to ${saved.out} (${saved.size})`, data: { output_file: saved.out } };
  },
});

export const CHART_TOOLS = [csvChart, codeToImage];
