import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, outputFile, readTextInput, textInput } from '../lib/io.js';
import { escapeRegex, findAll, replaceAll, splitBy } from '../lib/safe-regex.js';

// ---------------------------------------------------------------- regex_tool

export const REGEX_LIBRARY: Record<string, { pattern: string; flags: string; note: string }> = {
  email: { pattern: String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`, flags: 'g', note: 'Practical email match (not full RFC 5322).' },
  url: { pattern: String.raw`https?:\/\/[^\s/$.?#].[^\s]*`, flags: 'gi', note: 'http/https URLs.' },
  ipv4: { pattern: String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`, flags: 'g', note: 'IPv4 address with valid octets.' },
  ipv6: { pattern: String.raw`(?:[A-Fa-f0-9]{1,4}:){7}[A-Fa-f0-9]{1,4}|(?:[A-Fa-f0-9]{1,4}:){1,7}:|::(?:[A-Fa-f0-9]{1,4}:){0,6}[A-Fa-f0-9]{1,4}`, flags: 'g', note: 'Common IPv6 forms.' },
  uuid: { pattern: String.raw`\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b`, flags: 'gi', note: 'UUID versions 1–8.' },
  hex_color: { pattern: String.raw`#(?:[0-9a-fA-F]{3,4}){1,2}\b`, flags: 'g', note: '#rgb, #rgba, #rrggbb, #rrggbbaa.' },
  iso_date: { pattern: String.raw`\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b`, flags: 'g', note: 'YYYY-MM-DD.' },
  iso_datetime: { pattern: String.raw`\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b`, flags: 'g', note: 'ISO 8601 date-time.' },
  time_24h: { pattern: String.raw`\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b`, flags: 'g', note: 'HH:MM or HH:MM:SS.' },
  phone_e164: { pattern: String.raw`\+[1-9]\d{6,14}\b`, flags: 'g', note: 'E.164 phone numbers, e.g. +14155550132.' },
  slug: { pattern: String.raw`^[a-z0-9]+(?:-[a-z0-9]+)*$`, flags: '', note: 'URL slug.' },
  semver: { pattern: String.raw`\bv?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?\b`, flags: 'gi', note: 'Semantic version.' },
  credit_card: { pattern: String.raw`\b(?:\d[ -]?){13,19}\b`, flags: 'g', note: 'Card-number shaped digits (validate with the Luhn check separately).' },
  us_zip: { pattern: String.raw`\b\d{5}(?:-\d{4})?\b`, flags: 'g', note: 'US ZIP / ZIP+4.' },
  strong_password: { pattern: String.raw`^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^\w\s]).{12,}$`, flags: '', note: '12+ chars with lower, upper, digit and symbol.' },
  html_tag: { pattern: String.raw`<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>`, flags: 'g', note: 'Opening or closing HTML tag.' },
  hashtag: { pattern: String.raw`#[\p{L}\p{N}_]+`, flags: 'gu', note: 'Hashtags (Unicode letters).' },
  whitespace_runs: { pattern: String.raw`\s{2,}`, flags: 'g', note: 'Two or more whitespace characters.' },
};

export const regexTool = defineTool({
  name: 'regex_tool',
  title: 'Test and use regular expressions',
  category: 'dev',
  description:
    'Regular expressions (JavaScript syntax): test (list matches with groups and positions), replace, split, escape (make text safe to use in a pattern), or library (common ready-made patterns such as email, url, uuid, ipv4, iso_date, semver). Long-running patterns are stopped after 2 seconds.',
  input: {
    op: z.enum(['test', 'replace', 'split', 'escape', 'library']),
    pattern: z.string().optional().describe('The regex pattern without slashes, or a library name (e.g. "email").'),
    flags: z.string().default('g').describe('Regex flags, e.g. "gi", "gm", "gu".'),
    ...textInput,
    replacement: z.string().optional().describe('replace: replacement text ($1, $<name>, $& work).'),
    max_matches: z.number().int().min(1).max(10000).default(100),
    ...outputFile,
  },
  example: { op: 'test', pattern: String.raw`(\w+)@(\w+)\.com`, flags: 'g', text: 'a@b.com, c@d.com', max_matches: 100, overwrite: false },
  run(args) {
    if (args.op === 'library') {
      const entries = Object.entries(REGEX_LIBRARY).filter(([k]) => !args.pattern || k.includes(args.pattern.toLowerCase()));
      const lines = entries.map(([k, v]) => `${k}: /${v.pattern}/${v.flags}\n  ${v.note}`);
      return { text: lines.join('\n') || `No library pattern matches "${args.pattern}".`, data: Object.fromEntries(entries) };
    }
    if (args.op === 'escape') {
      const out = escapeRegex(readTextInput(args));
      return { text: out, data: { result: out } };
    }
    if (!args.pattern) throw new Error(`${args.op} needs \`pattern\`.`);
    const lib = REGEX_LIBRARY[args.pattern];
    const pattern = lib ? lib.pattern : args.pattern;
    const flags = lib ? lib.flags || args.flags : args.flags;
    const input = readTextInput(args);
    switch (args.op) {
      case 'test': {
        const matches = findAll(pattern, flags, input, args.max_matches);
        if (matches.length === 0) return { text: `No matches for /${pattern}/${flags}.`, data: { count: 0, matches } };
        const lines = matches.map((m, i) => {
          const g = m.groups.length ? `  groups: ${m.groups.map((x, j) => `$${j + 1}=${JSON.stringify(x)}`).join(' ')}` : '';
          const named = m.named ? `  named: ${Object.entries(m.named).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}` : '';
          return `${i + 1}. ${JSON.stringify(m.match)} at ${m.index}${g}${named}`;
        });
        const capped = matches.length >= args.max_matches ? ` (stopped at max_matches=${args.max_matches})` : '';
        return { text: `${matches.length} match(es)${capped} for /${pattern}/${flags}:\n${lines.join('\n')}`, data: { count: matches.length, matches } };
      }
      case 'replace': {
        if (args.replacement === undefined) throw new Error('replace needs `replacement`.');
        const { output, count } = replaceAll(pattern, flags, input, args.replacement);
        return deliver(output, args, `${count} replacement(s).`);
      }
      case 'split': {
        const parts = splitBy(pattern, flags.replace('g', ''), input);
        return deliver(parts.map((p, i) => `${i + 1}: ${JSON.stringify(p)}`).join('\n'), args, `${parts.length} part(s).`);
      }
    }
  },
});

// ---------------------------------------------------------------- url_tool

const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|twclid|ttclid|li_fat_id|_hsenc|_hsmi|mkt_tok|oly_anon_id|oly_enc_id|vero_id|ref_src|ref_url|s_cid|spm|si)$/i;

export function parseGithubUrl(input: string) {
  const u = new URL(input.replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, ''));
  if (u.hostname === 'raw.githubusercontent.com') {
    const [owner, repo, ref, ...path] = u.pathname.split('/').filter(Boolean);
    return { owner, repo, ref, path: path.join('/'), kind: 'raw' };
  }
  if (!/(^|\.)github\.com$/.test(u.hostname)) throw new Error('Not a GitHub URL.');
  const [owner, repo, kind, ...rest] = u.pathname.split('/').filter(Boolean);
  const info: Record<string, string | undefined> = { owner, repo, kind: kind ?? 'repo' };
  if (kind === 'blob' || kind === 'tree') {
    info.ref = rest[0];
    info.path = rest.slice(1).join('/');
  } else if (kind === 'pull' || kind === 'issues') info.number = rest[0];
  else if (kind === 'commit') info.sha = rest[0];
  else if (kind === 'releases' && rest[0] === 'tag') info.tag = rest[1];
  if (info.owner && info.repo) {
    info.clone_https = `https://github.com/${owner}/${repo}.git`;
    info.clone_ssh = `git@github.com:${owner}/${repo}.git`;
    if (kind === 'blob' && info.ref) info.raw = `https://raw.githubusercontent.com/${owner}/${repo}/${info.ref}/${info.path}`;
  }
  return info;
}

export const urlTool = defineTool({
  name: 'url_tool',
  title: 'Parse, clean and build URLs',
  category: 'dev',
  description:
    'URL helpers: parse (all parts and query parameters), clean (remove tracking parameters like utm_*, fbclid, gclid), build_query (object → query string), parse_query (query string → object), add_utm (campaign tags), github (owner, repo, branch, path, raw and clone URLs from a GitHub link).',
  input: {
    op: z.enum(['parse', 'clean', 'build_query', 'parse_query', 'add_utm', 'github']),
    url: z.string().optional().describe('The URL (or query string for parse_query).'),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))])).optional().describe('build_query: parameters. add_utm: source, medium, campaign, term, content.'),
    keep: z.array(z.string()).default([]).describe('clean: parameter names to keep even if they look like tracking.'),
  },
  example: { op: 'clean', url: 'https://example.com/page?id=7&utm_source=x&fbclid=abc', keep: [] },
  run(args) {
    const need = () => {
      if (!args.url) throw new Error(`${args.op} needs \`url\`.`);
      return args.url;
    };
    switch (args.op) {
      case 'parse': {
        const u = new URL(need());
        const query: Record<string, string | string[]> = {};
        for (const k of new Set(u.searchParams.keys())) {
          const all = u.searchParams.getAll(k);
          query[k] = all.length > 1 ? all : all[0]!;
        }
        const parts = { protocol: u.protocol.replace(':', ''), username: u.username, password: u.password ? '(set)' : '', hostname: u.hostname, port: u.port, origin: u.origin, path: u.pathname, query, fragment: u.hash.replace('#', '') };
        const lines = Object.entries(parts)
          .filter(([, v]) => (typeof v === 'string' ? v !== '' : Object.keys(v).length > 0))
          .map(([k, v]) => (typeof v === 'string' ? `${k}: ${decodeURIComponent(v)}` : `${k}:\n${Object.entries(v).map(([qk, qv]) => `  ${qk} = ${JSON.stringify(qv)}`).join('\n')}`));
        return { text: lines.join('\n'), data: parts };
      }
      case 'clean': {
        const u = new URL(need());
        const removed: string[] = [];
        for (const k of [...u.searchParams.keys()]) {
          if (TRACKING.test(k) && !args.keep.includes(k)) {
            removed.push(k);
            u.searchParams.delete(k);
          }
        }
        const out = u.toString().replace(/\?$/, '');
        return { text: `${out}\n${removed.length ? `Removed: ${[...new Set(removed)].join(', ')}` : 'No tracking parameters found.'}`, data: { url: out, removed } };
      }
      case 'build_query': {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(args.params ?? {})) for (const x of Array.isArray(v) ? v : [v]) sp.append(k, String(x));
        const qs = sp.toString();
        const out = args.url ? `${args.url}${args.url.includes('?') ? '&' : '?'}${qs}` : qs;
        return { text: out, data: { result: out } };
      }
      case 'parse_query': {
        const raw = need();
        const sp = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1).split('#')[0] : raw.replace(/^\?/, ''));
        const out: Record<string, string | string[]> = {};
        for (const k of new Set(sp.keys())) {
          const all = sp.getAll(k);
          out[k] = all.length > 1 ? all : all[0]!;
        }
        return { text: JSON.stringify(out, null, 2), data: out };
      }
      case 'add_utm': {
        const u = new URL(need());
        const p = args.params ?? {};
        for (const key of ['source', 'medium', 'campaign', 'term', 'content', 'id']) {
          const v = p[key] ?? p[`utm_${key}`];
          if (v !== undefined) u.searchParams.set(`utm_${key}`, String(v));
        }
        if (!u.searchParams.has('utm_source')) throw new Error('add_utm needs at least params.source.');
        return { text: u.toString(), data: { result: u.toString() } };
      }
      case 'github': {
        const info = parseGithubUrl(need());
        return { text: Object.entries(info).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join('\n'), data: info };
      }
    }
  },
});

// ---------------------------------------------------------------- http_snippet

interface HttpRequestSpec {
  method: string;
  url: string;
  headers: [string, string][];
  body?: string;
  auth?: string;
  form?: [string, string][];
  insecure?: boolean;
}

/** Split a shell command line into words, handling quotes, escapes and line continuations. */
export function shellWords(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  const s = cmd.replace(/\\\r?\n/g, ' ');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && /["\\$`]/.test(s[i + 1] ?? '')) cur += s[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === '$' && s[i + 1] === "'") {
      // $'...' ANSI-C quoting: support \n, \t, \', \\
      let j = i + 2;
      while (j < s.length && s[j] !== "'") {
        if (s[j] === '\\') {
          const n = s[++j];
          cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n;
        } else cur += s[j];
        j++;
      }
      i = j;
      has = true;
    } else if (c === '\\') cur += s[++i] ?? '';
    else if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
    } else cur += c;
  }
  if (quote) throw new Error('Unclosed quote in the command.');
  if (cur || has) out.push(cur);
  return out;
}

export function parseCurl(cmd: string): HttpRequestSpec {
  const words = shellWords(cmd.trim());
  if (words[0] !== 'curl') throw new Error('The command must start with "curl".');
  const spec: HttpRequestSpec = { method: '', url: '', headers: [] };
  const data: string[] = [];
  let get = false;
  for (let i = 1; i < words.length; i++) {
    let w = words[i]!;
    let val: string | undefined;
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(w);
    if (eq) [w, val] = [eq[1]!, eq[2]!];
    const next = () => val ?? words[++i] ?? '';
    // Combined short flags such as -sSL or -XPOST
    if (/^-[A-Za-z]{2,}$/.test(w) && !['-X', '-H', '-d', '-u', '-F', '-A', '-b', '-e'].includes(w.slice(0, 2))) continue;
    if (/^-[XHduFAbe].+/.test(w)) {
      val = w.slice(2);
      w = w.slice(0, 2);
    }
    switch (w) {
      case '-X':
      case '--request':
        spec.method = next().toUpperCase();
        break;
      case '-H':
      case '--header': {
        const h = next();
        const idx = h.indexOf(':');
        if (idx > 0) spec.headers.push([h.slice(0, idx).trim(), h.slice(idx + 1).trim()]);
        break;
      }
      case '-d':
      case '--data':
      case '--data-raw':
      case '--data-binary':
      case '--data-ascii':
        data.push(next());
        break;
      case '--data-urlencode': {
        const v = next();
        const idx = v.indexOf('=');
        data.push(idx >= 0 ? `${v.slice(0, idx)}=${encodeURIComponent(v.slice(idx + 1))}` : encodeURIComponent(v));
        break;
      }
      case '--json':
        data.push(next());
        if (!spec.headers.some(([k]) => k.toLowerCase() === 'content-type')) spec.headers.push(['Content-Type', 'application/json']);
        if (!spec.headers.some(([k]) => k.toLowerCase() === 'accept')) spec.headers.push(['Accept', 'application/json']);
        break;
      case '-F':
      case '--form': {
        const v = next();
        const idx = v.indexOf('=');
        (spec.form ??= []).push([v.slice(0, idx), v.slice(idx + 1)]);
        break;
      }
      case '-u':
      case '--user':
        spec.auth = next();
        break;
      case '-A':
      case '--user-agent':
        spec.headers.push(['User-Agent', next()]);
        break;
      case '-b':
      case '--cookie':
        spec.headers.push(['Cookie', next()]);
        break;
      case '-e':
      case '--referer':
        spec.headers.push(['Referer', next()]);
        break;
      case '-G':
      case '--get':
        get = true;
        break;
      case '-k':
      case '--insecure':
        spec.insecure = true;
        break;
      case '--url':
        spec.url = next();
        break;
      case '-o':
      case '--output':
      case '-m':
      case '--max-time':
      case '--connect-timeout':
      case '-w':
      case '--write-out':
      case '-x':
      case '--proxy':
      case '--retry':
        next();
        break;
      default:
        if (!w.startsWith('-') && !spec.url) spec.url = w;
    }
  }
  if (!spec.url) throw new Error('No URL found in the curl command.');
  if (!/^[a-z]+:\/\//i.test(spec.url)) spec.url = `http://${spec.url}`;
  if (data.length) {
    if (get) {
      spec.url += (spec.url.includes('?') ? '&' : '?') + data.join('&');
    } else {
      spec.body = data.join('&');
      if (!spec.headers.some(([k]) => k.toLowerCase() === 'content-type')) spec.headers.push(['Content-Type', 'application/x-www-form-urlencoded']);
    }
  }
  spec.method ||= spec.body !== undefined || spec.form ? 'POST' : 'GET';
  return spec;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const js = (v: unknown) => JSON.stringify(v);
const py = (s: string) => JSON.stringify(s);

function bodyIsJson(spec: HttpRequestSpec): unknown | undefined {
  if (spec.body === undefined) return undefined;
  try {
    const v = JSON.parse(spec.body);
    return typeof v === 'object' && v !== null ? v : undefined;
  } catch {
    return undefined;
  }
}

export function generateSnippet(spec: HttpRequestSpec, target: string): string {
  const headers = [...spec.headers];
  if (spec.auth) headers.push(['Authorization', `Basic ${Buffer.from(spec.auth).toString('base64')}`]);
  const hObj = Object.fromEntries(headers);
  const jsonBody = bodyIsJson(spec);
  switch (target) {
    case 'curl': {
      const parts = [`curl -X ${spec.method} ${q(spec.url)}`];
      for (const [k, v] of spec.headers) parts.push(`-H ${q(`${k}: ${v}`)}`);
      if (spec.auth) parts.push(`-u ${q(spec.auth)}`);
      if (spec.body !== undefined) parts.push(`--data-raw ${q(spec.body)}`);
      for (const [k, v] of spec.form ?? []) parts.push(`-F ${q(`${k}=${v}`)}`);
      return parts.join(' \\\n  ');
    }
    case 'fetch': {
      const opts: string[] = [`  method: ${js(spec.method)},`];
      if (headers.length) opts.push(`  headers: ${JSON.stringify(hObj, null, 2).replace(/\n/g, '\n  ')},`);
      if (spec.form) {
        const lines = ['const form = new FormData();', ...spec.form.map(([k, v]) => (v.startsWith('@') ? `form.append(${js(k)}, await fs.openAsBlob(${js(v.slice(1))})); // import fs from 'node:fs'` : `form.append(${js(k)}, ${js(v)});`))];
        opts.push('  body: form,');
        return `${lines.join('\n')}\n\nconst res = await fetch(${js(spec.url)}, {\n${opts.join('\n')}\n});\nconsole.log(res.status, await res.text());`;
      }
      if (spec.body !== undefined) opts.push(jsonBody !== undefined ? `  body: JSON.stringify(${JSON.stringify(jsonBody, null, 2).replace(/\n/g, '\n  ')}),` : `  body: ${js(spec.body)},`);
      return `const res = await fetch(${js(spec.url)}, {\n${opts.join('\n')}\n});\nconsole.log(res.status, await res.text());`;
    }
    case 'axios': {
      const cfg: string[] = [`  method: ${js(spec.method.toLowerCase())},`, `  url: ${js(spec.url)},`];
      const h = { ...hObj };
      if (spec.auth) delete h.Authorization;
      if (Object.keys(h).length) cfg.push(`  headers: ${JSON.stringify(h, null, 2).replace(/\n/g, '\n  ')},`);
      if (spec.auth) {
        const [username, ...pw] = spec.auth.split(':');
        cfg.push(`  auth: { username: ${js(username)}, password: ${js(pw.join(':'))} },`);
      }
      if (spec.body !== undefined) cfg.push(`  data: ${jsonBody !== undefined ? JSON.stringify(jsonBody, null, 2).replace(/\n/g, '\n  ') : js(spec.body)},`);
      return `import axios from 'axios';\n\nconst res = await axios({\n${cfg.join('\n')}\n});\nconsole.log(res.status, res.data);`;
    }
    case 'python': {
      const lines = ['import requests', ''];
      const args = [py(spec.url)];
      const h = { ...hObj };
      if (spec.auth) delete h.Authorization;
      if (Object.keys(h).length) {
        lines.push(`headers = ${JSON.stringify(h, null, 4)}`);
        args.push('headers=headers');
      }
      if (spec.auth) {
        const [u, ...pw] = spec.auth.split(':');
        args.push(`auth=(${py(u!)}, ${py(pw.join(':'))})`);
      }
      if (jsonBody !== undefined) {
        lines.push(`payload = ${JSON.stringify(jsonBody, null, 4).replace(/\btrue\b/g, 'True').replace(/\bfalse\b/g, 'False').replace(/\bnull\b/g, 'None')}`);
        args.push('json=payload');
      } else if (spec.body !== undefined) args.push(`data=${py(spec.body)}`);
      if (spec.form) {
        const files = spec.form.filter(([, v]) => v.startsWith('@'));
        const fields = spec.form.filter(([, v]) => !v.startsWith('@'));
        if (fields.length) args.push(`data={${fields.map(([k, v]) => `${py(k)}: ${py(v)}`).join(', ')}}`);
        if (files.length) args.push(`files={${files.map(([k, v]) => `${py(k)}: open(${py(v.slice(1))}, "rb")`).join(', ')}}`);
      }
      if (spec.insecure) args.push('verify=False');
      lines.push(`response = requests.${spec.method.toLowerCase()}(${args.join(', ')})`, 'print(response.status_code, response.text)');
      return lines.join('\n');
    }
    case 'httpie': {
      const parts = ['http'];
      if (jsonBody === undefined && spec.body !== undefined) parts.push('--raw', q(spec.body));
      if (spec.form) parts.push('--form');
      if (spec.auth) parts.push('-a', q(spec.auth));
      parts.push(spec.method, q(spec.url));
      for (const [k, v] of spec.headers) if (!(jsonBody !== undefined && /^content-type$/i.test(k))) parts.push(q(`${k}:${v}`));
      if (jsonBody !== undefined) {
        if (Array.isArray(jsonBody)) parts.splice(1, 0, '--raw', q(spec.body!));
        else for (const [k, v] of Object.entries(jsonBody as object)) parts.push(typeof v === 'string' ? q(`${k}=${v}`) : q(`${k}:=${JSON.stringify(v)}`));
      }
      for (const [k, v] of spec.form ?? []) parts.push(q(`${k}${v.startsWith('@') ? '@' + v.slice(1) : '=' + v}`));
      return parts.join(' ');
    }
    case 'node_http': {
      return [
        `const res = await fetch(${js(spec.url)}, ${JSON.stringify({ method: spec.method, headers: hObj, ...(spec.body !== undefined ? { body: spec.body } : {}) }, null, 2)});`,
        'console.log(res.status, Object.fromEntries(res.headers), await res.text());',
      ].join('\n');
    }
  }
  throw new Error(`Unknown target ${target}.`);
}

export const httpSnippet = defineTool({
  name: 'http_snippet',
  title: 'Convert curl to code',
  category: 'dev',
  description:
    'Turn a curl command (or a method/url/headers/body description) into code: fetch, axios, python requests, httpie, or a clean curl command. Handy for converting "Copy as cURL" from browser devtools.',
  input: {
    curl: z.string().optional().describe('A curl command to convert.'),
    method: z.string().optional().describe('If no curl: HTTP method.'),
    url: z.string().optional().describe('If no curl: request URL.'),
    headers: z.record(z.string(), z.string()).optional().describe('If no curl: request headers.'),
    body: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe('If no curl: request body (objects are sent as JSON).'),
    targets: z.array(z.enum(['fetch', 'axios', 'python', 'httpie', 'curl'])).min(1).default(['fetch']),
  },
  example: { curl: `curl -X POST https://api.example.com/items -H 'Content-Type: application/json' -d '{"name":"x"}'`, targets: ['fetch', 'python'] },
  run(args) {
    let spec: HttpRequestSpec;
    if (args.curl) spec = parseCurl(args.curl);
    else {
      if (!args.url) throw new Error('Give `curl`, or `url` (with optional method, headers, body).');
      const headers = Object.entries(args.headers ?? {});
      let body: string | undefined;
      if (typeof args.body === 'string') body = args.body;
      else if (args.body !== undefined) {
        body = JSON.stringify(args.body);
        if (!headers.some(([k]) => k.toLowerCase() === 'content-type')) headers.push(['Content-Type', 'application/json']);
      }
      spec = { method: (args.method ?? (body ? 'POST' : 'GET')).toUpperCase(), url: args.url, headers, body };
    }
    const out = args.targets.map((t) => `--- ${t} ---\n${generateSnippet(spec, t)}`).join('\n\n');
    return { text: out, data: { request: spec } };
  },
});

// ---------------------------------------------------------------- http_request

export const httpRequest = defineTool({
  name: 'http_request',
  title: 'Send an HTTP request',
  category: 'dev',
  description:
    'Send an HTTP request from this machine and show the status, headers and body (like a mini Postman). It sends exactly the request described (media_download is the only other getmcp tool that uses the network).',
  input: {
    url: z.string().url(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
    headers: z.record(z.string(), z.string()).default({}),
    body: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe('Objects and arrays are sent as JSON.'),
    timeout_seconds: z.number().min(1).max(120).default(30),
    max_body_chars: z.number().int().min(0).max(1_000_000).default(20_000),
    follow_redirects: z.boolean().default(true),
    ...outputFile,
  },
  network: true,
  example: { url: 'https://example.com', method: 'HEAD', headers: {}, timeout_seconds: 5, max_body_chars: 100, follow_redirects: true, overwrite: false },
  async run(args) {
    const headers = new Headers(args.headers);
    let body: string | undefined;
    if (typeof args.body === 'string') body = args.body;
    else if (args.body !== undefined) {
      body = JSON.stringify(args.body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
    if (!headers.has('user-agent')) headers.set('user-agent', 'getmcp');
    const started = performance.now();
    let res: Response;
    try {
      res = await fetch(args.url, { method: args.method, headers, body, redirect: args.follow_redirects ? 'follow' : 'manual', signal: AbortSignal.timeout(args.timeout_seconds * 1000) });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const reason = e.name === 'TimeoutError' ? `timed out after ${args.timeout_seconds}s` : (e.cause?.code ?? e.cause?.message ?? e.message);
      throw new Error(`Request failed: ${reason}`);
    }
    const ms = Math.round(performance.now() - started);
    const text = args.method === 'HEAD' ? '' : await res.text();
    const headerLines = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`);
    let shown = text;
    if ((res.headers.get('content-type') ?? '').includes('json')) {
      try {
        shown = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* leave as is */
      }
    }
    const head = `${res.status} ${res.statusText} · ${ms} ms · ${Buffer.byteLength(text).toLocaleString('en-US')} bytes${res.redirected ? ` · redirected to ${res.url}` : ''}\n\n${headerLines.join('\n')}`;
    if (args.output_file) return deliver(text, args, head);
    const cut = shown.length > args.max_body_chars ? `${shown.slice(0, args.max_body_chars)}\n[Body cut at ${args.max_body_chars} characters. Use output_file for all of it.]` : shown;
    return { text: `${head}${cut ? `\n\n${cut}` : ''}`, data: { status: res.status, headers: Object.fromEntries(res.headers), body: text, ms } };
  },
});

// ---------------------------------------------------------------- jwt

function b64urlJson(part: string, what: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new Error(`The JWT ${what} is not valid Base64URL-encoded JSON.`);
  }
}

function describeTime(sec: unknown): string {
  if (typeof sec !== 'number') return String(sec);
  const d = new Date(sec * 1000);
  const diff = sec - Date.now() / 1000;
  const rel = Math.abs(diff) < 90 ? `${Math.round(Math.abs(diff))}s` : Math.abs(diff) < 5400 ? `${Math.round(Math.abs(diff) / 60)}m` : Math.abs(diff) < 172800 ? `${Math.round(Math.abs(diff) / 3600)}h` : `${Math.round(Math.abs(diff) / 86400)}d`;
  return `${sec} (${d.toISOString()}, ${diff >= 0 ? 'in ' + rel : rel + ' ago'})`;
}

export const jwtTool = defineTool({
  name: 'jwt',
  title: 'Decode, verify and sign JWTs',
  category: 'dev',
  description:
    'JSON Web Tokens: decode (header, claims, readable times, expiry status; no key needed), verify (signature with an HMAC secret or a PEM/JWK public key), sign (create a token with HS256/384/512, RS256, ES256, EdDSA and others).',
  input: {
    op: z.enum(['decode', 'verify', 'sign']),
    token: z.string().optional().describe('decode/verify: the JWT.'),
    secret: z.string().optional().describe('HMAC secret (HS* algorithms).'),
    key: z.string().optional().describe('PEM key or JWK JSON: public key to verify, private key to sign.'),
    payload: z.record(z.string(), z.unknown()).optional().describe('sign: the claims.'),
    algorithm: z.enum(['HS256', 'HS384', 'HS512', 'RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384', 'ES512', 'EdDSA']).default('HS256'),
    expires_in: z.string().optional().describe('sign: lifetime such as "15m", "2h", "7d".'),
    issuer: z.string().optional(),
    audience: z.string().optional(),
  },
  example: { op: 'decode', token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', algorithm: 'HS256' },
  async run(args) {
    const jose = await import('jose');
    const loadKey = async (forSigning: boolean) => {
      if (args.algorithm.startsWith('HS')) {
        if (!args.secret) throw new Error(`${args.algorithm} needs \`secret\`.`);
        return new TextEncoder().encode(args.secret);
      }
      if (!args.key) throw new Error(`${args.algorithm} needs \`key\` (PEM or JWK).`);
      const k = args.key.trim();
      if (k.startsWith('{')) return jose.importJWK(JSON.parse(k), args.algorithm);
      if (forSigning) return jose.importPKCS8(k, args.algorithm);
      return k.includes('BEGIN CERTIFICATE') ? jose.importX509(k, args.algorithm) : jose.importSPKI(k, args.algorithm);
    };
    if (args.op === 'sign') {
      let jwt = new jose.SignJWT(args.payload ?? {}).setProtectedHeader({ alg: args.algorithm, typ: 'JWT' });
      if (!(args.payload && 'iat' in args.payload)) jwt = jwt.setIssuedAt();
      if (args.expires_in) jwt = jwt.setExpirationTime(args.expires_in);
      if (args.issuer) jwt = jwt.setIssuer(args.issuer);
      if (args.audience) jwt = jwt.setAudience(args.audience);
      const token = await jwt.sign(await loadKey(true));
      return { text: token, data: { token } };
    }
    if (!args.token) throw new Error(`${args.op} needs \`token\`.`);
    const parts = args.token.trim().replace(/^Bearer\s+/i, '').split('.');
    if (parts.length !== 3) throw new Error(`A JWT has 3 dot-separated parts; this has ${parts.length}.`);
    const header = b64urlJson(parts[0]!, 'header');
    const payload = b64urlJson(parts[1]!, 'payload');
    const now = Date.now() / 1000;
    const status: string[] = [];
    if (typeof payload.exp === 'number') status.push(payload.exp < now ? 'EXPIRED' : 'not expired');
    if (typeof payload.nbf === 'number' && payload.nbf > now) status.push('not valid yet (nbf in the future)');
    const claims = Object.entries(payload).map(([k, v]) => `  ${k}: ${['exp', 'iat', 'nbf', 'auth_time'].includes(k) ? describeTime(v) : JSON.stringify(v)}`);
    let text = `Header: ${JSON.stringify(header)}\nClaims:\n${claims.join('\n')}${status.length ? `\nStatus: ${status.join(', ')}` : ''}`;
    let verified: boolean | undefined;
    if (args.op === 'verify') {
      try {
        await jose.jwtVerify(parts.join('.'), (await loadKey(false)) as Parameters<typeof jose.jwtVerify>[1], { algorithms: [String(header.alg)], issuer: args.issuer, audience: args.audience });
        verified = true;
        text += '\nSignature: VALID';
      } catch (err) {
        verified = false;
        text += `\nSignature: INVALID (${(err as Error).message})`;
      }
    } else text += '\nSignature: not checked (use op "verify" with a secret or key).';
    return { text, data: { header, payload, verified } };
  },
});

// ---------------------------------------------------------------- timestamp_convert

export function parseTimeInput(input: string | number): { date: Date; detected: string } {
  if (typeof input === 'number' || /^-?\d+(\.\d+)?$/.test(String(input).trim())) {
    const n = Number(input);
    const abs = Math.abs(n);
    if (abs < 1e11) return { date: new Date(n * 1000), detected: 'Unix seconds' };
    if (abs < 1e14) return { date: new Date(n), detected: 'Unix milliseconds' };
    if (abs < 1e17) return { date: new Date(n / 1000), detected: 'Unix microseconds' };
    return { date: new Date(n / 1e6), detected: 'Unix nanoseconds' };
  }
  const s = String(input).trim();
  if (s.toLowerCase() === 'now') return { date: new Date(), detected: 'now' };
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`Could not read "${s}" as a date or timestamp. Use ISO 8601 (2026-12-09T10:00:00Z) or a Unix timestamp.`);
  return { date: d, detected: /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? 'date string with time zone' : 'date string (no zone given; read as this machine\'s local time)' };
}

export function relativeTime(date: Date, now = new Date()): string {
  const diff = (date.getTime() - now.getTime()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31536000],
    ['month', 2592000],
    ['week', 604800],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ];
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, sec] of units) if (Math.abs(diff) >= sec || unit === 'second') return rtf.format(Math.round(diff / sec), unit);
  return '';
}

export const timestampConvert = defineTool({
  name: 'timestamp_convert',
  title: 'Convert timestamps',
  category: 'dev',
  description:
    'Convert a Unix timestamp (seconds, ms, µs or ns, detected automatically), an ISO 8601 date or "now" into every common form: ISO, UTC, local time in chosen time zones, Unix seconds/ms, RFC 2822, relative time and day of year.',
  input: {
    input: z.union([z.string(), z.number()]).default('now').describe('Timestamp, date string, or "now".'),
    timezones: z.array(z.string()).default([]).describe('IANA zones to show, e.g. ["America/New_York", "Asia/Kolkata"].'),
  },
  example: { input: 1765281600, timezones: ['UTC', 'Asia/Kolkata'] },
  run(args) {
    const { date, detected } = parseTimeInput(args.input);
    if (Number.isNaN(date.getTime())) throw new Error('That timestamp is out of range.');
    const fmt = (tz: string) => {
      try {
        return new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'full', timeStyle: 'long' }).format(date);
      } catch {
        throw new Error(`Unknown time zone "${tz}". Use IANA names like "Europe/London".`);
      }
    };
    const start = Date.UTC(date.getUTCFullYear(), 0, 0);
    const dayOfYear = Math.floor((date.getTime() - start) / 86400000);
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const rows: [string, string][] = [
      ['Detected input', detected],
      ['ISO 8601 (UTC)', date.toISOString()],
      ['Unix seconds', String(Math.floor(date.getTime() / 1000))],
      ['Unix milliseconds', String(date.getTime())],
      ['RFC 2822', date.toUTCString()],
      [`Local (${localTz})`, fmt(localTz)],
      ...args.timezones.map((tz) => [tz, fmt(tz)] as [string, string]),
      ['Relative', relativeTime(date)],
      ['Day of year', `${dayOfYear} · ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getUTCDay()]} (UTC)`],
    ];
    return { text: rows.map(([k, v]) => `${k}: ${v}`).join('\n'), data: Object.fromEntries(rows) };
  },
});

// ---------------------------------------------------------------- cron_explain

export const cronExplain = defineTool({
  name: 'cron_explain',
  title: 'Explain a cron schedule',
  category: 'dev',
  description: 'Explain a cron expression in plain English and list its next run times in a time zone. Supports 5-field and 6-field (with seconds) cron, plus @daily-style shortcuts.',
  input: {
    expression: z.string().describe('Cron expression, e.g. "*/15 9-17 * * 1-5" or "@daily".'),
    timezone: z.string().default('UTC').describe('IANA time zone for next runs.'),
    count: z.number().int().min(1).max(50).default(5).describe('How many upcoming runs to list.'),
  },
  example: { expression: '30 9 * * 1-5', timezone: 'UTC', count: 3 },
  async run(args) {
    const cronstrue = (await import('cronstrue')).default;
    const { CronExpressionParser } = await import('cron-parser');
    const aliases: Record<string, string> = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
    const expr = aliases[args.expression.trim().toLowerCase()] ?? args.expression.trim();
    let description: string;
    try {
      description = cronstrue.toString(expr, { use24HourTimeFormat: true, verbose: true });
    } catch (err) {
      throw new Error(`Invalid cron expression: ${String(err).replace(/^Error:\s*/, '')}`);
    }
    let it;
    try {
      it = CronExpressionParser.parse(expr, { tz: args.timezone });
    } catch (err) {
      throw new Error(`Invalid cron expression: ${(err as Error).message}`);
    }
    const runs: string[] = [];
    for (let i = 0; i < args.count; i++) {
      const d = it.next().toDate();
      runs.push(new Intl.DateTimeFormat('en-GB', { timeZone: args.timezone, weekday: 'short', year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: expr.split(/\s+/).length === 6 ? '2-digit' : undefined, timeZoneName: 'short' }).format(d));
    }
    return {
      text: `${expr}\n${description}\n\nNext ${args.count} run(s) (${args.timezone}):\n${runs.map((r) => `- ${r}`).join('\n')}`,
      data: { expression: expr, description, next: runs },
    };
  },
});

// ---------------------------------------------------------------- generate_id

const NANO_ALPHABET = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function uuidv7(): string {
  const ms = BigInt(Date.now());
  const b = randomBytes(16);
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function ulid(): string {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[randomInt(32)];
  return time + rand;
}

export function randomFromAlphabet(alphabet: string, size: number): string {
  const chars = [...alphabet];
  let out = '';
  for (let i = 0; i < size; i++) out += chars[randomInt(chars.length)];
  return out;
}

export const generateId = defineTool({
  name: 'generate_id',
  title: 'Generate UUIDs and other IDs',
  category: 'dev',
  description: 'Generate unique IDs: uuid (v4), uuid_v7 (time-ordered), ulid, nanoid (custom size/alphabet), object_id (MongoDB style), or short random strings. Uses a cryptographically secure random source.',
  input: {
    type: z.enum(['uuid', 'uuid_v7', 'ulid', 'nanoid', 'object_id', 'random_string']).default('uuid'),
    count: z.number().int().min(1).max(1000).default(1),
    size: z.number().int().min(4).max(256).default(21).describe('nanoid/random_string length.'),
    alphabet: z.string().optional().describe('nanoid/random_string characters (default URL-safe for nanoid, letters+digits for random_string).'),
    uppercase: z.boolean().default(false).describe('uuid: upper-case hex.'),
  },
  example: { type: 'uuid', count: 2, size: 21, uppercase: false },
  run(args) {
    const one = (): string => {
      switch (args.type) {
        case 'uuid':
          return args.uppercase ? randomUUID().toUpperCase() : randomUUID();
        case 'uuid_v7':
          return args.uppercase ? uuidv7().toUpperCase() : uuidv7();
        case 'ulid':
          return ulid();
        case 'nanoid':
          return randomFromAlphabet(args.alphabet ?? NANO_ALPHABET, args.size);
        case 'object_id':
          return Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex');
        case 'random_string':
          return randomFromAlphabet(args.alphabet ?? 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', args.size);
      }
    };
    const ids = Array.from({ length: args.count }, one);
    return { text: ids.join('\n'), data: { ids } };
  },
});

export const WEB_TOOLS = [regexTool, urlTool, httpSnippet, httpRequest, jwtTool, timestampConvert, cronExplain, generateId];
