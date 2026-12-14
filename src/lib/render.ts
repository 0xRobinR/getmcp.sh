import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

/** Fonts bundled with getmcp (DejaVu, via the dejavu-fonts-ttf package), so output looks the same everywhere. */
export const FONT_SANS = 'DejaVu Sans';
export const FONT_MONO = 'DejaVu Sans Mono';
export const FONT_SERIF = 'DejaVu Serif';

let fontFiles: string[] | undefined;
export function bundledFontFiles(): string[] {
  if (!fontFiles) {
    const dir = join(dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
    fontFiles = [
      'DejaVuSans.ttf', 'DejaVuSans-Bold.ttf', 'DejaVuSans-Oblique.ttf', 'DejaVuSans-BoldOblique.ttf',
      'DejaVuSansMono.ttf', 'DejaVuSansMono-Bold.ttf', 'DejaVuSansMono-Oblique.ttf',
      'DejaVuSerif.ttf', 'DejaVuSerif-Bold.ttf',
    ].map((f) => join(dir, f));
  }
  return fontFiles;
}

/** Escape text for use inside SVG/XML. */
export function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Render an SVG to PNG with resvg and the bundled fonts. `width` scales the output.
 * System fonts are also loaded so that SVGs naming other installed fonts still work.
 */
export async function svgToPng(svg: string, opts: { width?: number; background?: string; systemFonts?: boolean } = {}): Promise<{ png: Buffer; width: number; height: number }> {
  const { Resvg } = await import('@resvg/resvg-js');
  const r = new Resvg(svg, {
    fitTo: opts.width ? { mode: 'width', value: opts.width } : { mode: 'original' },
    background: opts.background,
    font: { loadSystemFonts: opts.systemFonts ?? false, fontFiles: bundledFontFiles(), defaultFontFamily: FONT_SANS, sansSerifFamily: FONT_SANS, monospaceFamily: FONT_MONO, serifFamily: FONT_SERIF },
  });
  const img = r.render();
  return { png: Buffer.from(img.asPng()), width: img.width, height: img.height };
}

/**
 * Rough text width for the bundled fonts, for layout before rendering.
 * DejaVu Sans averages ~0.6 em per character; Mono is exactly 0.602 em.
 */
export function textWidth(s: string, fontSize: number, mono = false, bold = false): number {
  if (mono) return [...s].length * fontSize * 0.602;
  if (bold) return textWidth(s, fontSize) * 1.14;
  let w = 0;
  for (const ch of s) {
    if (/[iljtf.,:;'!|\s]/.test(ch)) w += 0.32;
    else if (/[mwMW@]/.test(ch)) w += 0.9;
    else if (/[A-Z0-9]/.test(ch)) w += 0.68;
    else w += 0.58;
  }
  return w * fontSize;
}

/** Break text into lines that fit `maxWidth` pixels. Keeps explicit new lines. */
export function wrapText(s: string, fontSize: number, maxWidth: number, mono = false): string[] {
  const out: string[] = [];
  for (const para of s.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && textWidth(next, fontSize, mono) > maxWidth) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

interface FkFont { unitsPerEm: number; layout(s: string): { advanceWidth: number } }
const fkFonts = new Map<string, FkFont>();
/**
 * Exact width in px of `s` in a bundled font (glyph advances via fontkit), for layouts where
 * overflow would show, such as headlines on social images.
 */
export async function measureText(s: string, fontSize: number, o: { bold?: boolean; serif?: boolean } = {}): Promise<number> {
  const name = o.serif ? (o.bold ? 'DejaVuSerif-Bold.ttf' : 'DejaVuSerif.ttf') : o.bold ? 'DejaVuSans-Bold.ttf' : 'DejaVuSans.ttf';
  let f = fkFonts.get(name);
  if (!f) {
    const fk = (await import('fontkit')) as unknown as { openSync(p: string): FkFont };
    f = fk.openSync(bundledFontFiles().find((p) => p.endsWith(name))!);
    fkFonts.set(name, f);
  }
  return (f.layout(s).advanceWidth / f.unitsPerEm) * fontSize;
}
