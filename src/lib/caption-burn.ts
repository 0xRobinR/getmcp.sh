// Burning captions into a video: each caption is drawn as a transparent PNG with sharp (Pango and
// HarfBuzz shape Indian scripts correctly, which libass builds often do not), then ffmpeg overlays
// the PNGs at their times. Works with any ffmpeg build.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cue } from './captions.js';
import { getSharp } from './image.js';
import { bundledFontFiles } from './render.js';
import { captionFontPath, fontsFor } from './subtitle-engine.js';

export interface BurnStyle { width: number; height: number; fontSize: number; position: 'bottom' | 'top'; box: boolean }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The font for a caption: Noto for the first non-Latin script it uses, else the bundled DejaVu Sans Bold. */
function fontFor(text: string): { family: string; file: string } {
  const f = fontsFor(text)[0];
  if (f) return { family: f.family, file: captionFontPath(f) };
  return { family: 'DejaVu Sans', file: bundledFontFiles().find((p) => p.endsWith('DejaVuSans-Bold.ttf'))! };
}

async function textImage(text: string, color: string, size: number): Promise<{ data: Buffer; width: number; height: number }> {
  const sharp = await getSharp();
  const { family, file } = fontFor(text);
  const { data, info } = await sharp({
    text: { text: `<span foreground="${color}">${esc(text)}</span>`, font: `${family} Bold ${size}`, fontfile: file, rgba: true, align: 'centre', dpi: 72 },
  }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** One caption, outlined (or on a box), centred on a transparent band as wide as the video. */
async function cuePng(lines: string[], s: BurnStyle, bandH: number): Promise<Buffer> {
  const sharp = await getSharp();
  const text = lines.join('\n');
  const r = Math.max(2, Math.round(s.fontSize / 12));
  const pad = s.box ? Math.round(s.fontSize * 0.35) : r;
  let white = await textImage(text, '#FFFFFF', s.fontSize);
  let black = s.box ? undefined : await textImage(text, '#000000', s.fontSize);
  // Too wide (long words, big font): scale down to fit.
  const maxW = Math.floor(s.width * 0.94) - pad * 2;
  const maxH = bandH - pad * 2;
  const scale = Math.min(1, maxW / white.width, maxH / white.height);
  if (scale < 1) {
    const w = Math.max(1, Math.floor(white.width * scale));
    const h = Math.max(1, Math.floor(white.height * scale));
    const fit = async (img: { data: Buffer }) => ({ data: await sharp(img.data).resize(w, h, { fit: 'fill' }).png().toBuffer(), width: w, height: h });
    white = await fit(white);
    if (black) black = await fit(black);
  }
  const cw = white.width + pad * 2;
  const ch = white.height + pad * 2;
  const layers: { input: Buffer; left: number; top: number }[] = [];
  if (s.box) {
    const rect = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}"><rect width="${cw}" height="${ch}" rx="${Math.round(pad / 2)}" fill="#000" fill-opacity="0.62"/></svg>`);
    layers.push({ input: rect, left: 0, top: 0 });
  } else {
    // Outline: the black text stamped around a circle, under the white text.
    for (const rad of [r, r / 2]) {
      for (let k = 0; k < 16; k++) {
        const a = (k * Math.PI) / 8;
        layers.push({ input: black!.data, left: Math.round(pad + rad * Math.cos(a)), top: Math.round(pad + rad * Math.sin(a)) });
      }
    }
  }
  layers.push({ input: white.data, left: pad, top: pad });
  const caption = await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(layers).png().toBuffer();
  const left = Math.max(0, Math.round((s.width - cw) / 2));
  const top = s.position === 'bottom' ? Math.max(0, bandH - ch) : 0;
  return sharp({ create: { width: s.width, height: bandH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: caption, left, top }]).png({ compressionLevel: 6 }).toBuffer();
}

/**
 * Draw every caption into `dir` and write an ffmpeg concat list that shows each for its time.
 * Returns the list and where the band goes on the video.
 */
export async function renderCaptionTrack(cues: Cue[], dir: string, s: BurnStyle): Promise<{ list: string; y: number }> {
  const sharp = await getSharp();
  const maxLines = Math.max(1, ...cues.map((c) => c.lines.length));
  const r = Math.max(2, Math.round(s.fontSize / 12));
  // Indian scripts sit taller than Latin; leave room for marks above and below.
  const bandH = Math.min(Math.round(s.height * 0.45), Math.round(s.fontSize * 1.75 * maxLines + s.fontSize * 0.8 + r * 2));
  const margin = Math.round(s.height * 0.05);
  const y = s.position === 'bottom' ? Math.max(0, s.height - margin - bandH) : margin;
  const blank = join(dir, 'blank.png');
  writeFileSync(blank, await sharp({ create: { width: s.width, height: bandH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  const entries: string[] = ['ffconcat version 1.0'];
  const add = (f: string, d: number) => entries.push(`file '${f}'`, `duration ${d.toFixed(3)}`);
  let t = 0;
  const sorted = [...cues].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i]!;
    const start = Math.max(c.start, t);
    const end = Math.max(start + 0.04, c.end);
    if (start - t >= 0.001) add('blank.png', start - t);
    const name = `cue${i}.png`;
    writeFileSync(join(dir, name), await cuePng(c.lines, s, bandH));
    add(name, end - start);
    t = end;
  }
  add('blank.png', 1);
  entries.push("file 'blank.png'"); // the concat demuxer ignores the last entry's duration
  const list = join(dir, 'captions.ffconcat');
  writeFileSync(list, entries.join('\n') + '\n');
  return { list, y };
}
