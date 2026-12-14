import { randomInt } from 'node:crypto';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, fmt, outputFile, readTextInput, textInput } from '../lib/io.js';
import { escapeRegex, findAll, replaceAll } from '../lib/safe-regex.js';

// ---------------------------------------------------------------- text_case

const STYLES = ['lower', 'upper', 'title', 'sentence', 'camel', 'pascal', 'snake', 'kebab', 'constant', 'dot', 'path', 'slug'] as const;
type Style = (typeof STYLES)[number];

/** Split text into words, handling camelCase, PascalCase, snake_case, kebab-case and punctuation. */
export function splitWords(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

export function convertCase(text: string, style: Style): string {
  switch (style) {
    case 'lower':
      return text.toLowerCase();
    case 'upper':
      return text.toUpperCase();
    case 'title':
      return text.toLowerCase().replace(/(^|[\s\-_(["'])(\p{L})/gu, (_, pre, ch) => pre + ch.toUpperCase());
    case 'sentence':
      return text.toLowerCase().replace(/(^\s*|[.!?]\s+)(\p{L})/gu, (_, pre, ch) => pre + ch.toUpperCase());
  }
  const words = splitWords(text);
  switch (style) {
    case 'camel':
      return words.map((w, i) => (i === 0 ? w.toLowerCase() : cap(w))).join('');
    case 'pascal':
      return words.map(cap).join('');
    case 'snake':
      return words.map((w) => w.toLowerCase()).join('_');
    case 'kebab':
      return words.map((w) => w.toLowerCase()).join('-');
    case 'constant':
      return words.map((w) => w.toUpperCase()).join('_');
    case 'dot':
      return words.map((w) => w.toLowerCase()).join('.');
    case 'path':
      return words.map((w) => w.toLowerCase()).join('/');
    case 'slug':
      return splitWords(text.normalize('NFKD').replace(/\p{M}/gu, ''))
        .map((w) => w.toLowerCase())
        .join('-');
  }
}

export const textCase = defineTool({
  name: 'text_case',
  title: 'Convert text case',
  category: 'text',
  description:
    'Convert text between cases: lower, UPPER, Title, Sentence, camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, dot.case, path/case, or a URL slug.',
  input: { ...textInput, style: z.enum(STYLES).describe('Target case style.'), ...outputFile },
  example: { text: 'Hello World example', style: 'snake', overwrite: false },
  run(args) {
    return deliver(convertCase(readTextInput(args), args.style), args);
  },
});

// ---------------------------------------------------------------- text_lines

const LINE_OPS = ['sort', 'sort_desc', 'sort_natural', 'sort_length', 'reverse', 'shuffle', 'dedupe', 'remove_empty', 'trim', 'number'] as const;

function splitLines(text: string): { lines: string[]; eol: string } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return { lines, eol };
}

export function applyLineOps(text: string, ops: readonly (typeof LINE_OPS)[number][], opts: { case_insensitive: boolean; number_format: string }): { output: string; before: number; after: number } {
  const { lines: start, eol } = splitLines(text);
  let lines = start;
  const key = (s: string) => (opts.case_insensitive ? s.toLowerCase() : s);
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: opts.case_insensitive ? 'base' : 'variant' });
  for (const op of ops) {
    switch (op) {
      case 'sort':
        lines = [...lines].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
        break;
      case 'sort_desc':
        lines = [...lines].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
        break;
      case 'sort_natural':
        lines = [...lines].sort(collator.compare);
        break;
      case 'sort_length':
        lines = [...lines].sort((a, b) => a.length - b.length);
        break;
      case 'reverse':
        lines = [...lines].reverse();
        break;
      case 'shuffle':
        lines = [...lines];
        for (let i = lines.length - 1; i > 0; i--) {
          const j = randomInt(i + 1);
          [lines[i], lines[j]] = [lines[j]!, lines[i]!];
        }
        break;
      case 'dedupe': {
        const seen = new Set<string>();
        lines = lines.filter((l) => (seen.has(key(l)) ? false : (seen.add(key(l)), true)));
        break;
      }
      case 'remove_empty':
        lines = lines.filter((l) => l.trim() !== '');
        break;
      case 'trim':
        lines = lines.map((l) => l.trim());
        break;
      case 'number': {
        const width = String(lines.length).length;
        lines = lines.map((l, i) => opts.number_format.replace('{n}', String(i + 1).padStart(width, ' ')) + l);
        break;
      }
    }
  }
  return { output: lines.join(eol), before: start.length, after: lines.length };
}

export const textLines = defineTool({
  name: 'text_lines',
  title: 'Sort, dedupe and edit lines',
  category: 'text',
  description:
    'Apply line operations in order: sort, sort_desc, sort_natural (numbers in order), sort_length, reverse, shuffle, dedupe, remove_empty, trim, number.',
  input: {
    ...textInput,
    ops: z.array(z.enum(LINE_OPS)).min(1).describe('Operations to apply, in order, e.g. ["trim", "remove_empty", "dedupe", "sort"].'),
    case_insensitive: z.boolean().default(false).describe('Ignore case when sorting and deduping.'),
    number_format: z.string().default('{n}. ').describe('Prefix for the number op; {n} is the line number.'),
    ...outputFile,
  },
  example: { text: 'b\na\n\nb\n', ops: ['remove_empty', 'dedupe', 'sort'], case_insensitive: false, number_format: '{n}. ', overwrite: false },
  run(args) {
    const { output, before, after } = applyLineOps(readTextInput(args), args.ops, args);
    return deliver(output, args, `${before} lines in, ${after} lines out.`);
  },
});

// ---------------------------------------------------------------- text_clean

const CLEAN_OPS = [
  'strip_html',
  'collapse_spaces',
  'trim_lines',
  'remove_empty_lines',
  'join_lines',
  'smart_quotes',
  'straight_quotes',
  'normalize_unicode',
  'remove_non_ascii',
  'remove_zero_width',
  'show_whitespace',
] as const;

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function cleanText(text: string, ops: readonly (typeof CLEAN_OPS)[number][]): string {
  let t = text;
  for (const op of ops) {
    switch (op) {
      case 'strip_html':
        t = t
          .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, b: string) =>
            b[0] === '#' ? String.fromCodePoint(b[1]?.toLowerCase() === 'x' ? parseInt(b.slice(2), 16) : parseInt(b.slice(1), 10)) : (ENTITY[b.toLowerCase()] ?? m),
          );
        break;
      case 'collapse_spaces':
        t = t.replace(/[ \t ]+/g, ' ');
        break;
      case 'trim_lines':
        t = t.split('\n').map((l) => l.trim()).join('\n').trim();
        break;
      case 'remove_empty_lines':
        t = t.split('\n').filter((l) => l.trim() !== '').join('\n');
        break;
      case 'join_lines':
        t = t.replace(/\s*\r?\n\s*/g, ' ').trim();
        break;
      case 'smart_quotes':
        t = t
          .replace(/(^|[\s([{<—-])"/g, '$1“')
          .replace(/"/g, '”')
          .replace(/(^|[\s([{<—-])'/g, '$1‘')
          .replace(/'/g, '’')
          .replace(/\.\.\./g, '…')
          .replace(/ -- /g, ' — ');
        break;
      case 'straight_quotes':
        t = t.replace(/[“”„″]/g, '"').replace(/[‘’‚′]/g, "'").replace(/…/g, '...').replace(/[–—]/g, '-');
        break;
      case 'normalize_unicode':
        t = t.normalize('NFKC');
        break;
      case 'remove_non_ascii':
        t = t.normalize('NFKD').replace(/[^\x00-\x7f]/g, '');
        break;
      case 'remove_zero_width':
        t = t.replace(/[​-‍⁠﻿]/g, '');
        break;
      case 'show_whitespace':
        t = t.replace(/ /g, '·').replace(/\t/g, '→').replace(/ /g, '⍽').replace(/[​-‍⁠﻿]/g, '⌀').replace(/\r?\n/g, '¶\n');
        break;
    }
  }
  return t;
}

export const textClean = defineTool({
  name: 'text_clean',
  title: 'Clean up text',
  category: 'text',
  description:
    'Clean text with operations applied in order: strip_html, collapse_spaces, trim_lines, remove_empty_lines, join_lines, smart_quotes, straight_quotes, normalize_unicode, remove_non_ascii, remove_zero_width, show_whitespace (makes spaces, tabs and hidden characters visible).',
  input: { ...textInput, ops: z.array(z.enum(CLEAN_OPS)).min(1).describe('Operations to apply, in order.'), ...outputFile },
  example: { text: '<p>Hello   <b>world</b></p>', ops: ['strip_html', 'collapse_spaces', 'trim_lines'], overwrite: false },
  run(args) {
    return deliver(cleanText(readTextInput(args), args.ops), args);
  },
});

// ---------------------------------------------------------------- text_stats

const STOPWORDS = new Set(
  'a an and are as at be but by for from has have he her his i if in into is it its me my not of on or our she so than that the their them then there these they this to was we were what when which who will with you your'.split(' '),
);

export function textStats(text: string, top = 10) {
  const words = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? [];
  const sentences = text.split(/(?<=[.!?…])\s+|\n{2,}/).filter((s) => /[\p{L}\p{N}]/u.test(s)).length;
  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim()).length;
  const lines = text === '' ? 0 : text.split(/\r?\n/).length;
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
  const freq = new Map<string, number>();
  for (const w of words) {
    const k = w.toLowerCase();
    if (!STOPWORDS.has(k) && k.length > 1) freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  const topWords = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top);
  const doubled: string[] = [];
  for (const m of text.matchAll(/\b([\p{L}]+)\s+\1\b/giu)) doubled.push(m[0]);
  const phraseCounts = new Map<string, number>();
  const lw = words.map((w) => w.toLowerCase());
  for (let i = 0; i + 3 <= lw.length; i++) {
    const p = lw.slice(i, i + 3).join(' ');
    phraseCounts.set(p, (phraseCounts.get(p) ?? 0) + 1);
  }
  const repeated = [...phraseCounts.entries()].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).slice(0, top);
  return {
    characters: graphemes,
    characters_no_spaces: [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text.replace(/\s/g, ''))].length,
    bytes_utf8: Buffer.byteLength(text, 'utf8'),
    words: words.length,
    unique_words: new Set(lw).size,
    sentences,
    paragraphs,
    lines,
    avg_word_length: words.length ? words.reduce((s, w) => s + w.length, 0) / words.length : 0,
    avg_sentence_words: sentences ? words.length / sentences : 0,
    reading_minutes: words.length / 238,
    speaking_minutes: words.length / 150,
    top_words: topWords,
    doubled_words: doubled,
    repeated_phrases: repeated,
  };
}

const minutes = (m: number) => (m < 1 ? `${Math.max(1, Math.round(m * 60))} sec` : `${fmt(m, 1)} min`);

export const textStatsTool = defineTool({
  name: 'text_stats',
  title: 'Count words, characters and more',
  category: 'text',
  description:
    'Count characters, words, sentences, paragraphs and lines; estimate reading and speaking time; list the most used words, doubled words ("the the") and repeated 3-word phrases.',
  input: { ...textInput, top: z.number().int().min(0).max(100).default(10).describe('How many top words and phrases to list.') },
  example: { text: 'The quick brown fox. The quick brown fox jumps.', top: 5 },
  run(args) {
    const s = textStats(readTextInput(args), args.top);
    const lines = [
      `Characters: ${fmt(s.characters)} (${fmt(s.characters_no_spaces)} without spaces, ${fmt(s.bytes_utf8)} bytes UTF-8)`,
      `Words: ${fmt(s.words)} (${fmt(s.unique_words)} unique)`,
      `Sentences: ${fmt(s.sentences)}   Paragraphs: ${fmt(s.paragraphs)}   Lines: ${fmt(s.lines)}`,
      `Average word length: ${fmt(s.avg_word_length, 1)} characters   Average sentence: ${fmt(s.avg_sentence_words, 1)} words`,
      `Reading time: ${minutes(s.reading_minutes)} (238 wpm)   Speaking time: ${minutes(s.speaking_minutes)} (150 wpm)`,
    ];
    if (s.top_words.length) lines.push(`Top words: ${s.top_words.map(([w, c]) => `${w} (${c})`).join(', ')}`);
    if (s.doubled_words.length) lines.push(`Doubled words: ${s.doubled_words.map((d) => `"${d}"`).join(', ')}`);
    if (s.repeated_phrases.length) lines.push(`Repeated phrases: ${s.repeated_phrases.map(([p, c]) => `"${p}" ×${c}`).join(', ')}`);
    return { text: lines.join('\n'), data: s };
  },
});

// ---------------------------------------------------------------- text_extract

export const EXTRACTORS: Record<string, RegExp> = {
  urls: /\bhttps?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/gi,
  emails: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  hashtags: /(?<![\p{L}\p{N}_&])#[\p{L}\p{N}_]*[\p{L}_][\p{L}\p{N}_]*/gu,
  mentions: /(?<![\p{L}\p{N}_.@])@[A-Za-z0-9_](?:[A-Za-z0-9_.]*[A-Za-z0-9_])?/gu,
  numbers: /(?<![\w.])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][-+]?\d+)?(?![\w.]*\d)/g,
  phones: /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){1,4}(?![\w])/g,
  ipv4: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
  markdown_links: /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
};

export function extract(text: string, type: keyof typeof EXTRACTORS, unique: boolean): string[] {
  const re = new RegExp(EXTRACTORS[type]!.source, EXTRACTORS[type]!.flags);
  let found = [...text.matchAll(re)].map((m) => (type === 'markdown_links' ? `${m[1]} -> ${m[2]}` : m[0].trim()));
  if (type === 'phones') found = found.filter((p) => { const d = p.replace(/\D/g, '').length; if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(p)) return false; return d >= 7 && d <= 15 && /[\s().+-]/.test(p) || d >= 10 && d <= 15; });
  return unique ? [...new Set(found)] : found;
}

export const textExtract = defineTool({
  name: 'text_extract',
  title: 'Extract URLs, emails, hashtags and more',
  category: 'text',
  description: 'Find and list URLs, email addresses, #hashtags, @mentions, numbers, phone numbers, IPv4 addresses or Markdown links in text.',
  input: {
    ...textInput,
    types: z.array(z.enum(Object.keys(EXTRACTORS) as [string, ...string[]])).min(1).describe('What to extract.'),
    unique: z.boolean().default(true).describe('Remove duplicates.'),
  },
  example: { text: 'Mail a@b.co or see https://getmcp.sh #tools', types: ['emails', 'urls', 'hashtags'], unique: true },
  run(args) {
    const text = readTextInput(args);
    const result: Record<string, string[]> = {};
    const parts: string[] = [];
    for (const type of args.types) {
      const items = extract(text, type, args.unique);
      result[type] = items;
      parts.push(`${type} (${items.length}):${items.length ? '\n' + items.map((i) => `- ${i}`).join('\n') : ' none'}`);
    }
    return { text: parts.join('\n\n'), data: result };
  },
});

// ---------------------------------------------------------------- text_diff

export const textDiff = defineTool({
  name: 'text_diff',
  title: 'Compare two texts',
  category: 'text',
  description:
    'Compare two texts or files and show the differences as a unified diff (lines), or inline [-removed-]{+added+} markup (words or characters).',
  input: {
    a: z.string().optional().describe('Original text.'),
    b: z.string().optional().describe('Changed text.'),
    a_file: z.string().optional().describe('Path of the original file (instead of `a`).'),
    b_file: z.string().optional().describe('Path of the changed file (instead of `b`).'),
    mode: z.enum(['lines', 'words', 'chars']).default('lines').describe('Granularity of the comparison.'),
    ignore_case: z.boolean().default(false),
    ignore_whitespace: z.boolean().default(false).describe('Ignore changes in whitespace.'),
    context: z.number().int().min(0).max(100).default(3).describe('Unchanged lines shown around each change (lines mode).'),
    ...outputFile,
  },
  example: { a: 'one\ntwo\nthree', b: 'one\n2\nthree', mode: 'lines', ignore_case: false, ignore_whitespace: false, context: 3, overwrite: false },
  async run(args) {
    const Diff = await import('diff');
    const a = readTextInput({ text: args.a, file: args.a_file }, 'a');
    const b = readTextInput({ text: args.b, file: args.b_file }, 'b');
    if (a === b) return { text: 'The texts are identical.', data: { identical: true } };
    if (args.mode === 'lines') {
      const opts = { ignoreCase: args.ignore_case, ignoreWhitespace: args.ignore_whitespace };
      const parts = Diff.diffLines(a, b, opts);
      let added = 0;
      let removed = 0;
      for (const p of parts) {
        if (p.added) added += p.count ?? 0;
        if (p.removed) removed += p.count ?? 0;
      }
      if (added === 0 && removed === 0) return { text: 'No differences (with the given ignore options).', data: { identical: true } };
      const patch = Diff.createTwoFilesPatch(args.a_file ?? 'a', args.b_file ?? 'b', a, b, undefined, undefined, { context: args.context, ...opts });
      return deliver(patch, args, `${added} line(s) added, ${removed} line(s) removed.`);
    }
    const parts = args.mode === 'words' ? Diff.diffWordsWithSpace(a, b, { ignoreCase: args.ignore_case }) : Diff.diffChars(a, b, { ignoreCase: args.ignore_case });
    let changes = 0;
    const out = parts
      .map((p) => {
        if (p.added) return changes++, `{+${p.value}+}`;
        if (p.removed) return changes++, `[-${p.value}-]`;
        return p.value;
      })
      .join('');
    return deliver(out, args, `${changes} change(s). [-removed-] {+added+}`);
  },
});

// ---------------------------------------------------------------- text_find_replace

export const textFindReplace = defineTool({
  name: 'text_find_replace',
  title: 'Find and replace',
  category: 'text',
  description:
    'Find and replace in text, as plain text or a regular expression (JavaScript syntax; $1 and $<name> work in the replacement). Set replace to null to only count and list matches.',
  input: {
    ...textInput,
    find: z.string().min(1).describe('Text or regex pattern to find.'),
    replace: z.string().nullable().default(null).describe('Replacement. null = just report matches.'),
    regex: z.boolean().default(false).describe('Treat `find` as a regular expression.'),
    case_insensitive: z.boolean().default(false),
    whole_word: z.boolean().default(false),
    all: z.boolean().default(true).describe('Replace every match (false = first only).'),
    ...outputFile,
  },
  example: { text: 'cat hat cat', find: 'cat', replace: 'dog', regex: false, case_insensitive: false, whole_word: true, all: true, overwrite: false },
  run(args) {
    const text = readTextInput(args);
    let pattern = args.regex ? args.find : escapeRegex(args.find);
    if (args.whole_word) pattern = `(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`;
    const flags = `${args.all ? 'g' : ''}${args.case_insensitive ? 'i' : ''}mu`;
    if (args.replace === null) {
      const matches = findAll(pattern, flags, text, 1000);
      const lines = matches.slice(0, 50).map((m) => {
        const line = text.slice(0, m.index).split('\n').length;
        return `- line ${line}: ${JSON.stringify(m.match)}`;
      });
      return {
        text: `${matches.length}${matches.length >= 1000 ? '+' : ''} match(es).${lines.length ? '\n' + lines.join('\n') : ''}${matches.length > 50 ? '\n…' : ''}`,
        data: { count: matches.length, matches },
      };
    }
    const replacement = args.regex ? args.replace : args.replace.replace(/\$/g, '$$$$');
    const { output, count } = replaceAll(pattern, flags, text, replacement);
    return deliver(output, args, `${count} replacement(s).`);
  },
});

// ---------------------------------------------------------------- text_unicode_style

const UNICODE_STYLES = [
  'bold',
  'italic',
  'bold_italic',
  'script',
  'bold_script',
  'fraktur',
  'bold_fraktur',
  'double_struck',
  'sans',
  'sans_bold',
  'sans_italic',
  'sans_bold_italic',
  'monospace',
  'small_caps',
  'bubble',
  'squared',
  'fullwidth',
  'upside_down',
  'strikethrough',
  'underline',
  'to_plain',
] as const;

// Start of capital A in the Mathematical Alphanumeric Symbols block, and of digit 0 where it exists.
const MATH: Record<string, { A: number; zero?: number }> = {
  bold: { A: 0x1d400, zero: 0x1d7ce },
  italic: { A: 0x1d434 },
  bold_italic: { A: 0x1d468 },
  script: { A: 0x1d49c },
  bold_script: { A: 0x1d4d0 },
  fraktur: { A: 0x1d504 },
  double_struck: { A: 0x1d538, zero: 0x1d7d8 },
  bold_fraktur: { A: 0x1d56c },
  sans: { A: 0x1d5a0, zero: 0x1d7e2 },
  sans_bold: { A: 0x1d5d4, zero: 0x1d7ec },
  sans_italic: { A: 0x1d608 },
  sans_bold_italic: { A: 0x1d63c },
  monospace: { A: 0x1d670, zero: 0x1d7f6 },
};

// Letters that live outside the block (the block has holes where older code points exist).
const MATH_HOLES: Record<string, Record<string, number>> = {
  italic: { h: 0x210e },
  script: { B: 0x212c, E: 0x2130, F: 0x2131, H: 0x210b, I: 0x2110, L: 0x2112, M: 0x2133, R: 0x211b, e: 0x212f, g: 0x210a, o: 0x2134 },
  fraktur: { C: 0x212d, H: 0x210c, I: 0x2111, R: 0x211c, Z: 0x2128 },
  double_struck: { C: 0x2102, H: 0x210d, N: 0x2115, P: 0x2119, Q: 0x211a, R: 0x211d, Z: 0x2124 },
};

const SMALL_CAPS: Record<string, string> = Object.fromEntries(
  [...'abcdefghijklmnopqrstuvwxyz'].map((c, i) => [c, [...'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡxʏᴢ'][i]!]),
);
const UPSIDE: Record<string, string> = {
  ...Object.fromEntries([...'abcdefghijklmnopqrstuvwxyz'].map((c, i) => [c, [...'ɐqɔpǝɟƃɥᴉɾʞlɯuodbɹsʇnʌʍxʎz'][i]!])),
  ...Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c, i) => [c, [...'∀ꓭƆꓷƎℲ⅁HIſꓘ˥WNOԀΌꓤS⊥∩ΛMX⅄Z'][i]!])),
  ...Object.fromEntries([...'0123456789'].map((c, i) => [c, [...'0ƖᄅƐㄣϛ9ㄥ86'][i]!])),
  '.': '˙', ',': "'", "'": ',', '"': '„', '?': '¿', '!': '¡', '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', _: '‾', '&': '⅋',
};

function invert(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [v, k]));
}
const FROM_SMALL_CAPS = invert(SMALL_CAPS);
const FROM_UPSIDE = invert(UPSIDE);

export function unicodeStyle(text: string, style: (typeof UNICODE_STYLES)[number]): string {
  const chars = [...text];
  if (style in MATH) {
    const { A, zero } = MATH[style]!;
    const holes = MATH_HOLES[style] ?? {};
    return chars
      .map((c) => {
        if (holes[c]) return String.fromCodePoint(holes[c]!);
        if (c >= 'A' && c <= 'Z') return String.fromCodePoint(A + c.charCodeAt(0) - 65);
        if (c >= 'a' && c <= 'z') return String.fromCodePoint(A + 26 + c.charCodeAt(0) - 97);
        if (zero && c >= '0' && c <= '9') return String.fromCodePoint(zero + c.charCodeAt(0) - 48);
        return c;
      })
      .join('');
  }
  switch (style) {
    case 'small_caps':
      return chars.map((c) => SMALL_CAPS[c.toLowerCase()] ?? c).join('');
    case 'bubble':
      return chars
        .map((c) => {
          if (c >= 'A' && c <= 'Z') return String.fromCodePoint(0x24b6 + c.charCodeAt(0) - 65);
          if (c >= 'a' && c <= 'z') return String.fromCodePoint(0x24d0 + c.charCodeAt(0) - 97);
          if (c === '0') return '⓪';
          if (c >= '1' && c <= '9') return String.fromCodePoint(0x2460 + c.charCodeAt(0) - 49);
          return c;
        })
        .join('');
    case 'squared':
      return chars.map((c) => (/[a-z]/i.test(c) ? String.fromCodePoint(0x1f130 + c.toUpperCase().charCodeAt(0) - 65) : c)).join('');
    case 'fullwidth':
      return chars.map((c) => (c === ' ' ? '　' : c >= '!' && c <= '~' ? String.fromCodePoint(c.charCodeAt(0) + 0xfee0) : c)).join('');
    case 'upside_down':
      return chars.map((c) => UPSIDE[c] ?? c).reverse().join('');
    case 'strikethrough':
      return chars.map((c) => (/\s/.test(c) ? c : c + '̶')).join('');
    case 'underline':
      return chars.map((c) => (c === '\n' ? c : c + '̲')).join('');
    case 'to_plain': {
      const flipped = chars.filter((c) => FROM_UPSIDE[c] !== undefined && !/[a-z0-9]/i.test(c)).length > chars.length / 3;
      let t = text.replace(/[̶̲]/g, '');
      if (flipped) t = [...t].reverse().map((c) => FROM_UPSIDE[c] ?? c).join('');
      t = [...t].map((c) => FROM_SMALL_CAPS[c] ?? c).join('');
      t = t.replace(/[\u{1f130}-\u{1f149}]/gu, (c) => String.fromCharCode(65 + c.codePointAt(0)! - 0x1f130));
      return t.normalize('NFKC');
    }
  }
  return text;
}

export const textUnicodeStyle = defineTool({
  name: 'text_unicode_style',
  title: 'Fancy Unicode text',
  category: 'text',
  description:
    'Restyle text with Unicode characters that work in bios and posts: bold, italic, script (cursive), fraktur, double_struck, sans, monospace, small_caps, bubble, squared, fullwidth, upside_down, strikethrough, underline. to_plain converts styled text back to normal.',
  input: { text: z.string().describe('Text to restyle.'), style: z.enum(UNICODE_STYLES) },
  example: { text: 'Hello getmcp 2026', style: 'bold' },
  run({ text, style }) {
    const result = unicodeStyle(text, style);
    return { text: result, data: { result } };
  },
});

// ---------------------------------------------------------------- markdown_convert

export function githubSlug(heading: string, seen: Map<string, number>): string {
  const base = heading
    .toLowerCase()
    .trim()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n === 0 ? base : `${base}-${n}`;
}

export function markdownToc(md: string, maxDepth: number): string {
  const seen = new Map<string, number>();
  const out: string[] = [];
  let inFence = false;
  const heads: { level: number; text: string }[] = [];
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ level: m[1]!.length, text: m[2]! });
  }
  const minLevel = Math.min(...heads.map((h) => h.level));
  for (const h of heads) {
    const slug = githubSlug(h.text.replace(/[`*_]|\[([^\]]*)\]\([^)]*\)/g, '$1'), seen);
    if (h.level - minLevel + 1 > maxDepth) continue;
    const label = h.text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    out.push(`${'  '.repeat(h.level - minLevel)}- [${label}](#${slug})`);
  }
  return out.join('\n');
}

export const markdownConvert = defineTool({
  name: 'markdown_convert',
  title: 'Markdown and HTML conversion',
  category: 'text',
  description:
    'Convert Markdown to HTML (GitHub-flavoured), HTML to Markdown, generate a table of contents from Markdown headings, or reformat Markdown consistently.',
  input: {
    ...textInput,
    op: z.enum(['md_to_html', 'html_to_md', 'toc', 'format']).describe('What to do.'),
    toc_depth: z.number().int().min(1).max(6).default(3).describe('Deepest heading level in the table of contents.'),
    full_page: z.boolean().default(false).describe('md_to_html: wrap the result in a complete HTML page.'),
    ...outputFile,
  },
  example: { text: '# Title\n\n## Part *one*\n\nSome **bold** text.', op: 'md_to_html', toc_depth: 3, full_page: false, overwrite: false },
  async run(args) {
    const input = readTextInput(args);
    switch (args.op) {
      case 'md_to_html': {
        const { marked } = await import('marked');
        const html = await marked.parse(input, { gfm: true });
        const page = args.full_page
          ? `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${(/^#\s+(.+)$/m.exec(input)?.[1] ?? 'Document').replace(/</g, '&lt;')}</title>\n<style>body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.6 system-ui,sans-serif}pre{overflow:auto;background:#f5f5f5;padding:1rem}code{font-family:ui-monospace,monospace}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .6rem}</style>\n</head>\n<body>\n${html}</body>\n</html>\n`
          : html;
        return deliver(page, args);
      }
      case 'html_to_md': {
        const { default: TurndownService } = await import('turndown');
        const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
        td.remove(['script', 'style']);
        return deliver(td.turndown(input).replace(/^(\s*)([-*]|\d+\.) {2,}/gm, '$1$2 '), args);
      }
      case 'toc': {
        const toc = markdownToc(input, args.toc_depth);
        return deliver(toc || '(no headings found)', args);
      }
      case 'format': {
        const prettier = await import('prettier');
        return deliver(await prettier.format(input, { parser: 'markdown', proseWrap: 'preserve' }), args);
      }
    }
  },
});

// ---------------------------------------------------------------- lorem_ipsum

const LOREM = (
  'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud ' +
  'exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint ' +
  'occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum pellentesque habitant morbi tristique senectus netus malesuada fames ac turpis egestas ' +
  'integer feugiat scelerisque varius vitae congue mauris rhoncus aenean vel nibh viverra tellus orci dapibus ultrices porta lacus faucibus'
).split(' ');

export function lorem(unit: 'words' | 'sentences' | 'paragraphs', count: number, startWithLorem: boolean): string {
  const word = () => LOREM[randomInt(LOREM.length)]!;
  const sentence = () => {
    const n = 8 + randomInt(10);
    const ws = Array.from({ length: n }, word);
    if (n > 10) ws[randomInt(3, n - 3)] += ',';
    return ws.join(' ').replace(/^./, (c) => c.toUpperCase()) + '.';
  };
  const paragraph = () => Array.from({ length: 4 + randomInt(4) }, sentence).join(' ');
  let out: string;
  if (unit === 'words') out = Array.from({ length: count }, word).join(' ');
  else if (unit === 'sentences') out = Array.from({ length: count }, sentence).join(' ');
  else out = Array.from({ length: count }, paragraph).join('\n\n');
  if (startWithLorem) {
    const opening = unit === 'words' ? 'lorem ipsum dolor sit amet' : 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.';
    const tail = unit === 'words' ? out.split(' ').slice(5).join(' ') : out.replace(/^[^.]*\./, '').trimStart();
    out = unit === 'words' ? [opening, tail].filter(Boolean).join(' ').split(' ').slice(0, count).join(' ') : `${opening} ${tail}`.trim();
  }
  return out;
}

export const loremIpsum = defineTool({
  name: 'lorem_ipsum',
  title: 'Placeholder text',
  category: 'text',
  description: 'Generate lorem ipsum placeholder text by words, sentences or paragraphs.',
  input: {
    unit: z.enum(['words', 'sentences', 'paragraphs']).default('paragraphs'),
    count: z.number().int().min(1).max(1000).default(3),
    start_with_lorem: z.boolean().default(true).describe('Begin with "Lorem ipsum dolor sit amet".'),
  },
  example: { unit: 'sentences', count: 2, start_with_lorem: true },
  run({ unit, count, start_with_lorem }) {
    const result = lorem(unit, count, start_with_lorem);
    return { text: result, data: { result } };
  },
});

export const TEXT_TOOLS = [textCase, textLines, textClean, textStatsTool, textExtract, textDiff, textFindReplace, textUnicodeStyle, markdownConvert, loremIpsum];
