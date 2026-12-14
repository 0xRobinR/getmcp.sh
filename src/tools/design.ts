import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { basename } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, expandPath, fmt, outputFile, readTextInput, resolveInputPath, textInput, writeOutputFile } from '../lib/io.js';
import { FONT_MONO, FONT_SANS, svgToPng, xml } from '../lib/render.js';
import { humanBytes } from '../lib/image.js';

type Culori = typeof import('culori');
let culoriMod: Culori | undefined;
const C = async () => (culoriMod ??= await import('culori'));

/** Seeded PRNG (mulberry32) so "random" designs can be reproduced with the same seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- color

async function parseOrThrow(c: string) {
  const k = await C();
  const p = k.parse(c.trim());
  if (!p) throw new Error(`Cannot read the colour "${c}". Use hex (#3b82f6), rgb(), hsl(), oklch(), or a CSS name.`);
  return p;
}

async function describe(c: string) {
  const k = await C();
  const p = await parseOrThrow(c);
  const rgb = k.converter('rgb')(p);
  const hex = k.formatHex(p);
  const r = rgb.r, g = rgb.g, b = rgb.b;
  const kk = 1 - Math.max(r, g, b);
  const cmyk = kk >= 1 ? [0, 0, 0, 100] : [(1 - r - kk) / (1 - kk), (1 - g - kk) / (1 - kk), (1 - b - kk) / (1 - kk), kk].map((v) => Math.round(v * 100));
  const ok = k.converter('oklch')(p);
  const lab = k.converter('lab')(p);
  const hsl = k.converter('hsl')(p);
  const names = Object.keys(k.colorsNamed);
  const nearest = k.nearest(names, k.differenceCiede2000())(hex, 1)[0];
  return {
    hex,
    rgb: k.formatRgb(p),
    hsl: `hsl(${fmt(hsl.h ?? 0, 1)} ${fmt(hsl.s * 100, 1)}% ${fmt(hsl.l * 100, 1)}%)`,
    oklch: `oklch(${fmt(ok.l * 100, 2)}% ${fmt(ok.c, 4)} ${fmt(ok.h ?? 0, 2)})`,
    lab: `lab(${fmt(lab.l, 2)} ${fmt(lab.a, 2)} ${fmt(lab.b, 2)})`,
    cmyk: `cmyk(${cmyk.join('%, ')}%)`,
    name: nearest,
    luminance: k.wcagLuminance(p),
  };
}

async function shade(c: string, l: number, chromaScale = 1) {
  const k = await C();
  const ok = k.converter('oklch')(await parseOrThrow(c));
  return k.formatHex(k.clampChroma({ ...ok, l, c: ok.c * chromaScale }, 'oklch'));
}

async function rotate(c: string, deg: number) {
  const k = await C();
  const ok = k.converter('oklch')(await parseOrThrow(c));
  return k.formatHex(k.clampChroma({ ...ok, h: ((ok.h ?? 0) + deg + 360) % 360 }, 'oklch'));
}

async function swatches(colors: { hex: string; label?: string }[], path: string, overwrite: boolean): Promise<string> {
  const w = 160, h = 160;
  const body = colors.map((c, i) => {
    const dark = (Number.parseInt(c.hex.slice(1, 3), 16) * 0.299 + Number.parseInt(c.hex.slice(3, 5), 16) * 0.587 + Number.parseInt(c.hex.slice(5, 7), 16) * 0.114) > 150;
    return `<rect x="${i * w}" width="${w}" height="${h}" fill="${c.hex}"/><text x="${i * w + 12}" y="${h - 32}" font-family="${FONT_MONO}" font-size="15" fill="${dark ? '#111' : '#fff'}">${c.hex}</text>${c.label ? `<text x="${i * w + 12}" y="${h - 12}" font-family="${FONT_SANS}" font-size="12" fill="${dark ? '#333' : '#eee'}">${xml(c.label)}</text>` : ''}`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${colors.length * w}" height="${h}">${body}</svg>`;
  const full = expandPath(path);
  return writeOutputFile(full, full.endsWith('.svg') ? svg : (await svgToPng(svg)).png, overwrite);
}

export const color = defineTool({
  name: 'color',
  title: 'Colour converter, palettes and contrast checker',
  category: 'design',
  description:
    'convert: any CSS colour to hex, rgb, hsl, oklch, lab, cmyk and the nearest CSS name. palette: harmonies from a base colour (complementary, analogous, triadic, tetradic, split, monochrome) or a Tailwind-style 50–950 shade scale (shades). contrast: WCAG ratio for text on a background, AA/AAA results and the closest passing text colour. blindness: how colours look with protanopia, deuteranopia, tritanopia and achromatopsia. mix: smooth steps between two colours (in OKLCH, no muddy middle). Add output_file (png/svg) for a swatch image.',
  input: {
    op: z.enum(['convert', 'palette', 'contrast', 'blindness', 'mix']).default('convert'),
    color: z.string().optional().describe('The colour, e.g. "#3b82f6", "rgb(59 130 246)", "tomato".'),
    colors: z.array(z.string()).default([]).describe('blindness: several colours to check together.'),
    background: z.string().optional().describe('contrast: background colour (color is the text).'),
    other: z.string().optional().describe('mix: second colour.'),
    harmony: z.enum(['shades', 'complementary', 'analogous', 'triadic', 'tetradic', 'split', 'monochrome']).default('shades'),
    steps: z.number().int().min(2).max(20).default(5).describe('mix: number of colours.'),
    output_file: z.string().optional().describe('Write a swatch image (png or svg).'),
    overwrite: z.boolean().default(false),
  },
  example: { op: 'contrast', color: '#6b7280', background: '#ffffff', colors: [], harmony: 'shades', steps: 5, overwrite: false },
  async run(a) {
    const k = await C();
    const need = () => { if (!a.color) throw new Error(`${a.op} needs color.`); return a.color; };
    if (a.op === 'convert') {
      const d = await describe(need());
      return { text: [`HEX    ${d.hex}`, `RGB    ${d.rgb}`, `HSL    ${d.hsl}`, `OKLCH  ${d.oklch}`, `LAB    ${d.lab}`, `CMYK   ${d.cmyk}`, `Name   ${d.name} (nearest CSS name)`, `Contrast: ${fmt(k.wcagContrast(d.hex, '#ffffff'), 2)}:1 on white, ${fmt(k.wcagContrast(d.hex, '#000000'), 2)}:1 on black`].join('\n'), data: d };
    }
    if (a.op === 'palette') {
      const base = need();
      let out: { hex: string; label: string }[];
      if (a.harmony === 'shades') {
        const stops: [number, number, number][] = [[50, 0.975, 0.25], [100, 0.94, 0.4], [200, 0.88, 0.6], [300, 0.8, 0.8], [400, 0.71, 0.95], [500, 0.62, 1], [600, 0.54, 1], [700, 0.47, 0.9], [800, 0.4, 0.8], [900, 0.34, 0.65], [950, 0.25, 0.5]];
        out = await Promise.all(stops.map(async ([n, l, cs]) => ({ hex: await shade(base, l, cs), label: String(n) })));
        const css = `:root {\n${out.map((o) => `  --color-${o.label}: ${o.hex};`).join('\n')}\n}`;
        const tw = `colors: { brand: { ${out.map((o) => `${o.label}: '${o.hex}'`).join(', ')} } }`;
        const file = a.output_file ? `\n\nSwatches: ${await swatches(out, a.output_file, a.overwrite)}` : '';
        return { text: `${out.map((o) => `${o.label.padStart(3)}  ${o.hex}`).join('\n')}\n\n${css}\n\nTailwind: ${tw}${file}`, data: { colors: out } };
      }
      const rot: Record<string, [number, string][]> = {
        complementary: [[0, 'base'], [180, 'complement']],
        analogous: [[-30, '−30°'], [0, 'base'], [30, '+30°']],
        triadic: [[0, 'base'], [120, '+120°'], [240, '+240°']],
        tetradic: [[0, 'base'], [90, '+90°'], [180, '+180°'], [270, '+270°']],
        split: [[0, 'base'], [150, '+150°'], [210, '+210°']],
      };
      if (a.harmony === 'monochrome') {
        const ok = k.converter('oklch')(await parseOrThrow(base));
        out = await Promise.all([0.3, 0.45, ok.l, 0.75, 0.9].map(async (l, i) => ({ hex: await shade(base, l), label: i === 2 ? 'base' : `L ${Math.round(l * 100)}%` })));
      } else out = await Promise.all(rot[a.harmony]!.map(async ([d, label]) => ({ hex: await rotate(base, d), label })));
      const file = a.output_file ? `\n\nSwatches: ${await swatches(out, a.output_file, a.overwrite)}` : '';
      return { text: `${a.harmony} palette from ${k.formatHex(await parseOrThrow(base))}:\n${out.map((o) => `  ${o.hex}  ${o.label}`).join('\n')}${file}`, data: { colors: out } };
    }
    if (a.op === 'contrast') {
      if (!a.background) throw new Error('contrast needs background (and color for the text).');
      const fg = k.formatHex(await parseOrThrow(need())), bg = k.formatHex(await parseOrThrow(a.background));
      const ratio = k.wcagContrast(fg, bg);
      const ok = (r: number) => (ratio >= r ? '✓ pass' : '✗ fail');
      const lines = [
        `Contrast ${fmt(ratio, 2)}:1 (${fg} on ${bg})`,
        `AA  normal text (4.5:1)  ${ok(4.5)}`, `AA  large text (3:1)     ${ok(3)}`, `AAA normal text (7:1)    ${ok(7)}`, `AAA large text (4.5:1)   ${ok(4.5)}`, `UI components (3:1)      ${ok(3)}`,
      ];
      if (ratio < 4.5) {
        // Nudge the text lightness in OKLCH until AA passes; offer the closest darker and lighter versions.
        const base = k.converter('oklch')(fg)!;
        const find = (dir: number) => { for (let l = base.l; l >= 0 && l <= 1; l += dir * 0.005) { const h = k.formatHex(k.clampChroma({ ...base, l }, 'oklch')); if (k.wcagContrast(h, bg) >= 4.5) return h; } return undefined; };
        const options = [find(-1), find(1)].filter(Boolean) as string[];
        if (options.length) lines.push(`Closest text colours that pass AA: ${options.map((h) => `${h} (${fmt(k.wcagContrast(h, bg), 2)}:1)`).join(', ')}`);
      }
      return { text: lines.join('\n'), data: { ratio, aa: ratio >= 4.5, aaa: ratio >= 7 } };
    }
    if (a.op === 'blindness') {
      const list = a.colors.length ? a.colors : a.color ? [a.color] : [];
      if (!list.length) throw new Error('blindness needs color or colors.');
      const hexes = await Promise.all(list.map(async (c) => k.formatHex(await parseOrThrow(c))));
      const sims: [string, (c: string) => string][] = [
        ['protanopia (no red)', (c) => k.formatHex(k.filterDeficiencyProt(1)(k.parse(c)!))],
        ['deuteranopia (no green)', (c) => k.formatHex(k.filterDeficiencyDeuter(1)(k.parse(c)!))],
        ['tritanopia (no blue)', (c) => k.formatHex(k.filterDeficiencyTrit(1)(k.parse(c)!))],
        ['achromatopsia (no colour)', (c) => k.formatHex(k.filterGrayscale(1)(k.parse(c)!))],
      ];
      const lines = [`Original:  ${hexes.join('  ')}`];
      const warnings: string[] = [];
      for (const [name, f] of sims) {
        const out = hexes.map(f);
        lines.push(`${name.padEnd(26)} ${out.join('  ')}`);
        for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) if (k.differenceCiede2000()(out[i]!, out[j]!) < 10 && k.differenceCiede2000()(hexes[i]!, hexes[j]!) >= 10) warnings.push(`${hexes[i]} and ${hexes[j]} look alike with ${name.split(' ')[0]}`);
      }
      if (warnings.length) lines.push('', '⚠ ' + [...new Set(warnings)].join('\n⚠ '), 'Do not rely on colour alone: add labels, patterns or icons.');
      else if (hexes.length > 1) lines.push('', 'These colours stay distinguishable for all four types.');
      return { text: lines.join('\n'), data: { warnings } };
    }
    // mix
    if (!a.other) throw new Error('mix needs color and other.');
    const interp = k.interpolate([await parseOrThrow(need()), await parseOrThrow(a.other)], 'oklch');
    const out = k.samples(a.steps).map((t) => ({ hex: k.formatHex(k.clampChroma(interp(t), 'oklch')), label: `${Math.round(t * 100)}%` }));
    const file = a.output_file ? `\n\nSwatches: ${await swatches(out, a.output_file, a.overwrite)}` : '';
    return { text: `${out.map((o) => `${o.label.padStart(4)}  ${o.hex}`).join('\n')}\n\nCSS: linear-gradient(90deg in oklch, ${out[0]!.hex}, ${out[out.length - 1]!.hex})${file}`, data: { colors: out } };
  },
});

// ---------------------------------------------------------------- css_generate

const CSS_TYPES = ['gradient', 'mesh_gradient', 'box_shadow', 'text_shadow', 'glass', 'neumorphism', 'brutalism', 'button', 'blob', 'border_radius_blob', 'noise', 'pattern', 'clamp'] as const;

export const cssGenerate = defineTool({
  name: 'css_generate',
  title: 'Generate CSS: gradients, shadows, glass, buttons, patterns',
  category: 'design',
  description:
    'Ready-to-paste CSS. gradient (linear/radial/conic, smooth OKLCH stops) · mesh_gradient (layered radial blobs) · box_shadow (elevation 1–5, realistic layered) · text_shadow (glow, neon, outline, long, 3d) · glass (frosted glass card) · neumorphism (soft UI from a base colour) · brutalism (hard offset shadow, thick border) · button (primary, outline, ghost, gradient, glass, neon, brutal; with hover and focus states) · blob (organic SVG shape) · border_radius_blob (CSS blob via border-radius) · noise (SVG grain texture as a data URI) · pattern (dots, grid, stripes, diagonal, checkerboard, zigzag — pure CSS) · clamp (fluid size between two viewport widths).',
  input: {
    type: z.enum(CSS_TYPES),
    colors: z.array(z.string()).default([]).describe('Colours to use (gradient stops, mesh blobs, pattern colours).'),
    color: z.string().default('#6366f1').describe('Main colour.'),
    angle: z.number().default(135).describe('gradient angle in degrees.'),
    kind: z.enum(['linear', 'radial', 'conic']).default('linear').describe('gradient kind.'),
    style: z.string().optional().describe('text_shadow: glow|neon|outline|long|3d. button: primary|outline|ghost|gradient|glass|neon|brutal. pattern: dots|grid|stripes|diagonal|checkerboard|zigzag.'),
    level: z.number().int().min(1).max(5).default(3).describe('box_shadow elevation.'),
    size: z.number().positive().default(20).describe('pattern cell size, blob size, glass blur (px).'),
    seed: z.number().int().default(1).describe('blob/noise: change for a different random shape.'),
    min_px: z.number().optional().describe('clamp: size at the small viewport.'),
    max_px: z.number().optional().describe('clamp: size at the large viewport.'),
    min_viewport: z.number().default(320),
    max_viewport: z.number().default(1280),
    selector: z.string().default('.element'),
  },
  example: { type: 'button', colors: [], color: '#6366f1', angle: 135, kind: 'linear', style: 'gradient', level: 3, size: 20, seed: 1, min_viewport: 320, max_viewport: 1280, selector: '.btn' },
  async run(a) {
    const k = await C();
    const hex = async (c: string) => k.formatHex(await parseOrThrow(c));
    const base = await hex(a.color);
    const rgba = (h: string, al: number) => { const p = k.converter('rgb')(k.parse(h)!); return `rgb(${Math.round(p.r * 255)} ${Math.round(p.g * 255)} ${Math.round(p.b * 255)} / ${al})`; };
    const sel = a.selector;
    let css = '';
    let note = '';
    switch (a.type) {
      case 'gradient': {
        const cols = a.colors.length >= 2 ? await Promise.all(a.colors.map(hex)) : [base, await rotate(base, 60)];
        // Insert OKLCH midpoints between each pair so the browser's sRGB blend does not go grey.
        const smooth: string[] = [];
        for (let i = 0; i < cols.length - 1; i++) {
          const f = k.interpolate([cols[i]!, cols[i + 1]!], 'oklch');
          for (const t of i === 0 ? [0, 0.25, 0.5, 0.75] : [0.25, 0.5, 0.75]) smooth.push(k.formatHex(k.clampChroma(f(t), 'oklch')));
          if (i > 0 || true) smooth.push(cols[i + 1]!);
        }
        const uniq = smooth.filter((c, i) => c !== smooth[i - 1]);
        const head = a.kind === 'linear' ? `linear-gradient(${a.angle}deg, ` : a.kind === 'radial' ? 'radial-gradient(circle at center, ' : `conic-gradient(from ${a.angle}deg, `;
        css = `${sel} {\n  background: ${cols[0]};\n  background: ${head}${uniq.join(', ')}${a.kind === 'conic' ? `, ${uniq[0]}` : ''});\n}\n\n/* Modern browsers: same result, shorter */\n${sel} {\n  background: ${head.replace(', ', ' in oklch, ').replace('(circle at center in oklch, ', '(circle at center in oklch, ')}${cols.join(', ')}${a.kind === 'conic' ? `, ${cols[0]}` : ''});\n}`;
        break;
      }
      case 'mesh_gradient': {
        const cols = a.colors.length >= 3 ? await Promise.all(a.colors.map(hex)) : await Promise.all([0, 40, 160, 220].map((d) => rotate(base, d)));
        const r = rng(a.seed);
        const layers = cols.slice(1).map((c) => `radial-gradient(at ${Math.round(r() * 100)}% ${Math.round(r() * 100)}%, ${c} 0px, transparent 55%)`);
        css = `${sel} {\n  background-color: ${cols[0]};\n  background-image:\n    ${layers.join(',\n    ')};\n}`;
        break;
      }
      case 'box_shadow': {
        const n = a.level;
        const layers = Array.from({ length: n + 1 }, (_, i) => { const s = 2 ** i; return `0 ${s * 0.5}px ${s}px ${rgba('#0f172a', +(0.12 - i * 0.012).toFixed(3))}`; });
        css = `${sel} {\n  box-shadow:\n    ${layers.join(',\n    ')};\n}`;
        note = 'Layered shadows look more natural than one big blur. Raise level for higher elevation.';
        break;
      }
      case 'text_shadow': {
        const st = a.style ?? 'glow';
        const map: Record<string, string> = {
          glow: `0 0 8px ${rgba(base, 0.8)}, 0 0 24px ${rgba(base, 0.5)}`,
          neon: `0 0 4px #fff, 0 0 10px #fff, 0 0 20px ${base}, 0 0 40px ${base}, 0 0 80px ${base}`,
          outline: `-1px -1px 0 ${base}, 1px -1px 0 ${base}, -1px 1px 0 ${base}, 1px 1px 0 ${base}`,
          long: Array.from({ length: 12 }, (_, i) => `${i + 1}px ${i + 1}px 0 ${rgba(base, +(0.5 - i * 0.035).toFixed(3))}`).join(', '),
          '3d': Array.from({ length: 6 }, (_, i) => `0 ${i + 1}px 0 ${k.formatHex(k.clampChroma({ ...k.converter('oklch')(base)!, l: Math.max(0, k.converter('oklch')(base)!.l - 0.08 - i * 0.03) }, 'oklch'))}`).join(', ') + `, 0 8px 12px ${rgba('#000', 0.3)}`,
        };
        if (!map[st]) throw new Error(`text_shadow style: ${Object.keys(map).join(', ')}.`);
        css = `${sel} {\n  text-shadow: ${map[st]};\n}`;
        break;
      }
      case 'glass':
        css = `${sel} {\n  background: ${rgba('#ffffff', 0.14)};\n  border: 1px solid ${rgba('#ffffff', 0.28)};\n  border-radius: 16px;\n  box-shadow: 0 8px 32px ${rgba('#1f2687', 0.2)};\n  backdrop-filter: blur(${a.size}px) saturate(160%);\n  -webkit-backdrop-filter: blur(${a.size}px) saturate(160%);\n}`;
        note = 'Glass needs something colourful behind it (an image or gradient) to show.';
        break;
      case 'neumorphism': {
        const ok = k.converter('oklch')(base)!;
        const light = k.formatHex(k.clampChroma({ ...ok, l: Math.min(1, ok.l + 0.08) }, 'oklch'));
        const dark = k.formatHex(k.clampChroma({ ...ok, l: Math.max(0, ok.l - 0.1) }, 'oklch'));
        const d = Math.round(a.size / 2);
        css = `${sel} {\n  background: ${base};\n  border-radius: 24px;\n  box-shadow: ${d}px ${d}px ${a.size}px ${dark}, -${d}px -${d}px ${a.size}px ${light};\n}\n${sel}:active, ${sel}.pressed {\n  box-shadow: inset ${d}px ${d}px ${a.size}px ${dark}, inset -${d}px -${d}px ${a.size}px ${light};\n}`;
        note = 'Put it on a parent with the same background colour. Check text contrast: neumorphism is often too low-contrast.';
        break;
      }
      case 'brutalism':
        css = `${sel} {\n  background: ${base};\n  border: 3px solid #000;\n  box-shadow: 6px 6px 0 #000;\n  border-radius: 0;\n  transition: transform .1s, box-shadow .1s;\n}\n${sel}:hover {\n  transform: translate(-2px, -2px);\n  box-shadow: 8px 8px 0 #000;\n}\n${sel}:active {\n  transform: translate(4px, 4px);\n  box-shadow: 2px 2px 0 #000;\n}`;
        break;
      case 'button': {
        const st = a.style ?? 'primary';
        const ok = k.converter('oklch')(base)!;
        const darker = k.formatHex(k.clampChroma({ ...ok, l: Math.max(0, ok.l - 0.08) }, 'oklch'));
        const textOn = k.wcagContrast(base, '#ffffff') >= 4.5 ? '#ffffff' : '#111827';
        const common = `  display: inline-flex;\n  align-items: center;\n  gap: .5rem;\n  padding: .7rem 1.25rem;\n  font: 600 1rem/1.2 system-ui, sans-serif;\n  border-radius: .6rem;\n  cursor: pointer;\n  transition: background-color .15s, box-shadow .15s, transform .1s;`;
        const focus = `${sel}:focus-visible {\n  outline: 3px solid ${rgba(base, 0.5)};\n  outline-offset: 2px;\n}\n${sel}:disabled {\n  opacity: .5;\n  cursor: not-allowed;\n}`;
        const styles: Record<string, string> = {
          primary: `${sel} {\n${common}\n  background: ${base};\n  color: ${textOn};\n  border: none;\n}\n${sel}:hover { background: ${darker}; }\n${sel}:active { transform: translateY(1px); }`,
          outline: `${sel} {\n${common}\n  background: transparent;\n  color: ${base};\n  border: 2px solid ${base};\n}\n${sel}:hover { background: ${rgba(base, 0.08)}; }`,
          ghost: `${sel} {\n${common}\n  background: transparent;\n  color: ${base};\n  border: none;\n}\n${sel}:hover { background: ${rgba(base, 0.1)}; }`,
          gradient: `${sel} {\n${common}\n  background: linear-gradient(135deg in oklch, ${base}, ${await rotate(base, 50)});\n  color: #fff;\n  border: none;\n  box-shadow: 0 4px 14px ${rgba(base, 0.4)};\n}\n${sel}:hover { box-shadow: 0 6px 20px ${rgba(base, 0.55)}; transform: translateY(-1px); }`,
          glass: `${sel} {\n${common}\n  background: ${rgba('#ffffff', 0.15)};\n  color: #fff;\n  border: 1px solid ${rgba('#ffffff', 0.3)};\n  backdrop-filter: blur(10px);\n}\n${sel}:hover { background: ${rgba('#ffffff', 0.25)}; }`,
          neon: `${sel} {\n${common}\n  background: transparent;\n  color: ${base};\n  border: 2px solid ${base};\n  box-shadow: 0 0 8px ${base}, inset 0 0 8px ${rgba(base, 0.4)};\n  text-shadow: 0 0 6px ${base};\n}\n${sel}:hover { background: ${base}; color: #000; box-shadow: 0 0 24px ${base}; }`,
          brutal: `${sel} {\n${common}\n  background: ${base};\n  color: ${textOn};\n  border: 3px solid #000;\n  border-radius: 0;\n  box-shadow: 4px 4px 0 #000;\n}\n${sel}:hover { transform: translate(-2px, -2px); box-shadow: 6px 6px 0 #000; }\n${sel}:active { transform: translate(2px, 2px); box-shadow: 2px 2px 0 #000; }`,
        };
        if (!styles[st]) throw new Error(`button style: ${Object.keys(styles).join(', ')}.`);
        css = `${styles[st]}\n${focus}`;
        note = `Text colour ${textOn} has ${fmt(k.wcagContrast(base, textOn), 2)}:1 contrast on ${base}.`;
        break;
      }
      case 'blob': {
        const r = rng(a.seed), n = 7, s = a.size * 10, cx = s / 2;
        const pts = Array.from({ length: n }, (_, i) => { const t = (i / n) * Math.PI * 2, rad = s * (0.32 + r() * 0.14); return [cx + Math.cos(t) * rad, cx + Math.sin(t) * rad] as const; });
        // Closed Catmull-Rom spline through the points, as cubic Béziers.
        let d = `M${pts[0]![0].toFixed(1)},${pts[0]![1].toFixed(1)}`;
        for (let i = 0; i < n; i++) {
          const p0 = pts[(i - 1 + n) % n]!, p1 = pts[i]!, p2 = pts[(i + 1) % n]!, p3 = pts[(i + 2) % n]!;
          d += ` C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(1)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(1)} ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(1)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
        }
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${s} ${s}"><path fill="${base}" d="${d}Z"/></svg>`;
        css = `${svg}\n\n/* As a CSS background */\n${sel} {\n  background: url("data:image/svg+xml,${encodeURIComponent(svg).replace(/%20/g, ' ').replace(/%3D/g, '=').replace(/%3A/g, ':').replace(/%2F/g, '/').replace(/%22/g, "'")}") center / contain no-repeat;\n}`;
        note = `Change seed for a different shape (seed ${a.seed}).`;
        break;
      }
      case 'border_radius_blob': {
        const r = rng(a.seed); const v = () => Math.round(25 + r() * 50);
        const a1 = v(), b1 = v(), c1 = v(), d1 = v();
        css = `${sel} {\n  width: 300px;\n  aspect-ratio: 1;\n  background: ${base};\n  border-radius: ${a1}% ${100 - a1}% ${b1}% ${100 - b1}% / ${c1}% ${d1}% ${100 - d1}% ${100 - c1}%;\n}`;
        break;
      }
      case 'noise': {
        const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='300' height='300'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='3' seed='${a.seed}' stitchTiles='stitch'/><feColorMatrix type='saturate' values='0'/></filter><rect width='100%' height='100%' filter='url(%23n)' opacity='.35'/></svg>`;
        css = `${sel} {\n  background-color: ${base};\n  background-image: url("data:image/svg+xml,${svg.replace(/</g, '%3C').replace(/>/g, '%3E')}");\n}`;
        note = 'Grain over a flat or gradient background removes banding and adds texture.';
        break;
      }
      case 'pattern': {
        const st = a.style ?? 'dots';
        const [c1, c2] = a.colors.length >= 2 ? await Promise.all(a.colors.slice(0, 2).map(hex)) : [base, '#ffffff'];
        const s = a.size;
        const map: Record<string, string> = {
          dots: `background-color: ${c2};\n  background-image: radial-gradient(${c1} ${Math.max(1, s / 10)}px, transparent ${Math.max(1, s / 10)}px);\n  background-size: ${s}px ${s}px;`,
          grid: `background-color: ${c2};\n  background-image: linear-gradient(${c1} 1px, transparent 1px), linear-gradient(90deg, ${c1} 1px, transparent 1px);\n  background-size: ${s}px ${s}px;`,
          stripes: `background: repeating-linear-gradient(90deg, ${c1} 0 ${s / 2}px, ${c2} ${s / 2}px ${s}px);`,
          diagonal: `background: repeating-linear-gradient(45deg, ${c1} 0 ${s / 4}px, ${c2} ${s / 4}px ${s / 2}px);`,
          checkerboard: `background-color: ${c2};\n  background-image: conic-gradient(${c1} 25%, transparent 0 50%, ${c1} 0 75%, transparent 0);\n  background-size: ${s}px ${s}px;`,
          zigzag: `background-color: ${c2};\n  background-image: linear-gradient(135deg, ${c1} 25%, transparent 25%), linear-gradient(225deg, ${c1} 25%, transparent 25%), linear-gradient(45deg, ${c1} 25%, transparent 25%), linear-gradient(315deg, ${c1} 25%, ${c2} 25%);\n  background-position: ${s / 2}px 0, ${s / 2}px 0, 0 0, 0 0;\n  background-size: ${s}px ${s}px;`,
        };
        if (!map[st]) throw new Error(`pattern style: ${Object.keys(map).join(', ')}.`);
        css = `${sel} {\n  ${map[st]}\n}`;
        break;
      }
      case 'clamp': {
        if (a.min_px === undefined || a.max_px === undefined) throw new Error('clamp needs min_px and max_px.');
        css = `${sel} {\n  font-size: ${fluidClamp(a.min_px, a.max_px, a.min_viewport, a.max_viewport)};\n}`;
        note = `${a.min_px}px at ${a.min_viewport}px wide, growing to ${a.max_px}px at ${a.max_viewport}px. Uses rem so it respects the user's font size.`;
        break;
      }
    }
    return { text: note ? `${css}\n\n/* ${note} */` : css, data: { css } };
  },
});

/** CSS clamp() that grows linearly from minPx at minVw to maxPx at maxVw (rem-based). */
export function fluidClamp(minPx: number, maxPx: number, minVw: number, maxVw: number, root = 16): string {
  const slope = (maxPx - minPx) / (maxVw - minVw);
  const intercept = minPx - slope * minVw;
  const lo = Math.min(minPx, maxPx), hi = Math.max(minPx, maxPx);
  return `clamp(${fmt(lo / root, 4)}rem, ${fmt(intercept / root, 4)}rem + ${fmt(slope * 100, 4)}vw, ${fmt(hi / root, 4)}rem)`;
}

// ---------------------------------------------------------------- typography

const RATIOS: Record<string, number> = { 'minor-second': 1.067, 'major-second': 1.125, 'minor-third': 1.2, 'major-third': 1.25, 'perfect-fourth': 1.333, 'augmented-fourth': 1.414, 'perfect-fifth': 1.5, golden: 1.618 };

const PAIRINGS: Record<string, [string, string, string][]> = {
  modern: [['Inter', 'Inter', 'one family, many weights'], ['Space Grotesk', 'Inter', 'geometric headings, neutral body'], ['Manrope', 'Source Sans 3', 'clean and friendly']],
  classic: [['Playfair Display', 'Source Serif 4', 'high-contrast serif headings'], ['Libre Baskerville', 'Lato', 'bookish with a clean body'], ['Cormorant Garamond', 'Proza Libre', 'refined, literary']],
  friendly: [['Nunito', 'Nunito Sans', 'rounded, soft'], ['Poppins', 'Open Sans', 'approachable geometric'], ['Quicksand', 'Mulish', 'light and warm']],
  tech: [['JetBrains Mono', 'Inter', 'developer tools'], ['IBM Plex Sans', 'IBM Plex Mono', 'systematic, technical'], ['Space Grotesk', 'Space Mono', 'retro-futuristic']],
  editorial: [['Fraunces', 'Inter', 'expressive serif display'], ['DM Serif Display', 'DM Sans', 'magazine'], ['Newsreader', 'Public Sans', 'news and long reads']],
  elegant: [['Cormorant', 'Montserrat', 'luxury'], ['Bodoni Moda', 'Jost', 'fashion'], ['Marcellus', 'Raleway', 'classical, airy']],
  playful: [['Fredoka', 'Nunito', 'bubbly'], ['Baloo 2', 'Poppins', 'cheerful'], ['Lilita One', 'Rubik', 'bold and fun']],
  minimal: [['Work Sans', 'Work Sans', 'quiet and neutral'], ['Outfit', 'Karla', 'simple geometric'], ['Archivo', 'Archivo', 'compact, functional']],
};

/** Read name/OS2/head/maxp/post from a TTF, OTF or WOFF file. */
function inspectFont(buf: Buffer) {
  let tables: Record<string, Buffer> = {};
  const sig = buf.toString('latin1', 0, 4);
  if (sig === 'wOF2') throw new Error('WOFF2 fonts are Brotli-compressed with transformed tables; convert to TTF/WOFF first.');
  if (sig === 'wOFF') {
    const n = buf.readUInt16BE(12);
    for (let i = 0; i < n; i++) {
      const o = 44 + i * 20;
      const tag = buf.toString('latin1', o, o + 4), off = buf.readUInt32BE(o + 4), comp = buf.readUInt32BE(o + 8), orig = buf.readUInt32BE(o + 12);
      const raw = buf.subarray(off, off + comp);
      tables[tag] = comp < orig ? inflateSync(raw) : raw;
    }
  } else {
    let base = 0;
    if (sig === 'ttcf') base = buf.readUInt32BE(12);
    const n = buf.readUInt16BE(base + 4);
    for (let i = 0; i < n; i++) {
      const o = base + 12 + i * 16;
      tables[buf.toString('latin1', o, o + 4)] = buf.subarray(buf.readUInt32BE(o + 8), buf.readUInt32BE(o + 8) + buf.readUInt32BE(o + 12));
    }
  }
  const names: Record<number, string> = {};
  const nt = tables.name;
  if (nt) {
    const count = nt.readUInt16BE(2), strOff = nt.readUInt16BE(4);
    for (let i = 0; i < count; i++) {
      const o = 6 + i * 12;
      const platform = nt.readUInt16BE(o), lang = nt.readUInt16BE(o + 4), id = nt.readUInt16BE(o + 6), len = nt.readUInt16BE(o + 8), off = nt.readUInt16BE(o + 10);
      const raw = nt.subarray(strOff + off, strOff + off + len);
      if (platform === 3 && (lang === 0x409 || names[id] === undefined)) { let s = ''; for (let j = 0; j + 1 < raw.length; j += 2) s += String.fromCharCode(raw.readUInt16BE(j)); names[id] = s; }
      else if (platform === 1 && names[id] === undefined) names[id] = raw.toString('latin1');
    }
  }
  const os2 = tables['OS/2'], head = tables.head, maxp = tables.maxp, post = tables.post;
  return {
    family: names[16] ?? names[1], style: names[17] ?? names[2], full_name: names[4], version: names[5], designer: names[9], manufacturer: names[8], license: names[13], license_url: names[14],
    weight: os2 ? os2.readUInt16BE(4) : undefined, glyphs: maxp ? maxp.readUInt16BE(4) : undefined, units_per_em: head ? head.readUInt16BE(18) : undefined,
    monospace: post ? post.readUInt32BE(12) !== 0 : undefined, outlines: tables.CFF || tables.CFF2 ? 'CFF (PostScript)' : tables.glyf ? 'TrueType' : '?', variable: Boolean(tables.fvar), color: Boolean(tables.COLR || tables.CBDT || tables.sbix || tables['SVG ']),
    tables: Object.keys(tables).sort(),
  };
}

export const typography = defineTool({
  name: 'typography',
  title: 'Type scales, px↔rem, fluid sizes, font pairing, font info',
  category: 'design',
  description: `scale: a modular type scale (ratio: ${Object.entries(RATIOS).map(([k, v]) => `${k} ${v}`).join(', ')}, or a number) as px, rem and CSS variables; fluid: true gives clamp() values between two viewports. convert: px ↔ rem/em/pt. fluid: one clamp() value. readability: line-height and line-length advice for a size. pairing: Google Font pairs for a mood (${Object.keys(PAIRINGS).join(', ')}). inspect: name, weight, glyph count, licence of a TTF/OTF/WOFF file.`,
  input: {
    op: z.enum(['scale', 'convert', 'fluid', 'readability', 'pairing', 'inspect']).default('scale'),
    base: z.number().positive().default(16).describe('Base size in px.'),
    ratio: z.preprocess((v) => (typeof v === 'string' ? (Number.isFinite(Number(v)) && v.trim() ? Number(v) : v.trim().toLowerCase().replace(/[\s_]+/g, '-')) : v), z.union([z.enum(Object.keys(RATIOS) as [string, ...string[]]), z.number().min(1.01).max(3)])).default('major-third'),
    steps_up: z.number().int().min(0).max(10).default(5),
    steps_down: z.number().int().min(0).max(5).default(2),
    fluid: z.boolean().default(false).describe('scale: make each step fluid (small ratio on mobile, chosen ratio on desktop).'),
    values: z.preprocess((v) => (typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : typeof v === 'number' ? [v] : v), z.array(z.union([z.string(), z.number()]))).default([]).describe('convert: values like 24, "24px", "1.5rem", "12pt".'),
    root: z.number().positive().default(16).describe('Root font size for rem.'),
    min_px: z.number().optional(), max_px: z.number().optional(),
    min_viewport: z.number().default(320), max_viewport: z.number().default(1280),
    mood: z.enum(Object.keys(PAIRINGS) as [string, ...string[]]).default('modern'),
    file: z.string().optional().describe('inspect: font file.'),
  },
  example: { op: 'scale', base: 16, ratio: 'major-third', steps_up: 5, steps_down: 2, fluid: false, values: [], root: 16, min_viewport: 320, max_viewport: 1280, mood: 'modern' },
  run(a) {
    const r = typeof a.ratio === 'number' ? a.ratio : RATIOS[a.ratio]!;
    switch (a.op) {
      case 'scale': {
        const names = ['xs', 'sm', 'base', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', '7xl', '8xl', '9xl'];
        const rows: string[] = [], vars: string[] = [];
        for (let i = -a.steps_down; i <= a.steps_up; i++) {
          const px = a.base * r ** i;
          const name = names[i + 2] ?? `step-${i}`;
          if (a.fluid) {
            const minPx = a.base * 0.875 * Math.min(r, 1.2) ** i;
            const v = fluidClamp(minPx, px, a.min_viewport, a.max_viewport, a.root);
            rows.push(`${name.padEnd(5)} ${fmt(minPx, 2)}px → ${fmt(px, 2)}px  ${v}`);
            vars.push(`  --text-${name}: ${v};`);
          } else {
            rows.push(`${name.padEnd(5)} ${fmt(px, 2).padStart(7)}px  ${fmt(px / a.root, 4)}rem`);
            vars.push(`  --text-${name}: ${fmt(px / a.root, 4)}rem;`);
          }
        }
        return { text: `Type scale: base ${a.base}px, ratio ${r}${a.fluid ? ` (fluid ${a.min_viewport}–${a.max_viewport}px)` : ''}\n${rows.join('\n')}\n\n:root {\n${vars.join('\n')}\n}`, data: { ratio: r } };
      }
      case 'convert': {
        if (!a.values.length) throw new Error('convert needs values.');
        const lines = a.values.map((v) => {
          const m = /^\s*(-?\d*\.?\d+)\s*(px|rem|em|pt|%)?\s*$/i.exec(String(v));
          if (!m) throw new Error(`Cannot read "${v}".`);
          const n = Number(m[1]); const u = (m[2] ?? 'px').toLowerCase();
          const px = u === 'px' ? n : u === 'pt' ? (n * 96) / 72 : u === '%' ? (n / 100) * a.root : n * a.root;
          return `${String(v).padEnd(8)} = ${fmt(px, 3)}px = ${fmt(px / a.root, 4)}rem = ${fmt((px * 72) / 96, 3)}pt`;
        });
        return { text: `Root ${a.root}px\n${lines.join('\n')}` };
      }
      case 'fluid': {
        if (a.min_px === undefined || a.max_px === undefined) throw new Error('fluid needs min_px and max_px.');
        const v = fluidClamp(a.min_px, a.max_px, a.min_viewport, a.max_viewport, a.root);
        return { text: `font-size: ${v};\n/* ${a.min_px}px at ≤${a.min_viewport}px → ${a.max_px}px at ≥${a.max_viewport}px */`, data: { clamp: v } };
      }
      case 'readability': {
        const size = a.base;
        const lh = size <= 14 ? 1.6 : size <= 20 ? 1.5 : size <= 32 ? 1.3 : 1.15;
        return { text: [`For ${size}px text:`, `  line-height: ${lh} (${fmt(size * lh, 1)}px)`, `  max-width: 65ch (comfortable lines are 45–75 characters, ≈ ${Math.round(size * 0.5 * 45)}–${Math.round(size * 0.5 * 75)}px)`, `  paragraph spacing: ${fmt(size * lh * 0.75, 1)}–${fmt(size * lh, 1)}px`, size < 16 ? '  ⚠ Body text under 16px is hard to read on phones.' : '', size >= 32 ? '  Large headings read better with slightly negative letter-spacing (-0.01em to -0.02em).' : ''].filter(Boolean).join('\n') };
      }
      case 'pairing': {
        const list = PAIRINGS[a.mood]!;
        const fams = [...new Set(list.flatMap(([h, b]) => [h, b]))];
        const url = `https://fonts.googleapis.com/css2?${fams.map((f) => `family=${f.replace(/ /g, '+')}:wght@400;600;700`).join('&')}&display=swap`;
        return { text: `${a.mood} font pairings (all free on Google Fonts):\n${list.map(([h, b, why], i) => `${i + 1}. Headings: ${h} · Body: ${b} — ${why}\n   h1, h2, h3 { font-family: "${h}", system-ui, sans-serif; }  body { font-family: "${b}", system-ui, sans-serif; }`).join('\n')}\n\nLoad them (or pick one pair):\n<link rel="stylesheet" href="${url}">\nFor privacy and speed, self-host with Fontsource: npm i @fontsource/${list[0]![0].toLowerCase().replace(/ /g, '-')}` };
      }
      case 'inspect': {
        if (!a.file) throw new Error('inspect needs file.');
        const path = resolveInputPath(a.file);
        const f = inspectFont(readFileSync(path));
        const lines = [`${basename(path)}: ${f.full_name ?? f.family ?? '?'}`, `  Family: ${f.family} · Style: ${f.style} · Weight: ${f.weight ?? '?'}`, `  Version: ${f.version ?? '?'}`, `  Glyphs: ${f.glyphs ?? '?'} · Units/em: ${f.units_per_em ?? '?'} · Outlines: ${f.outlines}${f.variable ? ' · variable font' : ''}${f.monospace ? ' · monospaced' : ''}${f.color ? ' · colour glyphs' : ''}`];
        if (f.designer) lines.push(`  Designer: ${f.designer}`);
        if (f.manufacturer) lines.push(`  Foundry: ${f.manufacturer}`);
        if (f.license) lines.push(`  Licence: ${f.license.slice(0, 300)}${f.license.length > 300 ? '…' : ''}`);
        if (f.license_url) lines.push(`  Licence URL: ${f.license_url}`);
        return { text: lines.join('\n'), data: f };
      }
    }
  },
});

// ---------------------------------------------------------------- svg_tool

const toCamel = (s: string) => s.replace(/[-:]([a-z])/g, (_, c: string) => c.toUpperCase());

export const svgTool = defineTool({
  name: 'svg_tool',
  title: 'Optimise, inspect and convert SVG',
  category: 'design',
  description:
    'optimize: shrink SVG with SVGO (multipass, viewBox kept). inspect: size, viewBox, element counts, colours, fonts, embedded images, and security warnings (scripts, event handlers, external links). to_png: render to PNG at a width (or 2×/3×) with any background. data_uri: optimised, URL-encoded data URI for CSS. jsx: a React component (attributes camel-cased, style objects, props spread).',
  input: {
    ...textInput,
    op: z.enum(['optimize', 'inspect', 'to_png', 'data_uri', 'jsx']).default('optimize'),
    width: z.number().int().min(1).max(10000).optional().describe('to_png: output width in px.'),
    scale: z.number().positive().max(20).optional().describe('to_png: multiply the SVG size (e.g. 2 for retina).'),
    background: z.string().optional().describe('to_png: background colour (default transparent).'),
    component_name: z.string().default('Icon').describe('jsx.'),
    ...outputFile,
  },
  example: { file: '~/Projects/site/logo.svg', op: 'optimize', component_name: 'Icon', output_file: '~/Projects/site/logo.min.svg', overwrite: false },
  selftest: (tmp) => ({ text: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><!-- c --><circle cx="12" cy="12" r="10" fill="#ff0000" stroke-width="2"/></svg>', op: 'to_png', scale: 2, output_file: `${tmp}/x.png` }),
  async run(a) {
    const svg = readTextInput(a, 'text');
    if (!/<svg[\s>]/i.test(svg)) throw new Error('That does not look like SVG (no <svg> element).');
    const optimize = async (s: string) => (await import('svgo')).optimize(s, { multipass: true, plugins: ['preset-default', 'sortAttrs'] }).data;
    switch (a.op) {
      case 'optimize': {
        const out = await optimize(svg);
        return deliver(out, a, `Optimised: ${humanBytes(Buffer.byteLength(svg))} → ${humanBytes(Buffer.byteLength(out))} (−${Math.round((1 - out.length / svg.length) * 100)}%).`);
      }
      case 'inspect': {
        const tags = new Map<string, number>();
        for (const m of svg.matchAll(/<([a-zA-Z][\w:-]*)[\s/>]/g)) tags.set(m[1]!, (tags.get(m[1]!) ?? 0) + 1);
        const colors = new Set([...svg.matchAll(/(?:fill|stroke|stop-color|color)\s*[:=]\s*["']?\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-z]+)/g)].map((m) => m[1]!.toLowerCase()).filter((c) => !['none', 'currentcolor', 'inherit', 'transparent', 'url'].includes(c)));
        const fonts = new Set([...svg.matchAll(/font-family\s*[:=]\s*["']?([^;"'>]+)/g)].map((m) => m[1]!.trim()));
        const root = /<svg\b[^>]*>/i.exec(svg)![0];
        const attr = (n: string) => new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`).exec(root)?.[1];
        const warnings: string[] = [];
        if (/<script/i.test(svg)) warnings.push('contains <script> — can run code when opened in a browser');
        if (/\son[a-z]+\s*=/i.test(svg)) warnings.push('has event handler attributes (onload, onclick…)');
        if (/(?:href|xlink:href)\s*=\s*["']\s*(https?:|\/\/)/i.test(svg)) warnings.push('references external URLs');
        if (/<foreignObject/i.test(svg)) warnings.push('contains <foreignObject> (embedded HTML)');
        const images = (svg.match(/<image\b/gi) ?? []).length;
        const lines = [
          `Size: ${humanBytes(Buffer.byteLength(svg))} · width ${attr('width') ?? '—'} · height ${attr('height') ?? '—'} · viewBox ${attr('viewBox') ?? '— (missing: the SVG will not scale)'}`,
          `Elements: ${[...tags.entries()].sort((x, y) => y[1] - x[1]).map(([t, n]) => `${t} ${n}`).join(', ')}`,
          `Colours (${colors.size}): ${[...colors].slice(0, 30).join(', ') || '—'}`,
          fonts.size ? `Fonts: ${[...fonts].join(', ')} (text needs these fonts installed; convert text to paths for portability)` : 'Fonts: none',
          images ? `Embedded images: ${images}` : '',
          warnings.length ? `⚠ ${warnings.join('\n⚠ ')}` : 'No scripts, handlers or external references.',
        ].filter(Boolean);
        return { text: lines.join('\n'), data: { warnings, colors: [...colors] } };
      }
      case 'to_png': {
        const target = a.output_file ? expandPath(a.output_file) : a.file ? resolveInputPath(a.file).replace(/\.svgz?$/i, '') + '.png' : null;
        if (!target) throw new Error('to_png needs output_file when the SVG is given as text.');
        const probe = await svgToPng(svg, { systemFonts: true });
        const width = a.width ?? (a.scale ? Math.round(probe.width * a.scale) : probe.width);
        const r = await svgToPng(svg, { width, background: a.background, systemFonts: true });
        const out = writeOutputFile(target, r.png, a.overwrite);
        return { text: `Saved ${r.width}×${r.height} PNG (${humanBytes(r.png.length)}) to ${out}`, data: { output_file: out } };
      }
      case 'data_uri': {
        const min = await optimize(svg);
        const enc = min.replace(/"/g, "'").replace(/[\r\n%#()<>?[\\\]^`{|}]/g, encodeURIComponent);
        const uri = `data:image/svg+xml,${enc}`;
        return deliver(`background-image: url("${uri}");`, a, `${humanBytes(uri.length)} data URI (URL-encoded, smaller than Base64 for SVG).`);
      }
      case 'jsx': {
        const min = await optimize(svg);
        let body = min.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>/g, '')
          .replace(/\sclass=/g, ' className=')
          .replace(/\s([a-z]+(?:[-:][a-z]+)+)=/g, (_, n: string) => ` ${n === 'xlink:href' ? 'href' : toCamel(n)}=`)
          .replace(/\sstyle="([^"]*)"/g, (_, s: string) => ` style={{${s.split(';').filter(Boolean).map((d) => { const [k, ...v] = d.split(':'); return `${toCamel(k!.trim())}: '${v.join(':').trim()}'`; }).join(', ')}}}`);
        body = body.replace(/<svg\b([^>]*)>/, (_, attrs: string) => `<svg${attrs} {...props}>`);
        const name = a.component_name.replace(/[^A-Za-z0-9]/g, '') || 'Icon';
        const code = `import type { SVGProps } from 'react';\n\nexport function ${name}(props: SVGProps<SVGSVGElement>) {\n  return (\n    ${body}\n  );\n}\n`;
        return deliver(code, a);
      }
    }
  },
});

// ---------------------------------------------------------------- layout_calc

export const layoutCalc = defineTool({
  name: 'layout_calc',
  title: 'Layout maths: grids, spacing, aspect ratios, golden ratio, viewport units',
  category: 'design',
  description:
    'grid: column widths for a container, columns and gutter, plus CSS grid code. spacing: a 4- or 8-point spacing scale as tokens. aspect: simplify a size to a ratio, or get the missing side for a ratio (16:9 at 1280 wide → 720). golden: golden-ratio sizes and a section split. viewport: px ↔ vw/vh for a screen size. breakpoints: common breakpoint sets with media queries.',
  input: {
    op: z.enum(['grid', 'spacing', 'aspect', 'golden', 'viewport', 'breakpoints']),
    width: z.number().positive().optional().describe('Container or element width (px).'),
    height: z.number().positive().optional(),
    columns: z.number().int().min(1).max(48).default(12),
    gutter: z.number().min(0).default(24),
    margin: z.number().min(0).default(0).describe('grid: outer margin on each side.'),
    base: z.number().positive().default(8).describe('spacing base unit (4 or 8).'),
    ratio: z.string().optional().describe('aspect: e.g. "16:9".'),
    value: z.number().optional().describe('golden: the size to work from. viewport: px or vw/vh amount.'),
    unit: z.enum(['px', 'vw', 'vh']).default('px').describe('viewport: unit of value.'),
    viewport_width: z.number().positive().default(1440),
    viewport_height: z.number().positive().default(900),
    framework: z.enum(['tailwind', 'bootstrap', 'material']).default('tailwind'),
  },
  example: { op: 'grid', width: 1200, columns: 12, gutter: 24, margin: 0, base: 8, unit: 'px', viewport_width: 1440, viewport_height: 900, framework: 'tailwind' },
  run(a) {
    switch (a.op) {
      case 'grid': {
        if (!a.width) throw new Error('grid needs width.');
        const inner = a.width - a.margin * 2;
        const col = (inner - a.gutter * (a.columns - 1)) / a.columns;
        if (col <= 0) throw new Error('Gutters and margins leave no room for columns.');
        const spans = [1, 2, 3, 4, 6, 8, 12].filter((s) => s <= a.columns).map((s) => `  span ${String(s).padStart(2)}: ${fmt(col * s + a.gutter * (s - 1), 2)}px (${fmt(((col * s + a.gutter * (s - 1)) / inner) * 100, 3)}%)`);
        return { text: [`Column: ${fmt(col, 3)}px × ${a.columns}, gutter ${a.gutter}px${a.margin ? `, margin ${a.margin}px` : ''} (content ${inner}px)`, ...spans, '', `.grid {\n  display: grid;\n  grid-template-columns: repeat(${a.columns}, minmax(0, 1fr));\n  gap: ${a.gutter}px;\n  max-width: ${a.width}px;\n  margin-inline: auto;\n  padding-inline: ${a.margin}px;\n}\n.span-6 { grid-column: span 6; }`].join('\n'), data: { column: col } };
      }
      case 'spacing': {
        const steps = [0.5, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24];
        const rows = steps.map((s) => ({ name: String(s).replace('.', '_'), px: s * a.base }));
        return { text: `${a.base}-point spacing scale:\n${rows.map((r) => `  space-${r.name.padEnd(4)} ${String(r.px).padStart(4)}px  ${fmt(r.px / 16, 4)}rem`).join('\n')}\n\n:root {\n${rows.map((r) => `  --space-${r.name}: ${fmt(r.px / 16, 4)}rem;`).join('\n')}\n}` };
      }
      case 'aspect': {
        const g = (x: number, y: number): number => (y ? g(y, x % y) : x);
        if (a.ratio) {
          const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(a.ratio.trim());
          if (!m) throw new Error(`Cannot read ratio "${a.ratio}".`);
          const rw = Number(m[1]), rh = Number(m[2]);
          if (a.width) return { text: `${a.ratio} at ${a.width}px wide → ${fmt((a.width * rh) / rw, 2)}px tall\nCSS: aspect-ratio: ${rw} / ${rh};` };
          if (a.height) return { text: `${a.ratio} at ${a.height}px tall → ${fmt((a.height * rw) / rh, 2)}px wide\nCSS: aspect-ratio: ${rw} / ${rh};` };
          throw new Error('Give width or height with ratio.');
        }
        if (!a.width || !a.height) throw new Error('aspect needs width and height, or ratio plus one side.');
        const d = g(Math.round(a.width), Math.round(a.height));
        const dec = a.width / a.height;
        const known: [string, number][] = [['1:1', 1], ['4:3', 4 / 3], ['3:2', 1.5], ['16:10', 1.6], ['16:9', 16 / 9], ['21:9', 21 / 9], ['9:16', 9 / 16], ['4:5', 0.8], ['2:3', 2 / 3], ['1.91:1', 1.91]];
        const near = known.reduce((b, k) => (Math.abs(k[1] - dec) < Math.abs(b[1] - dec) ? k : b));
        return { text: `${a.width}×${a.height} = ${Math.round(a.width) / d}:${Math.round(a.height) / d} (${fmt(dec, 4)}:1)${Math.abs(near[1] - dec) < 0.01 ? ` — that is ${near[0]}` : `, closest common ratio ${near[0]}`}\nCSS: aspect-ratio: ${Math.round(a.width) / d} / ${Math.round(a.height) / d};` };
      }
      case 'golden': {
        const phi = (1 + Math.sqrt(5)) / 2;
        const v = a.value ?? a.width;
        if (!v) throw new Error('golden needs value (or width).');
        return { text: [`φ = ${fmt(phi, 6)}`, `${v} × φ = ${fmt(v * phi, 3)}   ${v} ÷ φ = ${fmt(v / phi, 3)}`, `Split ${v} into ${fmt(v / phi, 2)} + ${fmt(v - v / phi, 2)} (main + sidebar)`, `Scale: ${[-3, -2, -1, 0, 1, 2, 3].map((i) => fmt(v * phi ** i, 1)).join(' · ')}`].join('\n') };
      }
      case 'viewport': {
        if (a.value === undefined) throw new Error('viewport needs value.');
        if (a.unit === 'px') return { text: `${a.value}px on a ${a.viewport_width}×${a.viewport_height} screen = ${fmt((a.value / a.viewport_width) * 100, 4)}vw = ${fmt((a.value / a.viewport_height) * 100, 4)}vh` };
        const base = a.unit === 'vw' ? a.viewport_width : a.viewport_height;
        return { text: `${a.value}${a.unit} on a ${a.viewport_width}×${a.viewport_height} screen = ${fmt((a.value / 100) * base, 2)}px` };
      }
      case 'breakpoints': {
        const sets: Record<string, [string, number][]> = {
          tailwind: [['sm', 640], ['md', 768], ['lg', 1024], ['xl', 1280], ['2xl', 1536]],
          bootstrap: [['sm', 576], ['md', 768], ['lg', 992], ['xl', 1200], ['xxl', 1400]],
          material: [['sm', 600], ['md', 905], ['lg', 1240], ['xl', 1440]],
        };
        const s = sets[a.framework]!;
        return { text: `${a.framework} breakpoints (mobile first):\n${s.map(([n, px]) => `  ${n.padEnd(4)} ≥ ${px}px   @media (min-width: ${px}px) { … }`).join('\n')}` };
      }
    }
  },
});

// ---------------------------------------------------------------- texture_generate

export const textureGenerate = defineTool({
  name: 'texture_generate',
  title: 'Generate textures, patterns and gradient backgrounds',
  category: 'design',
  description:
    'Make a seamless background image (PNG or SVG): noise (film grain, paper), pattern (dots, grid, stripes, checker, waves, triangles, hexagons, topography), gradient (linear, radial, mesh). Choose size, colours, scale and seed.',
  input: {
    type: z.enum(['noise', 'pattern', 'gradient']).default('pattern'),
    style: z.string().default('dots').describe('pattern: dots|grid|stripes|checker|waves|triangles|hexagons|topography. gradient: linear|radial|mesh. noise: grain|paper.'),
    colors: z.array(z.string()).default(['#4f46e5', '#eef2ff']).describe('Foreground then background (gradients use all).'),
    width: z.number().int().min(8).max(8000).default(1200),
    height: z.number().int().min(8).max(8000).default(800),
    scale: z.number().positive().max(500).default(32).describe('Pattern cell size or noise grain size (px).'),
    seed: z.number().int().default(1),
    intensity: z.number().min(0).max(1).default(0.3).describe('noise grain: strength (0–1).'),
    output_file: z.string().describe('Where to save: .png or .svg.'),
    overwrite: z.boolean().default(false),
  },
  example: { type: 'pattern', style: 'hexagons', colors: ['#94a3b8', '#f8fafc'], width: 1200, height: 800, scale: 40, seed: 1, intensity: 0.3, output_file: '~/Desktop/bg.png', overwrite: false },
  selftest: (tmp) => ({ type: 'noise', style: 'grain', width: 64, height: 64, output_file: `${tmp}/n.png` }),
  async run(a) {
    const [fg, bg] = [a.colors[0] ?? '#4f46e5', a.colors[1] ?? '#ffffff'];
    const { width: W, height: H } = a;
    const s = a.scale;
    let inner = '';
    const pat = (w: number, h: number, body: string) => `<defs><pattern id="p" width="${w}" height="${h}" patternUnits="userSpaceOnUse">${body}</pattern></defs><rect width="100%" height="100%" fill="${bg}"/><rect width="100%" height="100%" fill="url(#p)"/>`;
    if (a.type === 'pattern') {
      const st = a.style;
      const t = Math.max(1, s / 16);
      const map: Record<string, string> = {
        dots: pat(s, s, `<circle cx="${s / 2}" cy="${s / 2}" r="${s / 8}" fill="${fg}"/>`),
        grid: pat(s, s, `<path d="M ${s} 0 L 0 0 0 ${s}" fill="none" stroke="${fg}" stroke-width="${t}"/>`),
        stripes: pat(s, s, `<rect width="${s / 2}" height="${s}" fill="${fg}"/>`),
        checker: pat(s * 2, s * 2, `<rect width="${s}" height="${s}" fill="${fg}"/><rect x="${s}" y="${s}" width="${s}" height="${s}" fill="${fg}"/>`),
        waves: pat(s * 2, s, `<path d="M0 ${s / 2} Q ${s / 2} 0 ${s} ${s / 2} T ${s * 2} ${s / 2}" fill="none" stroke="${fg}" stroke-width="${t * 1.5}"/>`),
        triangles: pat(s, s, `<path d="M0 ${s} L ${s / 2} 0 L ${s} ${s} Z" fill="${fg}" fill-opacity="0.5"/>`),
        hexagons: (() => { const r = s / 2, h = Math.sqrt(3) * r; const hex = (cx: number, cy: number) => `<path d="${Array.from({ length: 6 }, (_, i) => { const ang = (Math.PI / 3) * i; return `${i ? 'L' : 'M'}${(cx + r * Math.cos(ang)).toFixed(2)} ${(cy + r * Math.sin(ang)).toFixed(2)}`; }).join(' ')} Z" fill="none" stroke="${fg}" stroke-width="${t}"/>`; return pat(3 * r, h, hex(0, 0) + hex(3 * r, 0) + hex(1.5 * r, h / 2) + hex(0, h) + hex(3 * r, h)); })(),
        // Contour lines: banded noise, then the outline of each band (dilate minus band), coloured fg.
        topography: `<filter id="t" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="${(1 / (s * 8)).toFixed(5)}" numOctaves="2" seed="${a.seed}" result="n"/><feColorMatrix in="n" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  1 0 0 0 0" result="r"/><feComponentTransfer in="r" result="b"><feFuncA type="discrete" tableValues="${Array.from({ length: 40 }, (_, i) => i % 2).join(' ')}"/></feComponentTransfer><feMorphology in="b" operator="dilate" radius="${t}" result="d"/><feComposite in="d" in2="b" operator="out" result="e"/><feFlood flood-color="${fg}"/><feComposite in2="e" operator="in"/></filter><rect width="100%" height="100%" fill="${bg}"/><rect width="100%" height="100%" filter="url(#t)"/>`,
      };
      if (!map[st]) throw new Error(`pattern style: ${Object.keys(map).join(', ')}.`);
      inner = map[st];
    } else if (a.type === 'noise') {
      if (!['grain', 'paper'].includes(a.style)) throw new Error('noise style: grain, paper.');
      const freq = (1 / Math.max(0.5, s / 16)).toFixed(3);
      inner = a.style === 'paper'
        ? `<filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.04" numOctaves="5" seed="${a.seed}"/><feDiffuseLighting lighting-color="${bg}" surfaceScale="2"><feDistantLight azimuth="45" elevation="60"/></feDiffuseLighting></filter><rect width="100%" height="100%" fill="${bg}"/><rect width="100%" height="100%" filter="url(#n)"/>`
        : `<filter id="n" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="${freq}" numOctaves="3" seed="${a.seed}" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncR type="linear" slope="3" intercept="-1"/><feFuncG type="linear" slope="3" intercept="-1"/><feFuncB type="linear" slope="3" intercept="-1"/><feFuncA type="table" tableValues="1 1"/></feComponentTransfer></filter><rect width="100%" height="100%" fill="${bg}"/><rect width="100%" height="100%" filter="url(#n)" opacity="${a.intensity}"/>`;
    } else {
      if (!['linear', 'radial', 'mesh'].includes(a.style)) throw new Error('gradient style: linear, radial, mesh.');
      const cols = a.colors.length >= 2 ? a.colors : [fg, bg];
      const stops = cols.map((c, i) => `<stop offset="${i / (cols.length - 1)}" stop-color="${c}"/>`).join('');
      if (a.style === 'radial') inner = `<defs><radialGradient id="g" cx="50%" cy="50%" r="70%">${stops}</radialGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>`;
      else if (a.style === 'mesh') {
        const r = rng(a.seed);
        // Blobs of every colour (two each), blurred hard; the filter region is the whole canvas so the blur is never clipped to a box.
        const blobs = [...cols.slice(1), ...cols, ...cols.slice(1)].map((c) => `<circle cx="${Math.round(r() * W)}" cy="${Math.round(r() * H)}" r="${Math.round(Math.min(W, H) * (0.25 + r() * 0.2))}" fill="${c}"/>`).join('');
        inner = `<filter id="b" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><feGaussianBlur stdDeviation="${Math.round(Math.min(W, H) / 7)}" edgeMode="duplicate"/></filter><rect width="100%" height="100%" fill="${cols[0]}"/><g filter="url(#b)"><rect width="100%" height="100%" fill="${cols[0]}"/>${blobs}</g>`;
      } else inner = `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">${stops}</linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>`;
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${inner}</svg>`;
    const path = expandPath(a.output_file);
    const data = path.toLowerCase().endsWith('.svg') ? svg : (await svgToPng(svg)).png;
    const out = writeOutputFile(path, data, a.overwrite);
    return { text: `Saved ${W}×${H} ${a.type} (${a.style}) to ${out} (${humanBytes(data.length)})`, data: { output_file: out } };
  },
});

export const DESIGN_TOOLS = [color, cssGenerate, typography, svgTool, layoutCalc, textureGenerate];
