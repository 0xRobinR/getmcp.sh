import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, outputFile, readTextInput, resolveInputPath, textInput } from '../lib/io.js';
import { base32Decode, base32Encode } from '../lib/base32.js';

// ---------------------------------------------------------------- encode_decode

const FORMATS = [
  'base64',
  'base64url',
  'base32',
  'url',
  'url_full',
  'hex',
  'binary',
  'octal',
  'decimal',
  'html_entities',
  'unicode_escape',
  'code_points',
  'json_string',
  'rot13',
  'morse',
] as const;
type Format = (typeof FORMATS)[number];

const HTML_ENCODE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const HTML_NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™', hellip: '…',
  mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', euro: '€', pound: '£', yen: '¥', cent: '¢',
  deg: '°', times: '×', divide: '÷', para: '¶', sect: '§', middot: '·', bull: '•', laquo: '«', raquo: '»',
};

const MORSE: Record<string, string> = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--',
  N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
  '0': '-----', '1': '.----', '2': '..---', '3': '...--', '4': '....-', '5': '.....', '6': '-....', '7': '--...', '8': '---..', '9': '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', "'": '.----.', '!': '-.-.--', '/': '-..-.', '(': '-.--.', ')': '-.--.-', '&': '.-...',
  ':': '---...', ';': '-.-.-.', '=': '-...-', '+': '.-.-.', '-': '-....-', _: '..--.-', '"': '.-..-.', $: '...-..-', '@': '.--.-.',
};
const MORSE_REV = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]));

const rot13 = (s: string) => s.replace(/[a-z]/gi, (c) => String.fromCharCode(((c.charCodeAt(0) - (c <= 'Z' ? 65 : 97) + 13) % 26) + (c <= 'Z' ? 65 : 97)));

function bytesToBase(text: string, base: 2 | 8 | 10, width: number): string {
  return [...Buffer.from(text, 'utf8')].map((b) => b.toString(base).padStart(width, '0')).join(' ');
}
function baseToBytes(text: string, base: 2 | 8 | 10): string {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  const bytes = parts.map((p) => {
    const n = parseInt(p, base);
    if (!Number.isInteger(n) || n < 0 || n > 255 || !new RegExp(base === 2 ? '^[01]+$' : base === 8 ? '^[0-7]+$' : '^\\d+$').test(p)) {
      throw new Error(`"${p}" is not a valid base-${base} byte.`);
    }
    return n;
  });
  return Buffer.from(bytes).toString('utf8');
}

export function encode(text: string, format: Format): string {
  switch (format) {
    case 'base64':
      return Buffer.from(text, 'utf8').toString('base64');
    case 'base64url':
      return Buffer.from(text, 'utf8').toString('base64url');
    case 'base32':
      return base32Encode(Buffer.from(text, 'utf8'));
    case 'url':
      return encodeURIComponent(text);
    case 'url_full':
      return encodeURI(text);
    case 'hex':
      return Buffer.from(text, 'utf8').toString('hex');
    case 'binary':
      return bytesToBase(text, 2, 8);
    case 'octal':
      return bytesToBase(text, 8, 3);
    case 'decimal':
      return bytesToBase(text, 10, 0);
    case 'html_entities':
      return text.replace(/[&<>"']/g, (c) => HTML_ENCODE[c]!).replace(/[^\x00-\x7f]/gu, (c) => `&#${c.codePointAt(0)};`);
    case 'unicode_escape':
      return [...text]
        .map((c) => {
          const cp = c.codePointAt(0)!;
          if (cp >= 0x20 && cp < 0x7f) return c;
          return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
        })
        .join('');
    case 'code_points':
      return [...text].map((c) => 'U+' + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')).join(' ');
    case 'json_string':
      return JSON.stringify(text);
    case 'rot13':
      return rot13(text);
    case 'morse':
      return text
        .toUpperCase()
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => [...w].map((c) => MORSE[c] ?? '').filter(Boolean).join(' '))
        .join(' / ');
  }
}

export function decode(text: string, format: Format): string {
  switch (format) {
    case 'base64':
    case 'base64url': {
      const clean = text.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(clean)) throw new Error('Input is not valid Base64.');
      return Buffer.from(clean, format).toString('utf8');
    }
    case 'base32':
      return base32Decode(text).toString('utf8');
    case 'url':
    case 'url_full':
      try {
        return decodeURIComponent(text.replace(/\+/g, ' '));
      } catch {
        throw new Error('Input contains an invalid percent-encoding sequence.');
      }
    case 'hex': {
      const clean = text.replace(/\s+|^0x|\\x/gi, '');
      if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) throw new Error('Input is not valid hex.');
      return Buffer.from(clean, 'hex').toString('utf8');
    }
    case 'binary':
      return baseToBytes(text, 2);
    case 'octal':
      return baseToBytes(text, 8);
    case 'decimal':
      return baseToBytes(text, 10);
    case 'html_entities':
      return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body: string) => {
        if (body[0] === '#') {
          const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
          return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        return HTML_NAMED[body.toLowerCase()] ?? m;
      });
    case 'unicode_escape':
      return text
        .replace(/\\u\{([0-9a-f]+)\}/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
        .replace(/\\x([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    case 'code_points':
      return (text.match(/(?:U\+|0x)?[0-9a-f]{1,6}/gi) ?? []).map((p) => String.fromCodePoint(parseInt(p.replace(/^(U\+|0x)/i, ''), 16))).join('');
    case 'json_string': {
      const t = text.trim();
      try {
        const v = JSON.parse(t.startsWith('"') ? t : `"${t}"`);
        if (typeof v !== 'string') throw new Error();
        return v;
      } catch {
        throw new Error('Input is not a valid JSON string.');
      }
    }
    case 'rot13':
      return rot13(text);
    case 'morse':
      return text
        .trim()
        .split(/\s*\/\s*|\s{3,}/)
        .map((w) => w.split(/\s+/).map((code) => MORSE_REV[code] ?? '?').join(''))
        .join(' ');
  }
}

export const encodeDecode = defineTool({
  name: 'encode_decode',
  title: 'Encode or decode text',
  category: 'dev',
  description:
    'Encode or decode text: base64, base64url, base32, url (component), url_full, hex, binary, octal, decimal (byte values), html_entities, unicode_escape (\\uXXXX), code_points (U+XXXX), json_string, rot13, morse.',
  input: {
    ...textInput,
    format: z.enum(FORMATS).describe('Encoding format.'),
    direction: z.enum(['encode', 'decode']).describe('Whether to encode or decode.'),
    ...outputFile,
  },
  example: { text: 'hello world', format: 'base64', direction: 'encode', overwrite: false },
  run(args) {
    const text = readTextInput(args);
    return deliver(args.direction === 'encode' ? encode(text, args.format) : decode(text, args.format), args);
  },
});

// ---------------------------------------------------------------- hash

const ALGORITHMS = ['md5', 'sha1', 'sha256', 'sha384', 'sha512', 'sha3-256', 'sha3-512'] as const;

export const hash = defineTool({
  name: 'hash',
  title: 'Hash text or a file',
  category: 'dev',
  description:
    'Compute an MD5, SHA-1, SHA-256, SHA-384, SHA-512 or SHA3 hash (or HMAC with a key) of text or of a local file. Optionally compare against an expected hash to verify a download.',
  input: {
    text: z.string().optional().describe('Text to hash (UTF-8).'),
    file: z.string().optional().describe('Absolute path of a local file to hash.'),
    algorithm: z.enum(ALGORITHMS).default('sha256').describe('Hash algorithm.'),
    hmac_key: z.string().optional().describe('If set, compute an HMAC with this key instead of a plain hash.'),
    encoding: z.enum(['hex', 'base64']).default('hex').describe('Output encoding.'),
    expected: z.string().optional().describe('A hash to compare against; the result says whether it matches.'),
  },
  example: { text: 'hello', algorithm: 'sha256', encoding: 'hex' },
  async run({ text, file, algorithm, hmac_key, encoding, expected }) {
    if ((text === undefined) === (file === undefined)) throw new Error('Give exactly one of `text` or `file`.');
    const h = hmac_key !== undefined ? createHmac(algorithm, hmac_key) : createHash(algorithm);
    let source: string;
    if (file !== undefined) {
      const path = resolveInputPath(file);
      await new Promise<void>((resolve, reject) => {
        createReadStream(path)
          .on('data', (chunk) => h.update(chunk))
          .on('end', resolve)
          .on('error', reject);
      });
      source = path;
    } else {
      h.update(text!, 'utf8');
      source = 'text';
    }
    const digest = h.digest(encoding);
    const kind = hmac_key !== undefined ? `HMAC-${algorithm.toUpperCase()}` : algorithm.toUpperCase();
    let line = `${kind} (${source}): ${digest}`;
    let matches: boolean | undefined;
    if (expected !== undefined) {
      const norm = (s: string) => (encoding === 'hex' ? s.trim().toLowerCase() : s.trim());
      matches = norm(expected) === norm(digest);
      line += matches ? '\nMatches the expected hash.' : `\nDOES NOT match the expected hash (${expected.trim()}).`;
    }
    return { text: line, data: { digest, algorithm, hmac: hmac_key !== undefined, encoding, source, matches } };
  },
});
