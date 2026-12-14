import { join } from 'node:path';
import { z } from 'zod';
import { defineTool, type ToolResult } from '../registry.js';
import { deliver, expandPath, readTextInput, resolveInputPath, writeOutputFile } from '../lib/io.js';
import { getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { measureText, svgToPng, xml } from '../lib/render.js';
import { missingGlyphs } from '../lib/pdf.js';
import { sample } from '../lib/paths.js';

// ---------------------------------------------------------------- counting

const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]'"]/gi;
const graphemes = (s: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((g) => g.segment);

/** X (Twitter) weighted length: most Latin characters count 1, CJK and emoji 2, every URL 23. */
export function xLength(s: string): number {
  let n = 0;
  const rest = s.replace(URL_RE, () => { n += 23; return ''; });
  for (const g of graphemes(rest)) {
    if (/\p{Extended_Pictographic}/u.test(g)) { n += 2; continue; }
    for (const ch of g) {
      const cp = ch.codePointAt(0)!;
      n += cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247) ? 1 : 2;
    }
  }
  return n;
}
/** Mastodon: URLs count 23, a mention counts only its username. */
const mastodonLength = (s: string) => [...s.replace(URL_RE, 'x'.repeat(23)).replace(/@(\w+)@[\w.-]+\w/g, '@$1')].length;

interface Platform { name: string; limit: number; count: (s: string) => number; unit: string; preview?: number; hashtags?: number; note?: string }
const chars = (s: string) => [...s].length;
const PLATFORMS: Record<string, Platform> = {
  x: { name: 'X post', limit: 280, count: xLength, unit: 'weighted chars', hashtags: 2, note: 'URLs count 23, emoji and CJK count 2. Premium accounts can post up to 25,000.' },
  threads: { name: 'Threads', limit: 500, count: chars, unit: 'chars', hashtags: 1, note: 'One topic tag per post.' },
  bluesky: { name: 'Bluesky', limit: 300, count: (s) => graphemes(s).length, unit: 'graphemes' },
  mastodon: { name: 'Mastodon', limit: 500, count: mastodonLength, unit: 'chars', note: 'Default server limit; URLs count 23.' },
  linkedin: { name: 'LinkedIn post', limit: 3000, count: chars, unit: 'chars', preview: 210, hashtags: 5 },
  linkedin_headline: { name: 'LinkedIn headline', limit: 220, count: chars, unit: 'chars' },
  instagram: { name: 'Instagram caption', limit: 2200, count: chars, unit: 'chars', preview: 125, hashtags: 30, note: 'Up to 30 hashtags (3–5 work best) and 20 mentions.' },
  facebook: { name: 'Facebook post', limit: 63206, count: chars, unit: 'chars', preview: 480 },
  tiktok: { name: 'TikTok caption', limit: 4000, count: chars, unit: 'chars', preview: 100 },
  youtube_title: { name: 'YouTube title', limit: 100, count: chars, unit: 'chars', preview: 70, note: 'About 70 characters show in search results.' },
  youtube_description: { name: 'YouTube description', limit: 5000, count: chars, unit: 'chars', preview: 157, hashtags: 15 },
  pinterest_title: { name: 'Pinterest title', limit: 100, count: chars, unit: 'chars' },
  pinterest_description: { name: 'Pinterest description', limit: 800, count: chars, unit: 'chars' },
  seo_title: { name: 'SEO title', limit: 60, count: chars, unit: 'chars', note: 'Google cuts titles at about 600 px (~60 characters).' },
  meta_description: { name: 'Meta description', limit: 160, count: chars, unit: 'chars' },
};

/** SMS: GSM-7 (160 per message, 153 when split) or UCS-2 for other characters (70, 67 when split). */
const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€';
export function smsInfo(s: string) {
  const bad = [...new Set([...s].filter((c) => !GSM.includes(c) && !GSM_EXT.includes(c)))];
  if (!bad.length) {
    const units = [...s].reduce((n, c) => n + (GSM_EXT.includes(c) ? 2 : 1), 0);
    return { encoding: 'GSM-7', units, segments: units <= 160 ? 1 : Math.ceil(units / 153), per: units <= 160 ? 160 : 153, bad };
  }
  const units = [...s].reduce((n, c) => n + (c.codePointAt(0)! > 0xffff ? 2 : 1), 0);
  return { encoding: 'UCS-2 (Unicode)', units, segments: units <= 70 ? 1 : Math.ceil(units / 67), per: units <= 70 ? 70 : 67, bad };
}

function toHashtag(s: string): string {
  const words = s.replace(/^#/, '').normalize('NFKC').split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
  if (!words.length) return '';
  return '#' + words.map((w, i) => (words.length > 1 ? w[0]!.toUpperCase() + w.slice(1) : i ? w : w)).join('');
}

/** Split into posts no longer than `limit` by the platform's own counting, at sentence and word boundaries. */
function splitThread(text: string, p: Platform, numbering: boolean): string[] {
  const reserve = (n: number) => (numbering ? ` ${n}/${n}`.length : 0);
  const pack = (n: number): string[] => {
    const max = p.limit - reserve(n);
    const units: string[] = [];
    for (const para of text.split(/\n{2,}/)) {
      const sentences = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(para.trim())].map((x) => x.segment.trim()).filter(Boolean);
      for (const s of sentences) {
        if (p.count(s) <= max) units.push(s);
        else {
          // Too long: break at words, keeping URLs whole.
          let cur = '';
          for (const w of s.split(/\s+/)) {
            const next = cur ? `${cur} ${w}` : w;
            if (cur && p.count(next) > max) { units.push(cur); cur = w; } else cur = next;
            if (p.count(cur) > max) { const g = graphemes(cur); let part = ''; for (const ch of g) { if (p.count(part + ch) > max) { units.push(part); part = ''; } part += ch; } cur = part; }
          }
          if (cur) units.push(cur);
        }
      }
      units.push('\n\n');
    }
    const posts: string[] = [];
    let cur = '';
    for (const u of units) {
      if (u === '\n\n') { if (cur) cur += '\n\n'; continue; }
      const next = cur ? (cur.endsWith('\n\n') ? cur + u : `${cur} ${u}`) : u;
      if (cur && p.count(next.trim()) > max) { posts.push(cur.trim()); cur = u; } else cur = next;
    }
    if (cur.trim()) posts.push(cur.trim());
    return posts;
  };
  let posts = pack(9);
  if (posts.length > 9) posts = pack(posts.length > 99 ? 999 : 99);
  return numbering && posts.length > 1 ? posts.map((s, i) => `${s} ${i + 1}/${posts.length}`) : posts;
}

export const socialText = defineTool({
  name: 'social_text',
  title: 'Social post lengths, threads, hashtags, captions and SMS segments',
  category: 'social',
  description:
    'count: length against every platform\'s limit, counted the way each one counts (X weights URLs as 23 and emoji/CJK as 2, Bluesky counts graphemes), plus where "…more" cuts the preview. thread: split long text into numbered posts for x, threads, bluesky or mastodon at sentence boundaries. hashtags: turn words or phrases into clean #CamelCase tags (deduplicated, within the platform\'s limit). format: tidy a caption for a platform (line breaks, spacing, hashtags at the end). sms: GSM-7 vs Unicode encoding and how many messages it takes.',
  input: {
    op: z.enum(['count', 'thread', 'hashtags', 'format', 'sms']).default('count'),
    text: z.string().optional(), file: z.string().optional().describe('Read the text from a file instead.'),
    platform: z.enum(Object.keys(PLATFORMS) as [string, ...string[]]).optional().describe('count: only this one (default: all). thread: x (default), threads, bluesky, mastodon. format/hashtags: the target.'),
    numbering: z.boolean().default(true).describe('thread: add 1/5, 2/5… to each post.'),
    tags: z.array(z.string()).optional().describe('hashtags/format: words or phrases to turn into hashtags.'),
    spacers: z.boolean().default(false).describe('format: keep blank lines with an invisible character (for apps that collapse them).'),
    output_file: z.string().optional(), overwrite: z.boolean().default(false),
  },
  example: { op: 'count', text: 'Shipping getmcp v1.0.1 today — local tools for every AI agent. https://getmcp.sh', numbering: true, spacers: false, overwrite: false },
  run(a): ToolResult {
    const needText = () => readTextInput(a);
    switch (a.op) {
      case 'count': {
        const s = needText();
        const list = a.platform ? [a.platform] : Object.keys(PLATFORMS);
        const rows = list.map((k) => {
          const p = PLATFORMS[k]!;
          const n = p.count(s);
          const ok = n <= p.limit;
          const tags = (s.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length;
          const extra = [
            !ok ? `${n - p.limit} over` : `${p.limit - n} left`,
            p.preview && chars(s) > p.preview ? `preview cuts after “${[...s].slice(0, p.preview).join('').split('\n')[0]!.slice(-24)}…”` : '',
            p.hashtags && tags > p.hashtags ? `${tags} hashtags (max ${p.hashtags})` : '',
          ].filter(Boolean).join('; ');
          return { platform: k, name: p.name, count: n, limit: p.limit, ok, line: `${ok ? '✓' : '✗'} ${p.name}: ${n.toLocaleString('en-US')} / ${p.limit.toLocaleString('en-US')} ${p.unit} (${extra})${p.note && a.platform ? `\n  ${p.note}` : ''}` };
        });
        const words = s.split(/\s+/).filter(Boolean).length;
        const head = `${chars(s).toLocaleString('en-US')} characters, ${graphemes(s).length.toLocaleString('en-US')} graphemes, ${words.toLocaleString('en-US')} words, ${s.split('\n').length} lines, ${(s.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length} hashtags, ${(s.match(URL_RE) ?? []).length} links.`;
        return { text: [head, ...rows.map((r) => r.line)].join('\n'), data: { characters: chars(s), graphemes: graphemes(s).length, words, platforms: rows.map(({ line, ...r }) => r) } };
      }
      case 'thread': {
        const s = needText();
        const key = a.platform ?? 'x';
        if (!['x', 'threads', 'bluesky', 'mastodon'].includes(key)) throw new Error('thread works for x, threads, bluesky and mastodon.');
        const p = PLATFORMS[key]!;
        const posts = splitThread(s, p, a.numbering);
        const body = posts.map((t, i) => `--- ${i + 1}/${posts.length} (${p.count(t)}/${p.limit}) ---\n${t}`).join('\n\n');
        return { ...deliver(body, a, `${posts.length} post${posts.length === 1 ? '' : 's'} for ${p.name}${posts.length === 1 ? ' (fits in one)' : ''}:`), data: { posts } };
      }
      case 'hashtags': {
        const src = a.tags ?? (a.text !== undefined || a.file ? needText().split(/[,\n]+|\s(?=#)/) : undefined);
        if (!src?.length) throw new Error('Give tags (words or phrases) or text with comma-separated phrases.');
        const seen = new Set<string>();
        const tags = src.map(toHashtag).filter((t) => t.length > 1 && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
        const p = a.platform ? PLATFORMS[a.platform] : undefined;
        const max = p?.hashtags;
        const kept = max ? tags.slice(0, max) : tags;
        const note = max && tags.length > max ? `\n${p!.name} allows ${max}; dropped: ${tags.slice(max).join(' ')}` : '';
        return { text: `${kept.join(' ')}${note}`, data: { hashtags: kept } };
      }
      case 'format': {
        let s = needText().replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
        const existing = s.match(/(^|\s)#[\p{L}\p{N}_]+/gu)?.map((t) => t.trim()) ?? [];
        const extra = (a.tags ?? []).map(toHashtag).filter(Boolean);
        const all = [...new Map([...existing, ...extra].map((t) => [t.toLowerCase(), t])).values()];
        // Hashtags go in one block at the end.
        if (all.length) s = s.replace(/(^|[ \t])#[\p{L}\p{N}_]+/gu, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
        const p = PLATFORMS[a.platform ?? 'instagram']!;
        const tags = p.hashtags ? all.slice(0, p.hashtags) : all;
        if (tags.length) s += `\n\n${tags.join(' ')}`;
        if (a.spacers) s = s.replace(/\n\n/g, '\n⠀\n');
        const n = p.count(s);
        const summary = `${p.name}: ${n.toLocaleString('en-US')} / ${p.limit.toLocaleString('en-US')} ${p.unit}${n > p.limit ? ` — ${n - p.limit} over the limit` : ''}${p.preview ? `. Shown before "more": “${[...s].slice(0, p.preview).join('').replace(/\n/g, ' ')}”` : ''}${all.length > tags.length ? `. Dropped ${all.length - tags.length} hashtags over the limit of ${p.hashtags}.` : ''}`;
        return deliver(s, a, summary);
      }
      case 'sms': {
        const s = needText();
        const i = smsInfo(s);
        return {
          text: `${i.segments} SMS message${i.segments === 1 ? '' : 's'} (${i.encoding}, ${i.units} of ${i.per * i.segments} units, ${i.per} per message).${i.bad.length ? `\nThese characters force Unicode, which cuts the limit from 160 to 70: ${i.bad.slice(0, 15).map((c) => JSON.stringify(c)).join(' ')}. Replacing them (for example curly quotes with straight ones) would ${smsInfo(s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')).encoding === 'GSM-7' ? 'bring it back to GSM-7' : 'help'}.` : ''}`,
          data: i,
        };
      }
    }
  },
});

// ---------------------------------------------------------------- social_image

const PRESETS: Record<string, { w: number; h: number; label: string; safe?: { top: number; bottom: number; left?: number; right?: number } }> = {
  instagram_post: { w: 1080, h: 1080, label: 'Instagram post' },
  instagram_portrait: { w: 1080, h: 1350, label: 'Instagram portrait post' },
  instagram_story: { w: 1080, h: 1920, label: 'Instagram story / Reel cover', safe: { top: 250, bottom: 340 } },
  tiktok: { w: 1080, h: 1920, label: 'TikTok', safe: { top: 160, bottom: 420, right: 140 } },
  x_post: { w: 1600, h: 900, label: 'X post image' },
  x_header: { w: 1500, h: 500, label: 'X header', safe: { top: 60, bottom: 90, left: 330 } },
  linkedin_post: { w: 1200, h: 627, label: 'LinkedIn post' },
  linkedin_square: { w: 1200, h: 1200, label: 'LinkedIn square post' },
  linkedin_banner: { w: 1584, h: 396, label: 'LinkedIn banner', safe: { top: 30, bottom: 40, left: 420 } },
  facebook_post: { w: 1200, h: 630, label: 'Facebook post' },
  facebook_cover: { w: 1640, h: 624, label: 'Facebook cover', safe: { top: 40, bottom: 150 } },
  youtube_thumbnail: { w: 1280, h: 720, label: 'YouTube thumbnail', safe: { top: 0, bottom: 80, right: 200 } },
  youtube_banner: { w: 2560, h: 1440, label: 'YouTube banner', safe: { top: 508, bottom: 508, left: 507, right: 507 } },
  og_image: { w: 1200, h: 630, label: 'Open Graph / link preview' },
  pinterest_pin: { w: 1000, h: 1500, label: 'Pinterest pin' },
  profile_picture: { w: 800, h: 800, label: 'Profile picture' },
};

const hex = (c: string) => {
  const h = c.trim().replace(/^#/, '');
  const full = h.length === 3 ? h.replace(/./g, (x) => x + x) : h;
  if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`Cannot read colour "${c}". Use hex like #2563eb.`);
  return `#${full.toLowerCase()}`;
};
const luminance = (c: string) => {
  const n = parseInt(hex(c).slice(1), 16);
  const ch = [n >> 16, (n >> 8) & 255, n & 255].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
};

async function wrapMeasured(s: string, size: number, maxW: number, o: { bold?: boolean; serif?: boolean }): Promise<string[]> {
  const out: string[] = [];
  for (const para of s.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (line && (await measureText(next, size, o)) > maxW) { out.push(line); line = word; } else line = next;
    }
    out.push(line);
  }
  return out;
}

export const socialImage = defineTool({
  name: 'social_image',
  title: 'Social media images: posts, stories, thumbnails, banners, OG images',
  category: 'social',
  description:
    'Make a ready-to-post image at the right size for a platform: instagram_post/portrait/story, tiktok, x_post/header, linkedin_post/square/banner, facebook_post/cover, youtube_thumbnail/banner, og_image, pinterest_pin, profile_picture, or a custom size. Put a headline (auto-sized to fit), subheadline, label, button and handle over a photo (darkened for legibility), a gradient or a solid colour; add a logo; or put a photo beside the text (split). Text stays inside each platform\'s safe zone. profile_picture with only a photo crops it to a circle.',
  input: {
    preset: z.enum(Object.keys(PRESETS) as [string, ...string[]]).default('og_image'),
    width: z.number().int().min(100).max(4096).optional(), height: z.number().int().min(100).max(4096).optional(),
    headline: z.string().optional(), subheadline: z.string().optional(),
    label: z.string().optional().describe('A small tag above the headline, e.g. "NEW" or "Episode 12".'),
    cta: z.string().optional().describe('Button text, e.g. "Read more".'),
    handle: z.string().optional().describe('Footer text: @handle, website or date.'),
    background: z.string().optional().describe('Hex colour. Default: a gradient from accent.'),
    gradient: z.array(z.string()).min(2).max(4).optional().describe('Gradient colours (hex), top-left to bottom-right.'),
    image_file: z.string().optional().describe('Background photo (covers the canvas).'),
    overlay: z.number().min(0).max(1).optional().describe('How much to darken a background photo (default 0.45 with text, 0 without).'),
    blur: z.number().min(0).max(50).default(0).describe('Blur a background photo.'),
    photo_file: z.string().optional().describe('A photo shown beside the text (layout split), or the picture for profile_picture.'),
    logo_file: z.string().optional(),
    layout: z.enum(['center', 'left', 'bottom', 'split']).optional().describe('Default: split with photo_file, bottom over a photo, else left.'),
    accent: z.string().default('#4f46e5'), text_color: z.string().optional().describe('Default: white or near-black, whichever reads better.'),
    font: z.enum(['sans', 'serif']).default('sans'),
    ring: z.string().optional().describe('profile_picture: a coloured ring around the circle (hex).'),
    output_file: z.string().optional().describe('.png (default), .jpg or .webp'),
    overwrite: z.boolean().default(false),
  },
  example: { preset: 'og_image', headline: 'Local tools for every AI agent', subheadline: 'Free, open source, private', label: 'getmcp', handle: 'getmcp.sh', accent: '#4f46e5', blur: 0, font: 'sans', overwrite: false },
  selftest: (dir) => ({ preset: 'instagram_post', headline: 'Summer sale: 30% off everything', label: 'This week', cta: 'Shop now', handle: '@getmcp', image_file: sample('photo.jpg'), logo_file: sample('logo.png'), output_file: `${dir}/post.png`, overwrite: true }),
  async run(a) {
    const sharp = await getSharp();
    const pre = PRESETS[a.preset]!;
    const W = a.width ?? pre.w, H = a.height ?? pre.h;
    const custom = a.width !== undefined || a.height !== undefined;
    const target = a.output_file ? expandPath(a.output_file) : outputPathFor(join(process.cwd(), `${a.preset.replace(/_/g, '-')}.png`), { overwrite: a.overwrite }, { suffix: '', multi: false });
    const fmt = /\.jpe?g$/i.test(target) ? 'jpeg' : /\.webp$/i.test(target) ? 'webp' : 'png';
    const finish = async (png: Buffer, note = '') => {
      const img = sharp(png);
      const buf = fmt === 'jpeg' ? await img.flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true }).toBuffer() : fmt === 'webp' ? await img.webp({ quality: 90 }).toBuffer() : await img.png({ compressionLevel: 9 }).toBuffer();
      const out = writeOutputFile(/\.(png|jpe?g|webp)$/i.test(target) ? target : `${target}.png`, buf, a.overwrite);
      return { text: `${custom ? 'Custom image' : /image$/i.test(pre.label) ? pre.label : `${pre.label} image`} ${W}×${H} → ${out} (${humanBytes(buf.length)})${note}`, data: { output_file: out, width: W, height: H } };
    };
    const hasText = !!(a.headline || a.subheadline || a.label || a.cta || a.handle);

    // Profile picture from a photo: circle crop.
    if (a.preset === 'profile_picture' && a.photo_file && !hasText) {
      const S = Math.min(W, H);
      const ring = a.ring ? Math.round(S * 0.035) : 0;
      const photo = await sharp(resolveInputPath(a.photo_file)).rotate().resize(S - 2 * ring, S - 2 * ring, { fit: 'cover', position: 'attention' }).png().toBuffer();
      const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${S - 2 * ring}" height="${S - 2 * ring}"><circle cx="${(S - 2 * ring) / 2}" cy="${(S - 2 * ring) / 2}" r="${(S - 2 * ring) / 2}"/></svg>`);
      const round = await sharp(photo).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
      const base = ring
        ? sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}"><circle cx="${S / 2}" cy="${S / 2}" r="${S / 2}" fill="${hex(a.ring!)}"/></svg>`))
        : sharp({ create: { width: S, height: S, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
      const png = await base.composite([{ input: round, left: ring, top: ring }]).png().toBuffer();
      if (fmt === 'jpeg') throw new Error('A round profile picture needs transparency: use a .png or .webp output_file.');
      return finish(png, ' (circle crop, transparent corners)');
    }
    if (!hasText && !a.image_file && !a.photo_file) throw new Error('Give a headline (and/or subheadline, label, cta, handle), or an image_file / photo_file.');

    // Characters the bundled fonts cannot draw (emoji, CJK): drop a few, refuse many.
    const allText = [a.headline, a.subheadline, a.label, a.cta, a.handle].filter(Boolean).join(' ');
    const missing = await missingGlyphs(allText);
    let dropped = '';
    const clean = (s?: string) => (s && missing.length ? [...s].filter((c) => !missing.includes(c)).join('').replace(/[\u{FE0F}\u{200D}]/gu, '').replace(/\s{2,}/g, ' ').trim() : s);
    if (missing.length) {
      const share = [...allText].filter((c) => missing.includes(c)).length / Math.max(1, [...allText.replace(/\s/g, '')].length);
      if (share > 0.15) throw new Error(`The bundled font cannot draw: ${missing.slice(0, 10).join(' ')}. social_image supports Latin, Greek and Cyrillic text.`);
      dropped = `\nLeft out characters the font cannot draw: ${missing.join(' ')}`;
    }
    const headline = clean(a.headline), sub = clean(a.subheadline), label = clean(a.label), cta = clean(a.cta), handle = clean(a.handle);

    // Background.
    const accent = hex(a.accent);
    let bgImage = '';
    let bgLum: number;
    if (a.image_file) {
      let img = sharp(resolveInputPath(a.image_file)).rotate().resize(W, H, { fit: 'cover', position: 'attention' });
      if (a.blur) img = img.blur(a.blur);
      const jpg = await img.jpeg({ quality: 88 }).toBuffer();
      bgImage = `<image href="data:image/jpeg;base64,${jpg.toString('base64')}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="xMidYMid slice"/>`;
      const { dominant } = await sharp(jpg).stats();
      bgLum = luminance(`#${[dominant.r, dominant.g, dominant.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`);
    } else bgLum = luminance(a.background ?? a.gradient?.[0] ?? accent);
    const layout = a.layout ?? (a.photo_file ? 'split' : a.image_file ? 'bottom' : 'left');
    const overlay = a.image_file ? a.overlay ?? (hasText ? 0.45 : 0) : 0;
    const darkBg = a.image_file ? overlay >= 0.25 || bgLum < 0.35 : bgLum < 0.45;
    const fg = a.text_color ? hex(a.text_color) : darkBg ? '#ffffff' : '#111827';
    const fgSoft = darkBg ? 'rgba(255,255,255,0.82)' : 'rgba(17,24,39,0.72)';
    const g = a.gradient?.map(hex) ?? (a.background ? undefined : [accent, shade(accent, -0.45)]);
    const defs: string[] = [];
    let bg: string;
    if (bgImage) bg = bgImage;
    else if (g) {
      defs.push(`<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">${g.map((c, i) => `<stop offset="${i / (g.length - 1)}" stop-color="${c}"/>`).join('')}</linearGradient>`);
      bg = `<rect width="${W}" height="${H}" fill="url(#bg)"/>`;
    } else bg = `<rect width="${W}" height="${H}" fill="${hex(a.background!)}"/>`;
    if (overlay) {
      if (layout === 'bottom') {
        defs.push(`<linearGradient id="ov" x1="0" y1="0" x2="0" y2="1"><stop offset="0.25" stop-color="#000" stop-opacity="${overlay * 0.25}"/><stop offset="1" stop-color="#000" stop-opacity="${Math.min(0.92, overlay * 1.7)}"/></linearGradient>`);
        bg += `<rect width="${W}" height="${H}" fill="url(#ov)"/>`;
      } else bg += `<rect width="${W}" height="${H}" fill="#000" fill-opacity="${overlay}"/>`;
    }
    // Soft decorative circle on plain backgrounds.
    if (!bgImage && layout !== 'split') bg += `<circle cx="${W * 0.92}" cy="${H * 0.1}" r="${Math.min(W, H) * 0.45}" fill="#fff" fill-opacity="${darkBg ? 0.06 : 0.25}"/>`;

    // Text box inside the safe zone.
    const unit = Math.min(W, H);
    const pad = Math.round(unit * 0.075);
    const safe = custom ? undefined : pre.safe;
    let x0 = pad + (safe?.left ?? 0), x1 = W - pad - (safe?.right ?? 0);
    const y0 = pad + (safe?.top ?? 0), y1 = H - pad - (safe?.bottom ?? 0);
    let photoSvg = '';
    if (layout === 'split') {
      if (!a.photo_file) throw new Error('layout split needs photo_file.');
      const portrait = H > W * 1.1;
      const pw = portrait ? W : Math.round(W * 0.45), ph = portrait ? Math.round(H * 0.45) : H;
      const ph2 = await sharp(resolveInputPath(a.photo_file)).rotate().resize(pw, ph, { fit: 'cover', position: 'attention' }).jpeg({ quality: 88 }).toBuffer();
      photoSvg = `<image href="data:image/jpeg;base64,${ph2.toString('base64')}" x="${portrait ? 0 : W - pw}" y="0" width="${pw}" height="${ph}" preserveAspectRatio="xMidYMid slice"/>`;
      if (!portrait) x1 = W - pw - pad;
      else return renderText(Math.round(H * 0.45) + pad);
    }
    return renderText(y0);

    async function renderText(top: number): Promise<{ text: string; data: Record<string, unknown> }> {
      const serif = a.font === 'serif';
      const family = serif ? 'DejaVu Serif' : 'DejaVu Sans';
      const boxW = x1 - x0, boxH = y1 - top;
      const center = layout === 'center';
      const els: string[] = [];
      // Measure everything at a given headline size; shrink until it fits.
      const lay = async (hs: number) => {
        const ss = Math.max(unit * 0.034, hs * 0.42), ls = Math.max(unit * 0.024, hs * 0.26), cs = Math.max(unit * 0.03, hs * 0.3), fs = Math.max(unit * 0.026, hs * 0.25);
        const hl = headline ? await wrapMeasured(headline, hs, boxW, { bold: true, serif }) : [];
        const sl = sub ? await wrapMeasured(sub, ss, boxW, { serif }) : [];
        const logoH = a.logo_file ? Math.round(unit * 0.09) : 0;
        const parts = [
          logoH ? logoH + unit * 0.035 : 0,
          label ? ls * 2.1 + unit * 0.03 : 0,
          hl.length * hs * 1.12,
          sl.length ? unit * 0.025 + sl.length * ss * 1.35 : 0,
          cta ? unit * 0.045 + cs * 2.4 : 0,
        ];
        return { hs, ss, ls, cs, fs, hl, sl, logoH, h: parts.reduce((s, v) => s + v, 0) };
      };
      // Start big for the format, then shrink until everything fits.
      const r = W / H;
      const [start, maxLines] = a.preset === 'youtube_thumbnail' && !custom ? [0.2, 3] : r > 2.5 ? [0.17, 2] : r > 1.3 ? [0.15, 3] : r > 0.9 ? [0.125, 4] : [0.11, 5];
      let hs = unit * start;
      let L = await lay(hs);
      const footerH = handle ? L.fs * 2.2 : 0;
      while (hs > unit * 0.035 && (L.h > boxH - footerH || L.hl.length > maxLines || (await Promise.all(L.hl.map((l) => measureText(l, hs, { bold: true, serif })))).some((w) => w > boxW))) {
        hs *= 0.93;
        L = await lay(hs);
      }
      const anchor = center ? 'middle' : 'start';
      const tx = center ? (x0 + x1) / 2 : x0;
      let y = layout === 'bottom' ? Math.max(top, y1 - footerH - L.h) : center ? top + (boxH - footerH - L.h) / 2 : W / H > 2.5 ? top + (boxH - L.h) / 2 : top + (boxH - footerH - L.h) * 0.35;
      if (a.logo_file) {
        const logo = await sharp(resolveInputPath(a.logo_file)).resize({ height: L.logoH * 2 }).png().toBuffer();
        const meta = await sharp(logo).metadata();
        const lw = ((meta.width ?? L.logoH * 2) / (meta.height ?? L.logoH * 2)) * L.logoH;
        els.push(`<image href="data:image/png;base64,${logo.toString('base64')}" x="${center ? tx - lw / 2 : tx}" y="${y}" width="${lw}" height="${L.logoH}"/>`);
        y += L.logoH + unit * 0.035;
      }
      if (label) {
        const t = label.toUpperCase();
        const tw = (await measureText(t, L.ls, { bold: true })) + L.ls * 0.12 * t.length;
        const bw = tw + L.ls * 1.6, bh = L.ls * 2.1;
        const bx = center ? tx - bw / 2 : tx;
        els.push(`<rect x="${bx}" y="${y}" width="${bw}" height="${bh}" rx="${bh / 2}" fill="${darkBg || a.image_file ? '#ffffff' : accent}" fill-opacity="${darkBg ? 0.18 : 1}"/>`);
        els.push(`<text x="${bx + bw / 2}" y="${y + bh * 0.66}" font-family="DejaVu Sans" font-weight="bold" font-size="${L.ls}" letter-spacing="${L.ls * 0.12}" fill="${darkBg ? '#ffffff' : '#ffffff'}" text-anchor="middle">${xml(t)}</text>`);
        y += bh + unit * 0.03;
      }
      for (const l of L.hl) { y += L.hs; els.push(`<text x="${tx}" y="${y}" font-family="${family}" font-weight="bold" font-size="${L.hs.toFixed(1)}" fill="${fg}" text-anchor="${anchor}">${xml(l)}</text>`); y += L.hs * 0.12; }
      if (L.sl.length) {
        y += unit * 0.025;
        for (const l of L.sl) { y += L.ss * 1.1; els.push(`<text x="${tx}" y="${y}" font-family="${family}" font-size="${L.ss.toFixed(1)}" fill="${fgSoft}" text-anchor="${anchor}">${xml(l)}</text>`); y += L.ss * 0.25; }
      }
      if (cta) {
        y += unit * 0.045;
        const tw = await measureText(cta, L.cs, { bold: true });
        const bw = tw + L.cs * 2.2, bh = L.cs * 2.4;
        const bx = center ? tx - bw / 2 : tx;
        const btnBg = darkBg ? '#ffffff' : accent, btnFg = darkBg ? (a.image_file ? '#111827' : accent) : '#ffffff';
        els.push(`<rect x="${bx}" y="${y}" width="${bw}" height="${bh}" rx="${bh * 0.28}" fill="${btnBg}"/>`);
        els.push(`<text x="${bx + bw / 2}" y="${y + bh * 0.64}" font-family="DejaVu Sans" font-weight="bold" font-size="${L.cs.toFixed(1)}" fill="${btnFg}" text-anchor="middle">${xml(cta)}</text>`);
      }
      if (handle) els.push(`<text x="${center ? tx : x0}" y="${y1 - L.fs * 0.4}" font-family="DejaVu Sans" font-size="${L.fs.toFixed(1)}" fill="${fgSoft}" text-anchor="${center ? 'middle' : 'start'}">${xml(handle)}</text>`);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${defs.join('')}</defs>${bg}${photoSvg}${els.join('')}</svg>`;
      const { png } = await svgToPng(svg);
      const small = L.hl.length && L.hs < unit * 0.065 ? `\nThe headline had to shrink to fit; a shorter one (under ${maxLines * 4} words) will read better at feed size.` : '';
      return finish(png, `${L.hl.length ? `, headline ${Math.round(L.hs)} px on ${L.hl.length} line${L.hl.length === 1 ? '' : 's'}` : ''}${dropped}${small}`);
    }
  },
});

/** Darken (negative) or lighten (positive) a hex colour. */
function shade(c: string, f: number): string {
  const n = parseInt(hex(c).slice(1), 16);
  const ch = [n >> 16, (n >> 8) & 255, n & 255].map((v) => Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f));
  return `#${ch.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export const SOCIAL_TOOLS = [socialText, socialImage];
