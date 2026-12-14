// Turning timed speech segments into readable captions, and writing/reading SRT, WebVTT and ASS.

export interface Cue { start: number; end: number; lines: string[] }
export interface TimedText { start: number; end: number; text: string }

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
/**
 * Roughly how wide text looks, in Latin letters: combining marks (vowel signs, virama) take no
 * room of their own, Chinese, Japanese and Korean characters take two.
 */
export function visibleLength(s: string): number {
  let n = 0;
  for (const ch of s) n += /\p{M}/u.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
  return n;
}

/** Split text into pieces no longer than max: at spaces, or anywhere for scripts written without them. */
function words(text: string, max: number): string[] {
  const out: string[] = [];
  for (const w of text.split(/\s+/).filter(Boolean)) {
    if (visibleLength(w) <= max) { out.push(w); continue; }
    // Break inside the word between characters (whole graphemes, so no mark is split off).
    let cur = '';
    for (const { segment } of graphemes.segment(w)) {
      if (cur && visibleLength(cur + segment) > max) { out.push(cur); cur = ''; }
      cur += segment;
    }
    if (cur) out.push(cur);
  }
  return out;
}

/** Join words into a space-separated string unless the text was written without spaces. */
const join = (ws: string[], spaced: boolean) => ws.join(spaced ? ' ' : '');

/** Two lines of about equal length (easier to read than a full line and a stub). */
function balance(ws: string[], spaced: boolean, max: number): string[] {
  if (ws.length < 2) return [join(ws, spaced)];
  let best: string[] = [join(ws, spaced)];
  let bestDiff = Infinity;
  for (let i = 1; i < ws.length; i++) {
    const a = join(ws.slice(0, i), spaced);
    const b = join(ws.slice(i), spaced);
    const la = visibleLength(a);
    const lb = visibleLength(b);
    if (la > max || lb > max) continue;
    // Prefer breaking after punctuation.
    const diff = Math.abs(la - lb) - (/[,.;:!?।]$/.test(a) ? 6 : 0);
    if (diff < bestDiff) { bestDiff = diff; best = [a, b]; }
  }
  return best;
}

/**
 * Captions from segments: at most maxLines lines of maxChars, a new caption at the end of a
 * sentence once one is half full, and each segment's time shared out by text length.
 */
export function buildCues(segments: TimedText[], o: { maxChars: number; maxLines: number; minDuration?: number; maxDuration?: number }): Cue[] {
  const cues: Cue[] = [];
  const full = o.maxChars * o.maxLines;
  const maxDur = o.maxDuration ?? 7;
  for (const seg of segments) {
    const text = seg.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const spaced = /\s/.test(text) || visibleLength(text) <= o.maxChars;
    const ws = words(text, o.maxChars);
    const groups: string[][] = [];
    let cur: string[] = [];
    const len = (g: string[]) => visibleLength(join(g, spaced));
    // Enough captions that none is too full or on screen too long, each about the same size.
    const textLen = len(ws);
    // (Aim below the longest time: word boundaries make the pieces uneven.)
    const count = Math.max(Math.ceil(textLen / full), Math.ceil((seg.end - seg.start) / (maxDur * 0.85)), 1);
    const cap = Math.min(full, Math.max(12, Math.ceil(textLen / count)));
    for (const w of ws) {
      if (cur.length && len([...cur, w]) > cap) { groups.push(cur); cur = []; }
      cur.push(w);
      if (/[.!?।]$/.test(w) && len(cur) >= cap / 2) { groups.push(cur); cur = []; }
    }
    if (cur.length) groups.push(cur);
    // A stub left at the end ("थे.") joins the caption before it when that still fits.
    const lastG = groups[groups.length - 1];
    const prevG = groups[groups.length - 2];
    if (lastG && prevG && len(lastG) < cap / 4 && len([...prevG, ...lastG]) <= full) groups.splice(-2, 2, [...prevG, ...lastG]);
    const total = groups.reduce((s, g) => s + len(g), 0) || 1;
    let t = seg.start;
    const span = Math.max(0.2, seg.end - seg.start);
    for (const g of groups) {
      const d = (span * len(g)) / total;
      let lines = o.maxLines === 1 || len(g) <= o.maxChars ? [join(g, spaced)] : balance(g, spaced, o.maxChars);
      // No even split fits (or three lines): fill greedily.
      if (lines.length === 1 && len(g) > o.maxChars) lines = greedyLines(g, spaced, o.maxChars);
      cues.push({ start: t, end: t + d, lines });
      t += d;
    }
  }
  // Give very short captions time to be read, without running into the next one.
  const min = o.minDuration ?? 1;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i]!;
    const next = cues[i + 1]?.start ?? Infinity;
    if (c.end - c.start < min) c.end = Math.min(c.start + min, Math.max(c.end, next - 0.04));
    if (c.end > next) c.end = next;
  }
  return cues;
}

function greedyLines(ws: string[], spaced: boolean, max: number): string[] {
  const lines: string[] = [];
  let cur: string[] = [];
  for (const w of ws) {
    if (cur.length && visibleLength(join([...cur, w], spaced)) > max) { lines.push(join(cur, spaced)); cur = []; }
    cur.push(w);
  }
  if (cur.length) lines.push(join(cur, spaced));
  return lines;
}

function stamp(sec: number, sep: ',' | '.'): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(ms % 1000).padStart(3, '0')}`;
}

export const toSrt = (cues: Cue[]) =>
  cues.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.lines.join('\n')}\n`).join('\n');

export const toVtt = (cues: Cue[]) =>
  `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.lines.join('\n').replace(/-->/g, '→')}\n`).join('\n')}`;

/** Plain text: one paragraph per stretch of speech (a new one after a pause of 2 s or more). */
export function toText(segments: TimedText[]): string {
  const paras: string[][] = [];
  let lastEnd = -Infinity;
  for (const s of segments) {
    if (!s.text.trim()) continue;
    if (s.start - lastEnd >= 2 || !paras.length) paras.push([]);
    paras[paras.length - 1]!.push(s.text.trim());
    lastEnd = s.end;
  }
  return paras.map((p) => p.join(' ')).join('\n\n') + '\n';
}

function parseStamp(s: string): number {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(s.trim());
  if (!m) throw new Error(`"${s}" is not a subtitle time.`);
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] ?? '0').padEnd(3, '0')) / 1000;
}

/** Read SRT or WebVTT (styling tags are dropped). */
export function parseCues(text: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i]!.split('-->');
    const end = z!.trim().split(/\s+/)[0]!;
    const body = lines.slice(i + 1).map((l) => l.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim()).filter(Boolean);
    if (body.length) cues.push({ start: parseStamp(a!), end: parseStamp(end), lines: body });
  }
  if (!cues.length) throw new Error('No subtitles found in the file. It should be SRT or WebVTT.');
  return cues;
}
