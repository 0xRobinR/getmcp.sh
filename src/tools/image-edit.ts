import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { sample } from '../lib/paths.js';
import { AI_MODELS, engineDir, ensureEngine, foregroundMask } from '../lib/ai-engine.js';
import { FONT_SANS, svgToPng, textWidth, wrapText, xml } from '../lib/render.js';
import {
  type OutFormat, encode, encodeIco, extFor, formatFromExt, getSharp, humanBytes, imageIn, imageOut,
  openImage, outputPathFor, parseColor, resolveImages, runBatch, saveFile,
} from '../lib/image.js';

type RGB = { r: number; g: number; b: number; alpha: number };
const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v);
const toHex = (c: RGB) => `#${[c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

/** Decoded RGB pixels plus the alpha channel kept aside, so filters never damage transparency. */
interface Px { rgb: Buffer; alpha?: Buffer; w: number; h: number }

async function decode(input: string): Promise<Px> {
  const { data, info } = await (await openImage(input)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const n = info.width * info.height;
  const rgb = Buffer.alloc(n * 3), alpha = Buffer.alloc(n);
  let opaque = true;
  for (let i = 0; i < n; i++) {
    rgb[i * 3] = data[i * 4]!; rgb[i * 3 + 1] = data[i * 4 + 1]!; rgb[i * 3 + 2] = data[i * 4 + 2]!;
    alpha[i] = data[i * 4 + 3]!;
    if (alpha[i] !== 255) opaque = false;
  }
  return { rgb, alpha: opaque ? undefined : alpha, w: info.width, h: info.height };
}

async function toSharp(p: Px) {
  const sharp = await getSharp();
  if (!p.alpha) return sharp(p.rgb, { raw: { width: p.w, height: p.h, channels: 3 } });
  const n = p.w * p.h, rgba = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) { rgba[i * 4] = p.rgb[i * 3]!; rgba[i * 4 + 1] = p.rgb[i * 3 + 1]!; rgba[i * 4 + 2] = p.rgb[i * 3 + 2]!; rgba[i * 4 + 3] = p.alpha[i]!; }
  return sharp(rgba, { raw: { width: p.w, height: p.h, channels: 4 } });
}

/** Run a sharp operation on the RGB channels and come back to raw pixels. */
async function viaSharp(p: Px, op: (s: import('sharp').Sharp) => import('sharp').Sharp): Promise<Px> {
  const sharp = await getSharp();
  const { data, info } = await op(sharp(p.rgb, { raw: { width: p.w, height: p.h, channels: 3 } })).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  return { ...p, rgb: data, w: info.width, h: info.height };
}

function perPixel(p: Px, f: (r: number, g: number, b: number, x: number, y: number) => [number, number, number]): Px {
  const out = Buffer.alloc(p.rgb.length);
  for (let y = 0, i = 0; y < p.h; y++) for (let x = 0; x < p.w; x++, i += 3) {
    const [r, g, b] = f(p.rgb[i]!, p.rgb[i + 1]!, p.rgb[i + 2]!, x, y);
    out[i] = clamp(r); out[i + 1] = clamp(g); out[i + 2] = clamp(b);
  }
  return { ...p, rgb: out };
}

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Small seeded PRNG so grain looks the same every run. */
function prng(seed = 1) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

const FILTERS: Record<string, { help: string; def?: number; run: (p: Px, v: number, c1?: RGB, c2?: RGB) => Promise<Px> | Px }> = {
  grayscale: { help: 'black and white', run: (p) => perPixel(p, (r, g, b) => { const l = lum(r, g, b); return [l, l, l]; }) },
  sepia: { help: 'old-photo brown (0–1)', def: 1, run: (p, v) => perPixel(p, (r, g, b) => {
    const sr = 0.393 * r + 0.769 * g + 0.189 * b, sg = 0.349 * r + 0.686 * g + 0.168 * b, sb = 0.272 * r + 0.534 * g + 0.131 * b;
    return [r + (sr - r) * v, g + (sg - g) * v, b + (sb - b) * v];
  }) },
  invert: { help: 'negative', run: (p) => perPixel(p, (r, g, b) => [255 - r, 255 - g, 255 - b]) },
  blur: { help: 'Gaussian blur radius (sigma)', def: 3, run: (p, v) => viaSharp(p, (s) => s.blur(Math.max(0.3, v))) },
  sharpen: { help: 'sharpen strength (sigma)', def: 1.5, run: (p, v) => viaSharp(p, (s) => s.sharpen({ sigma: Math.max(0.3, v) })) },
  brightness: { help: 'multiplier, 1 = unchanged', def: 1.2, run: (p, v) => viaSharp(p, (s) => s.modulate({ brightness: v })) },
  contrast: { help: 'multiplier, 1 = unchanged', def: 1.3, run: (p, v) => perPixel(p, (r, g, b) => [(r - 128) * v + 128, (g - 128) * v + 128, (b - 128) * v + 128]) },
  saturation: { help: 'multiplier, 0 = grey, 1 = unchanged', def: 1.5, run: (p, v) => viaSharp(p, (s) => s.modulate({ saturation: v })) },
  hue: { help: 'rotate hue by degrees', def: 90, run: (p, v) => viaSharp(p, (s) => s.modulate({ hue: Math.round(v) })) },
  gamma: { help: 'above 1 lightens shadows, below 1 darkens', def: 1.5, run: (p, v) => { const lut = Array.from({ length: 256 }, (_, i) => 255 * (i / 255) ** (1 / v)); return perPixel(p, (r, g, b) => [lut[r]!, lut[g]!, lut[b]!]); } },
  tint: { help: 'colourise with a colour (color)', run: (p, _v, c) => { const t = c ?? parseColor('#ff8800'); return perPixel(p, (r, g, b) => { const l = lum(r, g, b) / 255; return [t.r * l * 1.2, t.g * l * 1.2, t.b * l * 1.2]; }); } },
  duotone: { help: 'map shadows→color, highlights→color2', run: (p, _v, c1, c2) => { const d = c1 ?? parseColor('#1e1b4b'), l = c2 ?? parseColor('#fbbf24'); return perPixel(p, (r, g, b) => { const t = lum(r, g, b) / 255; return [d.r + (l.r - d.r) * t, d.g + (l.g - d.g) * t, d.b + (l.b - d.b) * t]; }); } },
  posterize: { help: 'colour levels per channel', def: 4, run: (p, v) => { const n = Math.max(2, Math.round(v)); const q = (x: number) => (Math.round((x / 255) * (n - 1)) / (n - 1)) * 255; return perPixel(p, (r, g, b) => [q(r), q(g), q(b)]); } },
  threshold: { help: 'pure black/white at this level (0–255)', def: 128, run: (p, v) => perPixel(p, (r, g, b) => { const o = lum(r, g, b) >= v ? 255 : 0; return [o, o, o]; }) },
  solarize: { help: 'invert tones above this level', def: 128, run: (p, v) => perPixel(p, (r, g, b) => [r > v ? 255 - r : r, g > v ? 255 - g : g, b > v ? 255 - b : b]) },
  pixelate: { help: 'block size in px', def: 10, run: async (p, v) => {
    const k = Math.max(2, Math.round(v));
    const small = await viaSharp(p, (s) => s.resize(Math.max(1, Math.round(p.w / k)), Math.max(1, Math.round(p.h / k)), { kernel: 'cubic' }));
    const big = await viaSharp(small, (s) => s.resize(p.w, p.h, { kernel: 'nearest', fit: 'fill' }));
    return { ...big, alpha: p.alpha };
  } },
  emboss: { help: 'raised relief', run: (p) => viaSharp(p, (s) => s.convolve({ width: 3, height: 3, kernel: [-2, -1, 0, -1, 1, 1, 0, 1, 2] })) },
  edges: { help: 'outline detection', run: async (p) => viaSharp(perPixel(p, (r, g, b) => { const l = lum(r, g, b); return [l, l, l]; }), (s) => s.convolve({ width: 3, height: 3, kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1] })) },
  sketch: { help: 'pencil drawing (blur radius)', def: 8, run: async (p, v) => {
    const gray = perPixel(p, (r, g, b) => { const l = lum(r, g, b); return [l, l, l]; });
    const blurred = await viaSharp(perPixel(gray, (r) => [255 - r, 255 - r, 255 - r]), (s) => s.blur(Math.max(1, v)));
    const out = Buffer.alloc(gray.rgb.length);
    for (let i = 0; i < out.length; i++) { const base = gray.rgb[i]!, bl = blurred.rgb[i]!; out[i] = bl === 255 ? 255 : clamp((base * 255) / (255 - bl)); }
    return { ...p, rgb: out };
  } },
  vignette: { help: 'darken the edges (0–1)', def: 0.5, run: (p, v) => { const cx = p.w / 2, cy = p.h / 2, md = Math.hypot(cx, cy); return perPixel(p, (r, g, b, x, y) => { const k = 1 - v * (Math.hypot(x - cx, y - cy) / md) ** 2; return [r * k, g * k, b * k]; }); } },
  grain: { help: 'film grain amount', def: 18, run: (p, v) => { const rnd = prng(7); return perPixel(p, (r, g, b) => { const n = (rnd() - 0.5) * 2 * v; return [r + n, g + n, b + n]; }); } },
  warm: { help: 'warmer (0–1)', def: 0.4, run: (p, v) => perPixel(p, (r, g, b) => [r * (1 + 0.15 * v), g * (1 + 0.04 * v), b * (1 - 0.15 * v)]) },
  cool: { help: 'cooler (0–1)', def: 0.4, run: (p, v) => perPixel(p, (r, g, b) => [r * (1 - 0.12 * v), g * (1 + 0.02 * v), b * (1 + 0.15 * v)]) },
  normalize: { help: 'auto levels: stretch to full contrast', run: (p) => viaSharp(p, (s) => s.normalise()) },
  vintage: { help: 'preset: soft sepia, faded contrast, vignette, grain', run: async (p) => {
    let q = await FILTERS.sepia!.run(p, 0.55);
    q = await FILTERS.contrast!.run(q, 0.88);
    q = perPixel(q, (r, g, b) => [r * 0.92 + 18, g * 0.92 + 14, b * 0.92 + 10]);
    q = await FILTERS.vignette!.run(q, 0.45);
    return FILTERS.grain!.run(q, 10);
  } },
};

/** "blur", "blur:4", "duotone:#111:#fc0", or {name, value, color, color2}. */
function parseFilter(f: string | { name: string; value?: number; color?: string; color2?: string }) {
  if (typeof f !== 'string') return { name: f.name.toLowerCase(), value: f.value, c1: f.color ? parseColor(f.color) : undefined, c2: f.color2 ? parseColor(f.color2) : undefined };
  const [name, ...rest] = f.split(':').map((x) => x.trim());
  const nums = rest.filter((x) => /^-?\d+(\.\d+)?$/.test(x)).map(Number);
  const cols = rest.filter((x) => !/^-?\d+(\.\d+)?$/.test(x)).map(parseColor);
  return { name: name!.toLowerCase(), value: nums[0], c1: cols[0], c2: cols[1] };
}

export const imageFilter = defineTool({
  name: 'image_filter',
  title: 'Apply image filters and effects',
  category: 'image',
  description: `Apply one or more effects in order to one or many images. Each filter is a name, optionally with a value or colours: "blur:4", "duotone:#1e1b4b:#fbbf24", "sepia:0.6". Filters: ${Object.entries(FILTERS).map(([k, v]) => `${k} (${v.help}${v.def !== undefined ? `, default ${v.def}` : ''})`).join('; ')}. Transparency is preserved.`,
  input: {
    ...imageIn,
    filters: z.array(z.union([z.string(), z.object({ name: z.string(), value: z.number().optional(), color: z.string().optional(), color2: z.string().optional() })])).min(1).describe('Effects to apply, in order.'),
    format: z.enum(['png', 'jpeg', 'webp', 'avif']).optional(),
    quality: z.number().int().min(1).max(100).optional(),
    ...imageOut,
  },
  example: { file: '~/Pictures/portrait.jpg', filters: ['grayscale', 'contrast:1.2', 'vignette:0.4'], overwrite: false },
  selftest: (tmp) => ({ file: sample('photo.jpg'), filters: ['vintage', 'pixelate:4', 'duotone:#112:#fc0'], output_dir: tmp }),
  async run(a) {
    const steps = a.filters.map(parseFilter);
    for (const s of steps) if (!FILTERS[s.name]) throw new Error(`Unknown filter "${s.name}". Available: ${Object.keys(FILTERS).join(', ')}.`);
    const inputs = await resolveImages(a);
    return runBatch(inputs, async (input) => {
      let p = await decode(input);
      for (const s of steps) p = await FILTERS[s.name]!.run(p, s.value ?? FILTERS[s.name]!.def ?? 1, s.c1, s.c2);
      const format: OutFormat = a.format ?? (p.alpha ? 'png' : formatFromExt(input) && formatFromExt(input) !== 'ico' && formatFromExt(input) !== 'bmp' ? formatFromExt(input)! : 'png');
      const buf = await encode(await toSharp(p), format, { quality: a.quality });
      const out = saveFile(outputPathFor(input, a, { suffix: steps.map((s) => s.name).join('-').slice(0, 40), ext: extFor(format), multi: inputs.length > 1 }), buf, a.overwrite);
      return `${basename(input)} → ${out} (${steps.map((s) => s.name).join(' → ')}, ${humanBytes(buf.length)})`;
    }, 'Filtered');
  },
});

// ---------------------------------------------------------------- text overlays

/** Render text as a transparent PNG layer of exactly w×h. */
async function textLayer(w: number, h: number, items: { text: string; x: number; y: number; size: number; color: string; anchor?: 'start' | 'middle' | 'end'; weight?: string; stroke?: string; strokeWidth?: number; opacity?: number; family?: string }[]): Promise<Buffer> {
  const body = items.map((t) => `<text x="${t.x}" y="${t.y}" font-family="${t.family ?? FONT_SANS}" font-size="${t.size}" font-weight="${t.weight ?? 'normal'}" fill="${t.color}" fill-opacity="${t.opacity ?? 1}" text-anchor="${t.anchor ?? 'start'}"${t.stroke ? ` stroke="${t.stroke}" stroke-width="${t.strokeWidth ?? 2}" stroke-linejoin="round" paint-order="stroke"` : ''}>${xml(t.text)}</text>`).join('');
  return (await svgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${body}</svg>`)).png;
}

const roundedMask = (w: number, h: number, r: number) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="${r}" ry="${r}"/></svg>`);

const POSITIONS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'] as const;

function place(pos: string, W: number, H: number, w: number, h: number, m: number): { left: number; top: number } {
  const col = pos.endsWith('left') || pos === 'left' ? 0 : pos.endsWith('right') || pos === 'right' ? 2 : 1;
  const row = pos.startsWith('top') ? 0 : pos.startsWith('bottom') ? 2 : 1;
  return { left: Math.round([m, (W - w) / 2, W - w - m][col]!), top: Math.round([m, (H - h) / 2, H - h - m][row]!) };
}

// ---------------------------------------------------------------- compose

export const imageCompose = defineTool({
  name: 'image_compose',
  title: 'Combine, frame, caption and watermark images',
  category: 'image',
  description:
    'grid: collage of `files` (columns, gap, background) · contact_sheet: grid with file names · stitch: join side by side or stacked · compare: before/after with labels · sprite: sprite sheet PNG plus CSS · split: cut one image into rows×columns tiles (e.g. Instagram grid) · border: add a coloured border · rounded: round the corners · watermark: text or a logo image, any position or tiled, with opacity · caption: text bar above or below · meme: classic top/bottom text.',
  input: {
    ...imageIn,
    op: z.enum(['grid', 'contact_sheet', 'stitch', 'compare', 'sprite', 'split', 'border', 'rounded', 'watermark', 'caption', 'meme']),
    columns: z.number().int().min(1).max(50).optional().describe('grid/contact_sheet/sprite/split: columns.'),
    rows: z.number().int().min(1).max(50).optional().describe('split: rows.'),
    cell: z.number().int().min(16).max(4000).default(400).describe('grid/contact_sheet: cell width in px.'),
    gap: z.number().int().min(0).max(500).default(8),
    direction: z.enum(['horizontal', 'vertical']).default('horizontal').describe('stitch.'),
    background: z.string().default('#ffffff'),
    size: z.number().min(0).default(20).describe('border width, corner radius, or watermark size (% of image width).'),
    color: z.string().default('#000000').describe('border, caption or watermark text colour.'),
    text: z.string().optional().describe('watermark/caption text.'),
    top_text: z.string().optional().describe('meme.'),
    bottom_text: z.string().optional().describe('meme.'),
    labels: z.array(z.string()).default(['Before', 'After']).describe('compare labels.'),
    watermark_image: z.string().optional().describe('watermark: a logo file instead of text.'),
    position: z.enum([...POSITIONS, 'tile']).default('bottom-right').describe('watermark position; caption uses top or bottom.'),
    opacity: z.number().min(0).max(1).default(0.5),
    format: z.enum(['png', 'jpeg', 'webp']).optional(),
    ...imageOut,
  },
  example: { files: ['~/Pictures/trip/*.jpg'], op: 'grid', columns: 3, cell: 400, gap: 8, direction: 'horizontal', background: '#ffffff', size: 20, color: '#000000', labels: ['Before', 'After'], position: 'bottom-right', opacity: 0.5, output_file: '~/Desktop/collage.jpg', overwrite: false },
  selftest: (tmp) => ({ files: [sample('photo.jpg'), sample('product.png'), sample('logo.png')], op: 'contact_sheet', columns: 3, cell: 120, output_file: join(tmp, 'sheet.png') }),
  async run(a) {
    const sharp = await getSharp();
    const inputs = await resolveImages(a);
    const bg = parseColor(a.background);
    const multiOps = ['grid', 'contact_sheet', 'stitch', 'compare', 'sprite'];

    const saveOne = async (img: import('sharp').Sharp, firstInput: string, suffix: string, defaultFmt: OutFormat = 'png') => {
      const format: OutFormat = a.format ?? (a.output_file ? formatFromExt(a.output_file) ?? defaultFmt : defaultFmt);
      const buf = await encode(img, format);
      const path = a.output_file ? expandPath(a.output_file) : outputPathFor(firstInput, { ...a, output_file: undefined }, { suffix, ext: extFor(format), multi: false });
      const out = saveFile(path, buf, a.overwrite);
      const m = await sharp(buf).metadata();
      return { out, line: `Saved ${out} (${m.width}×${m.height}, ${humanBytes(buf.length)})` };
    };

    if (multiOps.includes(a.op)) {
      if (a.op === 'compare' && inputs.length !== 2) throw new Error('compare needs exactly two images (before, after).');
      if (inputs.length < 2 && a.op !== 'sprite') throw new Error(`${a.op} needs two or more images in \`files\`.`);
      if (a.op === 'stitch' || a.op === 'compare') {
        const horizontal = a.op === 'compare' || a.direction === 'horizontal';
        const metas = await Promise.all(inputs.map(async (f) => (await openImage(f)).metadata().then((m) => ({ w: m.autoOrient?.width ?? m.width!, h: m.autoOrient?.height ?? m.height! }))));
        const target = horizontal ? Math.min(...metas.map((m) => m.h), 2000) : Math.min(...metas.map((m) => m.w), 2000);
        const parts = await Promise.all(inputs.map(async (f) => (await openImage(f)).resize(horizontal ? { height: target } : { width: target }).png().toBuffer({ resolveWithObject: true })));
        const labelH = a.op === 'compare' ? Math.round(target * 0.09) + 12 : 0;
        const W = horizontal ? parts.reduce((s, p) => s + p.info.width, 0) + a.gap * (parts.length - 1) : target;
        const H = horizontal ? target + labelH : parts.reduce((s, p) => s + p.info.height, 0) + a.gap * (parts.length - 1);
        const layers: import('sharp').OverlayOptions[] = [];
        let off = 0;
        const texts: Parameters<typeof textLayer>[2] = [];
        parts.forEach((p, i) => {
          layers.push({ input: p.data, left: horizontal ? off : 0, top: horizontal ? labelH : off });
          if (a.op === 'compare') texts.push({ text: a.labels[i] ?? '', x: off + p.info.width / 2, y: labelH * 0.72, size: Math.round(labelH * 0.55), color: a.color, anchor: 'middle', weight: 'bold' });
          off += (horizontal ? p.info.width : p.info.height) + a.gap;
        });
        if (texts.length) layers.push({ input: await textLayer(W, H, texts), left: 0, top: 0 });
        const img = sharp({ create: { width: W, height: H, channels: 4, background: bg } }).composite(layers);
        return { text: (await saveOne(img, inputs[0]!, a.op)).line };
      }
      // grid, contact_sheet, sprite
      const n = inputs.length;
      const cols = a.columns ?? Math.ceil(Math.sqrt(n));
      const rowsN = Math.ceil(n / cols);
      const cellW = a.op === 'sprite' ? Math.max(...(await Promise.all(inputs.map(async (f) => (await openImage(f)).metadata().then((m) => m.width!))))) : a.cell;
      const cellH = a.op === 'sprite' ? Math.max(...(await Promise.all(inputs.map(async (f) => (await openImage(f)).metadata().then((m) => m.height!))))) : a.cell;
      const labelH = a.op === 'contact_sheet' ? Math.max(14, Math.round(cellW * 0.08)) + 8 : 0;
      const gap = a.op === 'sprite' ? 0 : a.gap;
      const W = cols * cellW + (cols + 1) * gap, H = rowsN * (cellH + labelH) + (rowsN + 1) * gap;
      const layers: import('sharp').OverlayOptions[] = [];
      const texts: Parameters<typeof textLayer>[2] = [];
      const css: string[] = [];
      for (let i = 0; i < n; i++) {
        const c = i % cols, r = Math.floor(i / cols);
        const x = gap + c * (cellW + gap), y = gap + r * (cellH + labelH + gap);
        const fit = a.op === 'sprite' ? (await openImage(inputs[i]!)).png() : (await openImage(inputs[i]!)).resize(cellW, cellH, { fit: a.op === 'contact_sheet' ? 'contain' : 'cover', background: bg });
        layers.push({ input: await fit.toBuffer(), left: x, top: y });
        if (a.op === 'contact_sheet') {
          let name = basename(inputs[i]!);
          const fs = labelH - 8;
          while (textWidth(name, fs) > cellW && name.length > 6) name = `${name.slice(0, Math.floor(name.length / 2) - 1)}…${name.slice(Math.ceil(name.length / 2) + 1)}`;
          texts.push({ text: name, x: x + cellW / 2, y: y + cellH + fs + 2, size: fs, color: a.color, anchor: 'middle' });
        }
        if (a.op === 'sprite') css.push(`.sprite-${basename(inputs[i]!, extname(inputs[i]!)).replace(/[^a-z0-9_-]/gi, '-')} { background-position: -${x}px -${y}px; width: ${cellW}px; height: ${cellH}px; }`);
      }
      if (texts.length) layers.push({ input: await textLayer(W, H, texts), left: 0, top: 0 });
      const img = sharp({ create: { width: W, height: H, channels: 4, background: a.op === 'sprite' ? { r: 0, g: 0, b: 0, alpha: 0 } : bg } }).composite(layers);
      const saved = await saveOne(img, inputs[0]!, a.op === 'sprite' ? 'sprite' : a.op === 'grid' ? 'grid' : 'sheet', a.op === 'grid' ? 'jpeg' : 'png');
      if (a.op === 'sprite') {
        const cssPath = saved.out.replace(/\.[^.]+$/, '.css');
        const cssText = `[class^="sprite-"] { background-image: url("${basename(saved.out)}"); background-repeat: no-repeat; display: inline-block; }\n${css.join('\n')}\n`;
        writeFileSync(cssPath, cssText);
        return { text: `${saved.line}\nCSS: ${cssPath}\n\n${cssText}` };
      }
      return { text: `${saved.line} — ${n} images in ${cols}×${rowsN}.` };
    }

    if (a.op === 'split') {
      const rowsN = a.rows ?? 1, cols = a.columns ?? 3;
      return runBatch(inputs, async (input) => {
        const raw = await (await openImage(input)).png().toBuffer({ resolveWithObject: true });
        const tw = Math.floor(raw.info.width / cols), th = Math.floor(raw.info.height / rowsN);
        const dir = a.output_dir ? expandPath(a.output_dir) : join(expandPath(input).replace(/[^/\\]+$/, ''), `${basename(input, extname(input))}-tiles`);
        mkdirSync(dir, { recursive: true });
        const format: OutFormat = a.format ?? (formatFromExt(input) === 'jpeg' ? 'jpeg' : 'png');
        const files: string[] = [];
        for (let r = 0; r < rowsN; r++) for (let c = 0; c < cols; c++) {
          const buf = await encode(sharp(raw.data).extract({ left: c * tw, top: r * th, width: tw, height: th }), format, { quality: 92 });
          const p = join(dir, `${basename(input, extname(input))}-${r * cols + c + 1}${extFor(format)}`);
          saveFile(p, buf, a.overwrite);
          files.push(basename(p));
        }
        return `${basename(input)} → ${rowsN * cols} tiles of ${tw}×${th} in ${dir} (${files[0]} … ${files[files.length - 1]}; for an Instagram grid, post the last one first).`;
      }, 'Split');
    }

    return runBatch(inputs, async (input) => {
      const raw = await (await openImage(input)).png().toBuffer({ resolveWithObject: true });
      const W = raw.info.width, H = raw.info.height;
      let img = sharp(raw.data);
      let suffix = a.op;
      let defaultFmt: OutFormat = formatFromExt(input) === 'jpeg' ? 'jpeg' : 'png';
      if (a.op === 'border') {
        const b = Math.round(a.size);
        img = img.extend({ top: b, bottom: b, left: b, right: b, background: parseColor(a.color) });
      } else if (a.op === 'rounded') {
        const r = Math.min(a.size, Math.min(W, H) / 2);
        img = sharp(await img.ensureAlpha().composite([{ input: roundedMask(W, H, r), blend: 'dest-in' }]).png().toBuffer());
        defaultFmt = 'png';
      } else if (a.op === 'watermark') {
        let mark: Buffer, mw: number, mh: number;
        if (a.watermark_image) {
          const target = Math.max(8, Math.round((W * a.size) / 100));
          const m = await (await openImage(expandPath(a.watermark_image))).resize({ width: target }).ensureAlpha().png().toBuffer({ resolveWithObject: true });
          mw = m.info.width; mh = m.info.height;
          // Apply opacity by scaling the alpha channel.
          mark = await sharp(m.data).composite([{ input: Buffer.from([255, 255, 255, Math.round(255 * a.opacity)]), raw: { width: 1, height: 1, channels: 4 }, tile: true, blend: 'dest-in' }]).png().toBuffer();
        } else {
          if (!a.text) throw new Error('watermark needs text or watermark_image.');
          const fs = Math.max(10, Math.round((W * a.size) / 100 / Math.max(4, a.text.length) * 1.7));
          mw = Math.ceil(textWidth(a.text, fs, false, true) + fs * 0.4) + 8; mh = Math.ceil(fs * 1.35);
          mark = await textLayer(mw, mh, [{ text: a.text, x: 4, y: Math.round(fs * 1.02), size: fs, color: a.color, opacity: a.opacity, weight: 'bold', stroke: toHex(parseColor(a.color)) === '#000000' ? '#ffffff' : '#000000', strokeWidth: Math.max(1, fs / 18) }]);
        }
        const margin = Math.round(Math.min(W, H) * 0.03);
        if (a.position === 'tile') {
          const sx = mw * 2, sy = mh * 3;
          const layers: import('sharp').OverlayOptions[] = [];
          for (let y = Math.round(mh * 0.5), row = 0; y + mh <= H; y += sy, row++) for (let x = row % 2 ? Math.round(mw * 1.25) : Math.round(mw * 0.25); x + mw <= W; x += sx) layers.push({ input: mark, left: x, top: y });
          if (!layers.length) layers.push({ input: mark, ...place('center', W, H, Math.min(mw, W), Math.min(mh, H), 0) });
          img = img.composite(layers);
        } else img = img.composite([{ input: mark, ...place(a.position, W, H, Math.min(mw, W), Math.min(mh, H), margin) }]);
      } else if (a.op === 'caption') {
        if (!a.text) throw new Error('caption needs text.');
        const fs = Math.max(12, Math.round(W / 28));
        const lines = wrapText(a.text, fs, W * 0.92);
        const barH = Math.round(lines.length * fs * 1.35 + fs);
        const bar = await svgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${barH}"><rect width="100%" height="100%" fill="${toHex(bg)}"/>${lines.map((l, i) => `<text x="${W / 2}" y="${fs * 1.2 + i * fs * 1.35}" font-family="${FONT_SANS}" font-size="${fs}" fill="${a.color}" text-anchor="middle">${xml(l)}</text>`).join('')}</svg>`);
        const top = a.position.startsWith('top');
        img = sharp({ create: { width: W, height: H + barH, channels: 4, background: bg } }).composite([{ input: raw.data, left: 0, top: top ? barH : 0 }, { input: bar.png, left: 0, top: top ? 0 : H }]);
      } else if (a.op === 'meme') {
        if (!a.top_text && !a.bottom_text) throw new Error('meme needs top_text and/or bottom_text.');
        const items: Parameters<typeof textLayer>[2] = [];
        const add = (t: string, fromTop: boolean) => {
          const up = t.toUpperCase();
          let fs = Math.round(H / 8);
          let lines = wrapText(up, fs, W * 0.94);
          while ((lines.length > 2 || lines.some((l) => textWidth(l, fs) > W * 0.94)) && fs > 12) { fs -= 2; lines = wrapText(up, fs, W * 0.94); }
          lines.forEach((l, i) => {
            const y = fromTop ? fs * 1.05 + i * fs * 1.1 + H * 0.02 : H - H * 0.03 - (lines.length - 1 - i) * fs * 1.1;
            items.push({ text: l, x: W / 2, y, size: fs, color: '#ffffff', anchor: 'middle', weight: 'bold', stroke: '#000000', strokeWidth: Math.max(2, fs / 9) });
          });
        };
        if (a.top_text) add(a.top_text, true);
        if (a.bottom_text) add(a.bottom_text, false);
        img = img.composite([{ input: await textLayer(W, H, items), left: 0, top: 0 }]);
        suffix = 'meme';
      }
      const format: OutFormat = a.format ?? (a.output_file ? formatFromExt(a.output_file) ?? defaultFmt : defaultFmt);
      const buf = await encode(img, format);
      const out = saveFile(outputPathFor(input, a, { suffix, ext: extFor(format), multi: inputs.length > 1 }), buf, a.overwrite);
      const m = await sharp(buf).metadata();
      return `${basename(input)} → ${out} (${m.width}×${m.height}, ${humanBytes(buf.length)})`;
    }, 'Done:');
  },
});

// ---------------------------------------------------------------- mockup

export const GRADIENTS: Record<string, [string, string]> = {
  sunset: ['#ff7e5f', '#feb47b'], ocean: ['#2193b0', '#6dd5ed'], purple: ['#7f7fd5', '#91eae4'], candy: ['#f093fb', '#f5576c'],
  forest: ['#134e5e', '#71b280'], night: ['#0f2027', '#2c5364'], peach: ['#ffecd2', '#fcb69f'], mono: ['#e0e0e0', '#f5f5f5'],
};

export const imageMockup = defineTool({
  name: 'image_mockup',
  title: 'Put screenshots in device and window frames',
  category: 'image',
  description: `Turn a screenshot into a polished image for docs, launches or social posts: frame (browser, browser_dark, macos, windows, phone, laptop, none), a background (gradient: ${Object.keys(GRADIENTS).join(', ')}; or any hex colour; or transparent), padding and a soft shadow. Browser frames can show a URL; windows can show a title.`,
  input: {
    ...imageIn,
    frame: z.enum(['browser', 'browser_dark', 'macos', 'windows', 'phone', 'laptop', 'none']).default('browser'),
    background: z.string().default('purple').describe('Gradient name, hex colour, or "transparent".'),
    padding: z.number().int().min(0).max(400).default(64),
    shadow: z.boolean().default(true),
    url: z.string().optional().describe('browser: address bar text.'),
    title: z.string().optional().describe('macos/windows: window title.'),
    max_width: z.number().int().min(200).max(4000).default(1600).describe('Screenshots wider than this are scaled down first.'),
    format: z.enum(['png', 'jpeg', 'webp']).optional(),
    ...imageOut,
  },
  example: { file: '~/Desktop/Screenshot.png', frame: 'browser', background: 'ocean', padding: 64, shadow: true, url: 'getmcp.sh', max_width: 1600, overwrite: false },
  selftest: (tmp) => ({ file: sample('photo.jpg'), frame: 'browser', url: 'getmcp.sh', output_dir: tmp }),
  async run(a) {
    const sharp = await getSharp();
    const inputs = await resolveImages(a);
    return runBatch(inputs, async (input) => {
      const shot = await (await openImage(input)).resize({ width: a.max_width, withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
      const w = shot.info.width, h = shot.info.height;
      const s = Math.max(0.6, w / 1200);
      const dark = a.frame === 'browser_dark';
      // Frame geometry: where the screenshot sits inside the device/window.
      let fw = w, fh = h, sx = 0, sy = 0, radius = 10 * s, frameSvg = '', screenRadius = 0, overlaySvg = '';
      if (a.frame === 'browser' || a.frame === 'browser_dark') {
        const bar = Math.round(52 * s);
        fh = h + bar; sy = bar;
        const pillW = Math.min(w * 0.55, 620 * s);
        frameSvg = `<rect width="${fw}" height="${fh}" rx="${radius}" fill="${dark ? '#202124' : '#f1f3f4'}"/>
          ${['#ff5f57', '#febc2e', '#28c840'].map((c, i) => `<circle cx="${(20 + i * 20) * s}" cy="${bar / 2}" r="${6 * s}" fill="${c}"/>`).join('')}
          <rect x="${(fw - pillW) / 2}" y="${bar * 0.2}" width="${pillW}" height="${bar * 0.6}" rx="${bar * 0.3}" fill="${dark ? '#303134' : '#ffffff'}"/>
          ${a.url ? `<text x="${fw / 2}" y="${bar * 0.5 + 5 * s}" font-family="${FONT_SANS}" font-size="${13 * s}" fill="${dark ? '#bdc1c6' : '#5f6368'}" text-anchor="middle">🔒 ${xml(a.url)}</text>` : ''}`;
      } else if (a.frame === 'macos') {
        const bar = Math.round(38 * s);
        fh = h + bar; sy = bar;
        frameSvg = `<rect width="${fw}" height="${fh}" rx="${radius}" fill="#ececec"/>
          ${['#ff5f57', '#febc2e', '#28c840'].map((c, i) => `<circle cx="${(18 + i * 20) * s}" cy="${bar / 2}" r="${6 * s}" fill="${c}"/>`).join('')}
          ${a.title ? `<text x="${fw / 2}" y="${bar / 2 + 4.5 * s}" font-family="${FONT_SANS}" font-size="${13 * s}" fill="#4d4d4d" text-anchor="middle">${xml(a.title)}</text>` : ''}`;
      } else if (a.frame === 'windows') {
        const bar = Math.round(34 * s);
        fh = h + bar; sy = bar; radius = 8 * s;
        const bw = 46 * s;
        frameSvg = `<rect width="${fw}" height="${fh}" rx="${radius}" fill="#f3f3f3"/>
          ${a.title ? `<text x="${14 * s}" y="${bar / 2 + 4.5 * s}" font-family="${FONT_SANS}" font-size="${12 * s}" fill="#1f1f1f">${xml(a.title)}</text>` : ''}
          <path d="M${fw - bw * 2.5 - 5 * s} ${bar / 2} h${10 * s}" stroke="#1f1f1f" stroke-width="${s}"/>
          <rect x="${fw - bw * 1.5 - 5 * s}" y="${bar / 2 - 5 * s}" width="${10 * s}" height="${10 * s}" fill="none" stroke="#1f1f1f" stroke-width="${s}"/>
          <path d="M${fw - bw * 0.5 - 5 * s} ${bar / 2 - 5 * s} l${10 * s} ${10 * s} M${fw - bw * 0.5 + 5 * s} ${bar / 2 - 5 * s} l${-10 * s} ${10 * s}" stroke="#1f1f1f" stroke-width="${s}"/>`;
      } else if (a.frame === 'phone') {
        const bez = Math.round(Math.max(12, w * 0.045));
        fw = w + bez * 2; fh = h + bez * 2; sx = bez; sy = bez;
        radius = Math.round(fw * 0.12); screenRadius = Math.max(4, radius - bez);
        const notchW = w * 0.3, notchH = Math.max(8, bez * 1.1);
        frameSvg = `<rect width="${fw}" height="${fh}" rx="${radius}" fill="#111"/><rect x="2" y="2" width="${fw - 4}" height="${fh - 4}" rx="${radius - 2}" fill="none" stroke="#3a3a3a" stroke-width="2"/>
`;
        overlaySvg = `<rect x="${(fw - notchW) / 2}" y="${bez + notchH * 0.4}" width="${notchW}" height="${notchH}" rx="${notchH / 2}" fill="#000"/>`;
      } else if (a.frame === 'laptop') {
        const bez = Math.round(Math.max(10, w * 0.025));
        const baseH = Math.round(w * 0.045);
        const extra = Math.round(w * 0.08);
        fw = w + bez * 2 + extra * 2; fh = h + bez * 2 + baseH; sx = bez + extra; sy = bez;
        screenRadius = 2;
        frameSvg = `<rect x="${extra}" width="${w + bez * 2}" height="${h + bez * 2}" rx="${bez}" fill="#1c1c1e"/>
          <path d="M0 ${h + bez * 2} H${fw} L${fw - extra * 0.25} ${fh} H${extra * 0.25} Z" fill="#c9c9cc"/>
          <rect x="${fw / 2 - w * 0.08}" y="${h + bez * 2}" width="${w * 0.16}" height="${baseH * 0.28}" rx="${baseH * 0.14}" fill="#a9a9ad"/>`;
        radius = 0;
      }
      const pad = a.padding;
      const W = fw + pad * 2, H = fh + pad * 2;
      const grad = GRADIENTS[a.background];
      const bgSvg = a.background === 'transparent' ? '' : grad
        ? `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${grad[0]}"/><stop offset="1" stop-color="${grad[1]}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>`
        : `<rect width="100%" height="100%" fill="${toHex(parseColor(a.background))}"/>`;
      const shadowSvg = a.shadow ? `<filter id="sh" x="-20%" y="-20%" width="140%" height="160%"><feDropShadow dx="0" dy="${18 * s}" stdDeviation="${22 * s}" flood-color="#000" flood-opacity="0.35"/></filter>` : '';
      const frameGroup = a.frame === 'none'
        ? `<rect width="${fw}" height="${fh}" rx="${radius}" fill="#fff"/>`
        : frameSvg;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${bgSvg}<defs>${shadowSvg}</defs><g transform="translate(${pad} ${pad})"${a.shadow ? ' filter="url(#sh)"' : ''}>${frameGroup}</g></svg>`;
      const base = (await svgToPng(svg, { systemFonts: true })).png;
      // Round the screenshot to fit the frame (bottom corners for windows, all corners for devices).
      const sr = a.frame === 'phone' || a.frame === 'laptop' ? screenRadius : a.frame === 'none' ? radius : radius;
      const mask = a.frame === 'phone' || a.frame === 'laptop' || a.frame === 'none'
        ? roundedMask(w, h, sr)
        : Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><path d="M0 0 H${w} V${h - sr} Q${w} ${h} ${w - sr} ${h} H${sr} Q0 ${h} 0 ${h - sr} Z"/></svg>`);
      const clipped = await sharp(shot.data).ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
      const layers: import('sharp').OverlayOptions[] = [{ input: clipped, left: pad + sx, top: pad + sy }];
      if (overlaySvg) layers.push({ input: (await svgToPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><g transform="translate(${pad} ${pad})">${overlaySvg}</g></svg>`)).png, left: 0, top: 0 });
      const img = sharp(base).composite(layers);
      const format: OutFormat = a.format ?? (a.output_file ? formatFromExt(a.output_file) ?? 'png' : 'png');
      const buf = await encode(img, format);
      const out = saveFile(outputPathFor(input, a, { suffix: `${a.frame}-mockup`, ext: extFor(format), multi: inputs.length > 1 }), buf, a.overwrite);
      return `${basename(input)} → ${out} (${W}×${H}, ${a.frame} frame, ${humanBytes(buf.length)})`;
    }, 'Framed');
  },
});

// ---------------------------------------------------------------- background

export const imageBackground = defineTool({
  name: 'image_background',
  title: 'Remove or replace image backgrounds',
  category: 'image',
  description:
    'remove: make the background transparent. method ai finds the subject with a local AI model (people, products, animals, objects on any background, including busy photos; runs on this computer, one-time download on first use); method auto flood-fills from the edges using the edge colour (instant, best for product shots and logos on plain backgrounds); method color removes a colour everywhere (green screen; spill is reduced). replace: same, then put a new colour or image behind. signature: lift ink from a photo of a signature into a transparent PNG, optionally recoloured.',
  input: {
    ...imageIn,
    op: z.enum(['remove', 'replace', 'signature']).default('remove'),
    method: z.enum(['auto', 'color', 'ai']).default('auto').describe('auto: plain backgrounds, from the edge colour. color: one colour everywhere (green screen). ai: any background, with a local AI model.'),
    model: z.enum(['quality', 'fast']).default('quality').describe('method ai: quality (IS-Net, 170 MB, cleaner edges) or fast (U²-Net small, 4 MB).'),
    install_engine: z.boolean().default(false).describe('method ai: allow the one-time download of the AI engine. Ask the user first.'),
    color: z.string().optional().describe('Background colour to remove (default: detected from the edges). For green screen use #00ff00.'),
    tolerance: z.number().min(0).max(100).default(18).describe('How far a colour may be from the background and still count (0–100).'),
    feather: z.number().min(0).max(20).default(1).describe('Soften the cut edge (px).'),
    new_background: z.string().optional().describe('replace: hex colour, or a path to an image.'),
    ink_color: z.string().optional().describe('signature: recolour the ink, e.g. #0b3d91 (default: keep).'),
    trim: z.boolean().default(false).describe('Crop away the empty area afterwards.'),
    ...imageOut,
  },
  example: { file: '~/Desktop/product.jpg', op: 'remove', method: 'auto', model: 'quality', install_engine: false, tolerance: 18, feather: 1, trim: true, overwrite: false },
  selftest: (tmp) => ({ file: sample('product.png'), op: 'remove', trim: true, output_dir: tmp }),
  async run(a) {
    const sharp = await getSharp();
    const inputs = await resolveImages(a);
    const ai = a.method === 'ai' && a.op !== 'signature' ? AI_MODELS[a.model] : undefined;
    const installed = ai ? await ensureEngine(ai, { install: a.install_engine }) : [];
    const result = await runBatch(inputs, async (input) => {
      const { data, info } = await (await openImage(input)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const W = info.width, H = info.height, n = W * H;
      const alpha = Buffer.alloc(n, 255);
      let note = '';
      if (a.op === 'signature') {
        // Paper is the bright majority; ink is what is clearly darker. Alpha follows darkness.
        const lums: number[] = [];
        for (let i = 0; i < n; i++) lums.push(lum(data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!));
        const sorted = [...lums].sort((x, y) => x - y);
        const paper = sorted[Math.floor(n * 0.7)]!;
        const cut = paper - Math.max(25, a.tolerance * 2);
        const ink = a.ink_color ? parseColor(a.ink_color) : undefined;
        for (let i = 0; i < n; i++) {
          const l = lums[i]!;
          const k = l >= cut ? 0 : Math.min(1, (cut - l) / Math.max(1, cut * 0.6));
          alpha[i] = Math.round(k * 255);
          if (ink) { data[i * 4] = ink.r; data[i * 4 + 1] = ink.g; data[i * 4 + 2] = ink.b; }
        }
        note = ink ? `ink recoloured to ${toHex(ink)}` : 'ink kept';
      } else if (ai) {
        const rgb = Buffer.alloc(n * 3);
        for (let i = 0; i < n; i++) { rgb[i * 3] = data[i * 4]!; rgb[i * 3 + 1] = data[i * 4 + 1]!; rgb[i * 3 + 2] = data[i * 4 + 2]!; }
        const mask = await foregroundMask(rgb, W, H, ai);
        // Clean up the model's faint haze: near-zero becomes fully clear, near-full fully solid.
        let removed = 0;
        for (let i = 0; i < n; i++) {
          const v = mask[i]!;
          alpha[i] = v < 12 ? 0 : v > 243 ? 255 : v;
          if (alpha[i] === 0) removed++;
        }
        note = `AI ${a.model} model, ${Math.round((removed / n) * 100)}% removed`;
        if (removed === 0) note += ' (no background found)';
      } else {
        // Background colour: given, or the most common colour along the border.
        let bgc: RGB;
        if (a.color) bgc = parseColor(a.color);
        else {
          const counts = new Map<number, { n: number; r: number; g: number; b: number }>();
          const take = (x: number, y: number) => {
            const i = (y * W + x) * 4; const k = ((data[i]! >> 3) << 10) | ((data[i + 1]! >> 3) << 5) | (data[i + 2]! >> 3);
            const e = counts.get(k) ?? { n: 0, r: 0, g: 0, b: 0 }; e.n++; e.r += data[i]!; e.g += data[i + 1]!; e.b += data[i + 2]!; counts.set(k, e);
          };
          for (let x = 0; x < W; x++) { take(x, 0); take(x, H - 1); }
          for (let y = 0; y < H; y++) { take(0, y); take(W - 1, y); }
          const top = [...counts.values()].sort((p, q) => q.n - p.n)[0]!;
          bgc = { r: top.r / top.n, g: top.g / top.n, b: top.b / top.n, alpha: 1 };
        }
        const tol = (a.tolerance / 100) * 441.7;
        const dist = (i: number) => Math.hypot(data[i * 4]! - bgc.r, data[i * 4 + 1]! - bgc.g, data[i * 4 + 2]! - bgc.b);
        if (a.method === 'color') {
          for (let i = 0; i < n; i++) { const d = dist(i); if (d <= tol) alpha[i] = 0; else if (d <= tol * 1.5) alpha[i] = Math.round(((d - tol) / (tol * 0.5)) * 255); }
          // Spill: pull the key colour's dominant channel down on kept pixels.
          const key = bgc.g >= bgc.r && bgc.g >= bgc.b ? 1 : bgc.b >= bgc.r ? 2 : 0;
          for (let i = 0; i < n; i++) if (alpha[i]) { const o = [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!]; const others = o.filter((_, j) => j !== key); const lim = Math.max(...others); if (o[key]! > lim) data[i * 4 + key] = lim; }
        } else {
          const seen = new Uint8Array(n);
          const stack: number[] = [];
          const push = (i: number) => { if (!seen[i] && dist(i) <= tol) { seen[i] = 1; stack.push(i); } };
          for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
          for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
          while (stack.length) {
            const i = stack.pop()!; alpha[i] = 0;
            const x = i % W, y = (i / W) | 0;
            if (x > 0) push(i - 1); if (x < W - 1) push(i + 1); if (y > 0) push(i - W); if (y < H - 1) push(i + W);
          }
        }
        const removed = alpha.reduce((s, v) => s + (v === 0 ? 1 : 0), 0);
        note = `background ${toHex(bgc)}, ${Math.round((removed / n) * 100)}% removed`;
        if (removed === 0) note += ' (nothing matched: raise tolerance or set color)';
      }
      let mask = alpha;
      if (a.feather > 0 && a.op !== 'signature') mask = await sharp(alpha, { raw: { width: W, height: H, channels: 1 } }).blur(Math.max(0.3, a.feather)).extractChannel(0).raw().toBuffer();
      for (let i = 0; i < n; i++) data[i * 4 + 3] = Math.min(data[i * 4 + 3]!, mask[i]!);
      let img = sharp(data, { raw: { width: W, height: H, channels: 4 } });
      if (a.trim) {
        // Crop to the bounding box of visible pixels.
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (data[(y * W + x) * 4 + 3]! > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 >= x0) img = sharp(await img.png().toBuffer()).extract({ left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 });
      }
      let format: OutFormat = 'png';
      if (a.op === 'replace') {
        if (!a.new_background) throw new Error('replace needs new_background (a hex colour or an image path).');
        const cut = await img.png().toBuffer({ resolveWithObject: true });
        const isFile = existsSync(expandPath(a.new_background));
        const bgLayer = isFile
          ? await (await openImage(expandPath(a.new_background))).resize(cut.info.width, cut.info.height, { fit: 'cover' }).png().toBuffer()
          : await sharp({ create: { width: cut.info.width, height: cut.info.height, channels: 4, background: parseColor(a.new_background) } }).png().toBuffer();
        img = sharp(bgLayer).composite([{ input: cut.data }]);
        if (a.output_file && formatFromExt(a.output_file)) format = formatFromExt(a.output_file)!;
        note += `, new background ${isFile ? basename(a.new_background) : a.new_background}`;
      }
      const buf = await encode(img, format);
      const out = saveFile(outputPathFor(input, a, { suffix: a.op === 'signature' ? 'signature' : a.op === 'replace' ? 'new-bg' : 'nobg', ext: extFor(format), multi: inputs.length > 1 }), buf, a.overwrite);
      const m = await sharp(buf).metadata();
      return `${basename(input)} → ${out} (${m.width}×${m.height}, ${note})`;
    }, 'Done:');
    if (installed.length) result.text = `Installed the AI engine (${installed.join(', ')}) in ${engineDir()}.\n${result.text}`;
    return result;
  },
});

// ---------------------------------------------------------------- icons

const IOS_ICONS = [[20, 2], [20, 3], [29, 2], [29, 3], [40, 2], [40, 3], [60, 2], [60, 3], [20, 1], [29, 1], [40, 1], [76, 1], [76, 2], [83.5, 2], [1024, 1]] as const;
const ANDROID_ICONS = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 } as const;

export const imageIcons = defineTool({
  name: 'image_icons',
  title: 'Favicons, app icons and placeholders',
  category: 'image',
  description:
    'favicon: a complete website icon set from a logo (favicon.ico with 16/32/48, PNGs, apple-touch-icon, Android Chrome icons, site.webmanifest) plus the HTML <link> tags. app_icons: iOS AppIcon set with Contents.json and Android mipmap launcher icons. text_icon: make an icon from letters or an emoji (colours, shape) — use it as the source for favicon too. placeholder: a sized placeholder image (e.g. 1200×630 with its size written on it).',
  input: {
    file: z.string().optional().describe('Source image (square works best; SVG gives the sharpest result).'),
    op: z.enum(['favicon', 'app_icons', 'text_icon', 'placeholder']).default('favicon'),
    platform: z.enum(['ios', 'android', 'both']).default('both').describe('app_icons.'),
    text: z.string().optional().describe('text_icon: 1–3 letters or an emoji. placeholder: label (default "W×H").'),
    background: z.string().default('#4f46e5'),
    color: z.string().default('#ffffff').describe('Text colour.'),
    shape: z.enum(['square', 'rounded', 'circle']).default('rounded').describe('text_icon shape.'),
    padding: z.number().min(0).max(40).default(0).describe('Space around the logo, % of the icon (apple-touch and app icons get a solid background).'),
    width: z.number().int().min(1).max(8000).default(1200).describe('placeholder.'),
    height: z.number().int().min(1).max(8000).default(630).describe('placeholder.'),
    name: z.string().default('My Site').describe('favicon: app name for site.webmanifest.'),
    output_dir: z.string().optional().describe('Folder for the icon set. Default: next to the source, "<name>-icons".'),
    output_file: z.string().optional().describe('text_icon/placeholder: file to write (png or svg).'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Projects/site/logo.svg', op: 'favicon', platform: 'both', background: '#ffffff', color: '#ffffff', shape: 'rounded', padding: 8, width: 1200, height: 630, name: 'Acme', output_dir: '~/Projects/site/public', overwrite: false },
  selftest: (tmp) => ({ file: sample('logo.png'), op: 'favicon', name: 'getmcp', output_dir: tmp }),
  async run(a) {
    const sharp = await getSharp();
    const textIconSvg = (size: number) => {
      const t = a.text ?? 'G';
      const r = a.shape === 'circle' ? size / 2 : a.shape === 'rounded' ? size * 0.22 : 0;
      const fs = size * ([...t].length === 1 ? 0.6 : [...t].length === 2 ? 0.46 : 0.36);
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" rx="${r}" fill="${toHex(parseColor(a.background))}"/><text x="50%" y="50%" dy="0.36em" font-family="${FONT_SANS}" font-weight="bold" font-size="${fs}" fill="${a.color}" text-anchor="middle">${xml(t)}</text></svg>`;
    };
    if (a.op === 'placeholder') {
      const label = a.text ?? `${a.width}×${a.height}`;
      const fs = Math.max(10, Math.min(a.width / Math.max(4, label.length) * 1.3, a.height / 3));
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${a.width}" height="${a.height}"><rect width="100%" height="100%" fill="${toHex(parseColor(a.background))}"/><text x="50%" y="50%" dy="0.36em" font-family="${FONT_SANS}" font-size="${fs}" fill="${a.color}" text-anchor="middle">${xml(label)}</text></svg>`;
      const path = expandPath(a.output_file ?? `placeholder-${a.width}x${a.height}.png`);
      const out = saveFile(path, path.endsWith('.svg') ? svg : (await svgToPng(svg)).png, a.overwrite);
      return { text: `Saved ${a.width}×${a.height} placeholder to ${out}`, data: { output_file: out } };
    }
    if (a.op === 'text_icon') {
      const path = expandPath(a.output_file ?? `icon-${(a.text ?? 'G').replace(/[^a-z0-9]/gi, '') || 'emoji'}.png`);
      const out = saveFile(path, path.endsWith('.svg') ? textIconSvg(512) : (await svgToPng(textIconSvg(512), { systemFonts: true })).png, a.overwrite);
      return { text: `Saved 512×512 text icon to ${out}. Pass it as \`file\` with op "favicon" for a full icon set.`, data: { output_file: out } };
    }
    // Source: a file, or a text icon when only text is given.
    let source: Buffer;
    let stem = 'icon';
    if (a.file) {
      const [f] = await resolveImages({ file: a.file });
      stem = basename(f!, extname(f!));
      source = extname(f!).toLowerCase() === '.svg'
        ? await (await getSharp())(f!, { density: 600 }).resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
        : await (await openImage(f!)).resize(1024, 1024, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    } else if (a.text) source = (await svgToPng(textIconSvg(1024), { systemFonts: true })).png;
    else throw new Error('Give `file` (a logo) or `text` (letters or an emoji).');
    const dir = a.output_dir ? expandPath(a.output_dir) : join(a.file ? expandPath(a.file).replace(/[^/\\]+$/, '') : process.cwd(), `${stem}-icons`);
    mkdirSync(dir, { recursive: true });
    const solid = parseColor(a.background);
    const icon = async (size: number, opaque = false, pad = a.padding) => {
      const inner = Math.max(1, Math.round(size * (1 - (2 * pad) / 100)));
      const fg = await sharp(source).resize(inner, inner, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      return sharp({ create: { width: size, height: size, channels: 4, background: opaque ? { ...solid, alpha: 1 } : { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: fg, gravity: 'centre' }]).png().toBuffer();
    };
    const written: string[] = [];
    const put = (rel: string, data: Buffer | string) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); saveFile(p, data, a.overwrite); written.push(rel); };
    if (a.op === 'favicon') {
      put('favicon.ico', encodeIco(await Promise.all([16, 32, 48].map(async (s) => ({ size: s, png: await icon(s, false, Math.min(a.padding, 6)) })))));
      put('favicon-16x16.png', await icon(16, false, Math.min(a.padding, 6)));
      put('favicon-32x32.png', await icon(32, false, Math.min(a.padding, 6)));
      put('apple-touch-icon.png', await icon(180, true, Math.max(a.padding, 10)));
      put('android-chrome-192x192.png', await icon(192));
      put('android-chrome-512x512.png', await icon(512));
      put('site.webmanifest', JSON.stringify({ name: a.name, short_name: a.name.slice(0, 12), icons: [{ src: '/android-chrome-192x192.png', sizes: '192x192', type: 'image/png' }, { src: '/android-chrome-512x512.png', sizes: '512x512', type: 'image/png' }], theme_color: toHex(solid), background_color: '#ffffff', display: 'standalone' }, null, 2));
      const html = ['<link rel="icon" href="/favicon.ico" sizes="48x48">', '<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">', '<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png">', '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">', '<link rel="manifest" href="/site.webmanifest">', `<meta name="theme-color" content="${toHex(solid)}">`].join('\n');
      return { text: `Wrote ${written.length} files to ${dir}:\n${written.map((w) => `  ${w}`).join('\n')}\n\nPut them in your site's public root and add to <head>:\n${html}`, data: { output_dir: dir, files: written } };
    }
    // app_icons
    if (a.platform !== 'android') {
      const images: Record<string, string>[] = [];
      for (const [pt, scale] of IOS_ICONS) {
        const px = Math.round(pt * scale);
        const idiom = pt === 1024 ? 'ios-marketing' : [76, 83.5].includes(pt) || scale === 1 ? 'ipad' : 'iphone';
        const fn = `icon-${pt}@${scale}x.png`;
        if (!written.includes(`ios/AppIcon.appiconset/${fn}`)) put(`ios/AppIcon.appiconset/${fn}`, await icon(px, true));
        images.push({ size: `${pt}x${pt}`, idiom, filename: fn, scale: `${scale}x` });
      }
      put('ios/AppIcon.appiconset/Contents.json', JSON.stringify({ images, info: { version: 1, author: 'getmcp' } }, null, 2));
    }
    if (a.platform !== 'ios') {
      for (const [d, px] of Object.entries(ANDROID_ICONS)) {
        put(`android/mipmap-${d}/ic_launcher.png`, await icon(px, true));
        const round = await sharp(await icon(px, true)).composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}"><circle cx="${px / 2}" cy="${px / 2}" r="${px / 2}"/></svg>`), blend: 'dest-in' }]).png().toBuffer();
        put(`android/mipmap-${d}/ic_launcher_round.png`, round);
      }
      put('android/play-store-512.png', await icon(512, true));
    }
    return { text: `Wrote ${written.length} files to ${dir}${a.platform !== 'android' ? '\n  ios/AppIcon.appiconset → drag into Xcode Assets.xcassets' : ''}${a.platform !== 'ios' ? '\n  android/mipmap-* → copy into app/src/main/res/' : ''}`, data: { output_dir: dir, files: written } };
  },
});

export const IMAGE_EDIT_TOOLS = [imageFilter, imageCompose, imageMockup, imageBackground, imageIcons];

