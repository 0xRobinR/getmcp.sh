import { STATUS_CODES } from 'node:http';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { deliver, outputFile, readTextInput, textInput } from '../lib/io.js';
import { parseData } from './dev-format.js';
import { convertCase } from './text.js';

// ---------------------------------------------------------------- network_calc

export function ipv4ToInt(ip: string): number {
  const parts = ip.trim().split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) throw new Error(`"${ip}" is not a valid IPv4 address.`);
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}
export const intToIpv4 = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

export function parseCidr(cidr: string): { base: number; prefix: number } {
  const [ip, p = '32'] = cidr.trim().split('/');
  const prefix = Number(p);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) throw new Error(`"/${p}" is not a valid IPv4 prefix (0–32).`);
  return { base: ipv4ToInt(ip!), prefix };
}

export function subnetInfo(cidr: string) {
  const { base, prefix } = parseCidr(cidr);
  const size = 2 ** (32 - prefix);
  const network = Math.floor(base / size) * size;
  const broadcast = network + size - 1;
  const mask = 2 ** 32 - size;
  const hosts = prefix >= 31 ? size : size - 2;
  const first = prefix >= 31 ? network : network + 1;
  const last = prefix >= 31 ? broadcast : broadcast - 1;
  const firstOctet = Math.floor(network / 2 ** 24);
  const isPrivate = firstOctet === 10 || (firstOctet === 172 && Math.floor(network / 2 ** 16) % 256 >= 16 && Math.floor(network / 2 ** 16) % 256 <= 31) || (firstOctet === 192 && Math.floor(network / 2 ** 16) % 256 === 168);
  return {
    cidr: `${intToIpv4(network)}/${prefix}`,
    network: intToIpv4(network),
    broadcast: intToIpv4(broadcast),
    netmask: intToIpv4(mask),
    wildcard: intToIpv4(size - 1),
    first_host: intToIpv4(first),
    last_host: intToIpv4(last),
    usable_hosts: hosts,
    total_addresses: size,
    type: isPrivate ? 'private (RFC 1918)' : firstOctet === 127 ? 'loopback' : firstOctet === 169 && Math.floor(network / 2 ** 16) % 256 === 254 ? 'link-local' : firstOctet >= 224 && firstOctet <= 239 ? 'multicast' : firstOctet === 100 && Math.floor(network / 2 ** 16) % 256 >= 64 && Math.floor(network / 2 ** 16) % 256 <= 127 ? 'carrier-grade NAT' : 'public',
  };
}

export function rangeToCidrs(start: number, end: number): string[] {
  if (end < start) throw new Error('The range end is before its start.');
  const out: string[] = [];
  let cur = start;
  while (cur <= end) {
    let size = 1;
    while (cur % (size * 2) === 0 && cur + size * 2 - 1 <= end && size < 2 ** 32) size *= 2;
    out.push(`${intToIpv4(cur)}/${32 - Math.log2(size)}`);
    cur += size;
  }
  return out;
}

export function expandIpv6(ip: string): bigint {
  let s = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = ipv4ToInt(v4[1]!);
    s = s.slice(0, -v4[1]!.length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) throw new Error(`"${ip}" is not a valid IPv6 address.`);
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && head.length !== 8) || missing < 0) throw new Error(`"${ip}" is not a valid IPv6 address.`);
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) throw new Error(`"${ip}" is not a valid IPv6 address.`);
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

export function formatIpv6(n: bigint, compress = true): string {
  const groups = Array.from({ length: 8 }, (_, i) => Number((n >> BigInt(16 * (7 - i))) & 0xffffn).toString(16));
  if (!compress) return groups.map((g) => g.padStart(4, '0')).join(':');
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen && j - i > 1) [bestStart, bestLen] = [i, j - i];
    i = j;
  }
  if (bestStart === -1) return groups.join(':');
  return `${groups.slice(0, bestStart).join(':')}::${groups.slice(bestStart + bestLen).join(':')}`;
}

export const networkCalc = defineTool({
  name: 'network_calc',
  title: 'IP and subnet calculator',
  category: 'dev',
  description:
    'IP networking: subnet (CIDR → network, broadcast, mask, host range, host count), split (divide a CIDR into smaller subnets), range_to_cidr (start/end IPs → CIDR blocks), contains (is an IP inside a CIDR), ipv6 (expand/compress, network for a prefix), convert (IPv4 ↔ integer, hex, binary).',
  input: {
    op: z.enum(['subnet', 'split', 'range_to_cidr', 'contains', 'ipv6', 'convert']),
    cidr: z.string().optional().describe('e.g. "192.168.1.0/24" (or an IPv6 address/prefix for ipv6).'),
    ip: z.string().optional().describe('contains/convert: an IP address (convert also accepts an integer).'),
    start: z.string().optional().describe('range_to_cidr: first IP.'),
    end: z.string().optional().describe('range_to_cidr: last IP.'),
    new_prefix: z.number().int().min(0).max(32).optional().describe('split: prefix length of the smaller subnets.'),
    count: z.number().int().min(2).max(65536).optional().describe('split: number of subnets wanted (rounded up to a power of two).'),
  },
  example: { op: 'subnet', cidr: '192.168.10.37/26' },
  run(args) {
    const need = (k: 'cidr' | 'ip' | 'start' | 'end') => {
      const v = args[k];
      if (!v) throw new Error(`${args.op} needs \`${k}\`.`);
      return v;
    };
    switch (args.op) {
      case 'subnet': {
        const info = subnetInfo(need('cidr'));
        return { text: Object.entries(info).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${typeof v === 'number' ? v.toLocaleString('en-US') : v}`).join('\n'), data: info };
      }
      case 'split': {
        const { base, prefix } = parseCidr(need('cidr'));
        const np = args.new_prefix ?? (args.count ? prefix + Math.ceil(Math.log2(args.count)) : undefined);
        if (np === undefined) throw new Error('split needs `new_prefix` or `count`.');
        if (np < prefix || np > 32) throw new Error(`The new prefix /${np} must be between /${prefix} and /32.`);
        const n = 2 ** (np - prefix);
        if (n > 4096) throw new Error(`That makes ${n.toLocaleString('en-US')} subnets; ask for at most 4,096.`);
        const size = 2 ** (32 - np);
        const network = Math.floor(base / 2 ** (32 - prefix)) * 2 ** (32 - prefix);
        const subnets = Array.from({ length: n }, (_, i) => subnetInfo(`${intToIpv4(network + i * size)}/${np}`));
        const lines = subnets.map((s) => `${s.cidr.padEnd(18)} hosts ${s.first_host} – ${s.last_host} (${s.usable_hosts.toLocaleString('en-US')})`);
        return { text: `${n} subnets of /${np}:\n${lines.join('\n')}`, data: { subnets } };
      }
      case 'range_to_cidr': {
        const cidrs = rangeToCidrs(ipv4ToInt(need('start')), ipv4ToInt(need('end')));
        return { text: cidrs.join('\n'), data: { cidrs } };
      }
      case 'contains': {
        const { base, prefix } = parseCidr(need('cidr'));
        const size = 2 ** (32 - prefix);
        const ipn = ipv4ToInt(need('ip'));
        const inside = Math.floor(ipn / size) === Math.floor(base / size);
        return { text: `${args.ip} is ${inside ? '' : 'NOT '}inside ${subnetInfo(args.cidr!).cidr}.`, data: { inside } };
      }
      case 'ipv6': {
        const [addr, p] = need('cidr').split('/');
        const n = expandIpv6(addr!);
        const rows: [string, string][] = [
          ['compressed', formatIpv6(n)],
          ['expanded', formatIpv6(n, false)],
        ];
        if (p !== undefined) {
          const prefix = Number(p);
          if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) throw new Error('IPv6 prefix must be 0–128.');
          const hostBits = BigInt(128 - prefix);
          const net = (n >> hostBits) << hostBits;
          const last = net | ((1n << hostBits) - 1n);
          rows.push(['network', `${formatIpv6(net)}/${prefix}`], ['first', formatIpv6(net)], ['last', formatIpv6(last)], ['addresses', `2^${128 - prefix} (${(1n << hostBits).toLocaleString('en-US')})`]);
        }
        return { text: rows.map(([k, v]) => `${k}: ${v}`).join('\n'), data: Object.fromEntries(rows) };
      }
      case 'convert': {
        const raw = need('ip').trim();
        const n = /^\d+$/.test(raw) ? Number(raw) : /^0x[0-9a-f]+$/i.test(raw) ? parseInt(raw, 16) : ipv4ToInt(raw);
        if (n < 0 || n > 2 ** 32 - 1) throw new Error('That number is outside the IPv4 range.');
        const rows = {
          dotted: intToIpv4(n),
          integer: String(n),
          hex: '0x' + n.toString(16).toUpperCase().padStart(8, '0'),
          binary: intToIpv4(n).split('.').map((o) => Number(o).toString(2).padStart(8, '0')).join('.'),
          ipv6_mapped: `::ffff:${intToIpv4(n)}`,
        };
        return { text: Object.entries(rows).map(([k, v]) => `${k}: ${v}`).join('\n'), data: rows };
      }
    }
  },
});

// ---------------------------------------------------------------- http_reference

const STATUS_NOTES: Record<number, string> = {
  200: 'Success.', 201: 'Resource created; Location header usually points to it.', 204: 'Success with no body.',
  301: 'Moved permanently; clients and search engines update the URL.', 302: 'Temporary redirect (method may change to GET).', 304: 'Not modified; use the cached copy.',
  307: 'Temporary redirect; method and body are kept.', 308: 'Permanent redirect; method and body are kept.',
  400: 'The request is malformed or fails validation.', 401: 'Authentication is missing or invalid.', 403: 'Authenticated but not allowed.',
  404: 'No resource at this URL.', 405: 'This method is not allowed here; see the Allow header.', 409: 'Conflicts with the current state (e.g. duplicate or edit conflict).',
  410: 'Gone permanently.', 413: 'Request body too large.', 415: 'Unsupported Content-Type.', 422: 'Well-formed but semantically invalid (validation errors).',
  429: 'Rate limited; see Retry-After.', 500: 'Unhandled server error.', 502: 'Bad response from an upstream server.', 503: 'Temporarily unavailable or overloaded; see Retry-After.', 504: 'Upstream server timed out.',
};

const HEADERS: Record<string, string> = {
  accept: 'Request. Media types the client accepts, e.g. application/json.',
  'accept-encoding': 'Request. Compression the client supports: gzip, br, zstd.',
  'accept-language': 'Request. Preferred languages.',
  authorization: 'Request. Credentials, e.g. "Bearer <token>" or "Basic <base64>".',
  'cache-control': 'Both. Caching rules: no-store, no-cache, max-age=N, private, public, immutable.',
  'content-disposition': 'Response. inline or attachment; filename="x.pdf" to trigger a download.',
  'content-encoding': 'Both. Compression applied to the body.',
  'content-length': 'Both. Body size in bytes.',
  'content-security-policy': 'Response. Which sources scripts, styles, images etc. may load from.',
  'content-type': 'Both. Media type of the body, e.g. application/json; charset=utf-8.',
  cookie: 'Request. Cookies previously set by the server.',
  'access-control-allow-origin': 'Response (CORS). Which origin may read the response; * or a specific origin.',
  'access-control-allow-methods': 'Response (CORS preflight). Allowed methods.',
  'access-control-allow-headers': 'Response (CORS preflight). Allowed request headers.',
  'access-control-allow-credentials': 'Response (CORS). true lets the browser send cookies; origin must not be *.',
  etag: 'Response. Version identifier for conditional requests (If-None-Match).',
  'if-none-match': 'Request. Send the ETag; server answers 304 if unchanged.',
  'if-modified-since': 'Request. Date; server answers 304 if unchanged since.',
  'last-modified': 'Response. When the resource last changed.',
  location: 'Response. Redirect target, or URL of a created resource.',
  origin: 'Request. The page origin making the request (used by CORS).',
  referer: 'Request. The page the request came from.',
  'referrer-policy': 'Response. How much referrer information to send.',
  'retry-after': 'Response. Seconds (or a date) to wait before retrying (429, 503).',
  'set-cookie': 'Response. Sets a cookie; attributes: HttpOnly, Secure, SameSite, Max-Age, Path, Domain.',
  'strict-transport-security': 'Response. HSTS: always use HTTPS, e.g. max-age=31536000; includeSubDomains.',
  'user-agent': 'Request. Client software identifier.',
  vary: 'Response. Request headers that change the response (important for caches).',
  'www-authenticate': 'Response (401). How to authenticate.',
  'x-content-type-options': 'Response. nosniff stops MIME type guessing.',
  'x-frame-options': 'Response. DENY or SAMEORIGIN to block framing (superseded by CSP frame-ancestors).',
  'x-forwarded-for': 'Request (proxies). Original client IP chain.',
  'x-request-id': 'Both. Correlation ID for tracing a request.',
  range: 'Request. Ask for part of a resource, e.g. bytes=0-1023.',
  'content-range': 'Response (206). Which part of the resource is returned.',
  'transfer-encoding': 'Response. chunked when the length is not known up front.',
  connection: 'Both. keep-alive or close (HTTP/1.1).',
  host: 'Request. Target host and port.',
  'permissions-policy': 'Response. Which browser features (camera, geolocation…) the page may use.',
};

export const httpReference = defineTool({
  name: 'http_reference',
  title: 'HTTP status, header and MIME reference',
  category: 'dev',
  description: 'Look up HTTP status codes (meaning and when to use them), HTTP headers, or MIME types (by file extension or by type).',
  input: {
    kind: z.enum(['status', 'header', 'mime']),
    query: z.string().default('').describe('A status code or word ("404", "rate"), a header name ("cache"), an extension (".webp", "csv") or a MIME type ("image/png"). Empty lists all.'),
  },
  example: { kind: 'status', query: '429' },
  async run({ kind, query }) {
    const qq = query.trim().toLowerCase();
    if (kind === 'status') {
      const rows = Object.entries(STATUS_CODES)
        .map(([code, name]) => ({ code: Number(code), name: name ?? '', note: STATUS_NOTES[Number(code)] ?? '' }))
        .filter((r) => !qq || String(r.code).startsWith(qq) || r.name.toLowerCase().includes(qq) || r.note.toLowerCase().includes(qq));
      if (!rows.length) return { text: `No status code matches "${query}".`, data: { results: [] } };
      return { text: rows.map((r) => `${r.code} ${r.name}${r.note ? ` — ${r.note}` : ''}`).join('\n'), data: { results: rows } };
    }
    if (kind === 'header') {
      const rows = Object.entries(HEADERS).filter(([k, v]) => !qq || k.includes(qq) || v.toLowerCase().includes(qq));
      if (!rows.length) return { text: `No header matches "${query}".`, data: { results: [] } };
      return { text: rows.map(([k, v]) => `${k.replace(/(^|-)([a-z])/g, (m) => m.toUpperCase())}: ${v}`).join('\n'), data: Object.fromEntries(rows) };
    }
    const mime = await import('mime-types');
    if (!qq) throw new Error('mime needs a query: an extension like "webp" or a type like "image/png".');
    if (qq.includes('/')) {
      const exts = mime.extensions[qq];
      return { text: exts ? `${qq}: .${exts.join(', .')}` : `Unknown MIME type "${query}".`, data: { type: qq, extensions: exts ?? [] } };
    }
    const type = mime.lookup(qq.startsWith('.') ? qq : `.${qq}`);
    return { text: type ? `.${qq.replace(/^\./, '')}: ${type}${mime.charset(type) ? ` (charset ${mime.charset(type)})` : ''}` : `Unknown extension "${query}".`, data: { extension: qq, type: type || null } };
  },
});

// ---------------------------------------------------------------- chmod_calc

export function chmodInfo(input: string) {
  const s = input.trim();
  let bits: number;
  if (/^[0-7]{3,4}$/.test(s)) bits = parseInt(s, 8);
  else if (/^[-dlbcps]?[rwxsStT-]{9}$/.test(s)) {
    const p = s.length === 10 ? s.slice(1) : s;
    bits = 0;
    for (let i = 0; i < 9; i++) {
      const c = p[i]!;
      const bit = 1 << (8 - i);
      if (c !== '-' && c !== 'S' && c !== 'T') bits |= bit;
    }
    if (/[sS]/.test(p[2]!)) bits |= 0o4000;
    if (/[sS]/.test(p[5]!)) bits |= 0o2000;
    if (/[tT]/.test(p[8]!)) bits |= 0o1000;
  } else throw new Error(`"${input}" is not an octal mode (755) or a symbolic one (rwxr-xr-x).`);
  const who = ['owner', 'group', 'others'];
  const sym = (n: number) => `${n & 4 ? 'r' : '-'}${n & 2 ? 'w' : '-'}${n & 1 ? 'x' : '-'}`;
  const triplets = [(bits >> 6) & 7, (bits >> 3) & 7, bits & 7];
  let symbolic = triplets.map(sym).join('');
  const chars = [...symbolic];
  if (bits & 0o4000) chars[2] = chars[2] === 'x' ? 's' : 'S';
  if (bits & 0o2000) chars[5] = chars[5] === 'x' ? 's' : 'S';
  if (bits & 0o1000) chars[8] = chars[8] === 'x' ? 't' : 'T';
  symbolic = chars.join('');
  const describe = (n: number) => [n & 4 && 'read', n & 2 && 'write', n & 1 && 'execute'].filter(Boolean).join(', ') || 'nothing';
  const special = (bits >> 9) & 7;
  return {
    octal: (special ? special.toString() : '') + triplets.join(''),
    symbolic,
    command: `chmod ${(special ? special.toString() : '') + triplets.join('')} <file>`,
    symbolic_command: `chmod u=${sym(triplets[0]!).replace(/-/g, '')}${bits & 0o4000 ? 's' : ''},g=${sym(triplets[1]!).replace(/-/g, '')}${bits & 0o2000 ? 's' : ''},o=${sym(triplets[2]!).replace(/-/g, '')}${bits & 0o1000 ? 't' : ''} <file>`,
    explanation: who.map((w, i) => `${w}: ${describe(triplets[i]!)}`).concat(bits & 0o4000 ? ['setuid'] : [], bits & 0o2000 ? ['setgid'] : [], bits & 0o1000 ? ['sticky bit'] : []),
  };
}

export const chmodCalc = defineTool({
  name: 'chmod_calc',
  title: 'chmod permission calculator',
  category: 'dev',
  description: 'Convert Unix file permissions between octal (755, 4755) and symbolic (rwxr-xr-x) forms, with a plain-English explanation and the chmod command.',
  input: { mode: z.string().describe('Octal like "644" or symbolic like "rw-r--r--" / "-rwxr-xr-x".') },
  example: { mode: '755' },
  run({ mode }) {
    const i = chmodInfo(mode);
    return { text: `Octal: ${i.octal}\nSymbolic: ${i.symbolic}\n${i.explanation.join('\n')}\n${i.command}\n${i.symbolic_command}`, data: i };
  },
});

// ---------------------------------------------------------------- semver_tool

export const semverTool = defineTool({
  name: 'semver_tool',
  title: 'Semantic version helper',
  category: 'dev',
  description: 'Semantic versions: parse, compare two versions, check whether a version satisfies a range (^1.2.0, ~1.2, >=2 <3), bump (major, minor, patch, prerelease), or sort a list.',
  input: {
    op: z.enum(['parse', 'compare', 'satisfies', 'bump', 'sort', 'max_satisfying']),
    version: z.string().optional(),
    other: z.string().optional().describe('compare: the second version.'),
    range: z.string().optional().describe('satisfies/max_satisfying: a range such as "^1.2.0".'),
    versions: z.array(z.string()).optional().describe('sort/max_satisfying: a list of versions.'),
    release: z.enum(['major', 'minor', 'patch', 'premajor', 'preminor', 'prepatch', 'prerelease']).default('patch'),
    preid: z.string().optional().describe('bump: prerelease identifier such as "beta".'),
  },
  example: { op: 'satisfies', version: '1.4.2', range: '^1.2.0', release: 'patch' },
  async run(args) {
    const semver = (await import('semver')).default;
    const v = () => {
      const parsed = semver.parse(args.version ?? '', { loose: true });
      if (!parsed) throw new Error(`"${args.version}" is not a valid semantic version.`);
      return parsed;
    };
    switch (args.op) {
      case 'parse': {
        const p = v();
        const info = { version: p.version, major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease.join('.'), build: p.build.join('.') };
        return { text: Object.entries(info).filter(([, x]) => x !== '').map(([k, x]) => `${k}: ${x}`).join('\n'), data: info };
      }
      case 'compare': {
        const a = v().version;
        const b = semver.parse(args.other ?? '', { loose: true })?.version;
        if (!b) throw new Error(`"${args.other}" is not a valid semantic version.`);
        const c = semver.compare(a, b);
        const diff = semver.diff(a, b);
        return { text: `${a} ${c < 0 ? '<' : c > 0 ? '>' : '='} ${b}${diff ? ` (${diff} difference)` : ''}`, data: { result: c, diff } };
      }
      case 'satisfies': {
        if (!args.range || !semver.validRange(args.range)) throw new Error(`"${args.range}" is not a valid range.`);
        const ok = semver.satisfies(v(), args.range, { includePrerelease: false });
        return { text: `${v().version} ${ok ? 'satisfies' : 'does NOT satisfy'} ${args.range} (${semver.validRange(args.range)})`, data: { satisfies: ok } };
      }
      case 'bump': {
        const next = args.preid ? semver.inc(v(), args.release, args.preid) : semver.inc(v(), args.release);
        return { text: `${v().version} → ${next}`, data: { result: next } };
      }
      case 'sort': {
        const list = (args.versions ?? []).filter((x) => semver.valid(x, { loose: true }));
        const sorted = semver.sort([...list], { loose: true });
        const invalid = (args.versions ?? []).filter((x) => !semver.valid(x, { loose: true }));
        return { text: sorted.join('\n') + (invalid.length ? `\nIgnored (not valid): ${invalid.join(', ')}` : ''), data: { sorted, invalid } };
      }
      case 'max_satisfying': {
        if (!args.range) throw new Error('max_satisfying needs `range`.');
        const best = semver.maxSatisfying(args.versions ?? [], args.range, { loose: true });
        return { text: best ? `Highest matching ${args.range}: ${best}` : `None of the versions satisfy ${args.range}.`, data: { result: best } };
      }
    }
  },
});

// ---------------------------------------------------------------- git_helper

const GIT_COMMANDS: [string, string][] = [
  ['git status', 'Show changed, staged and untracked files.'],
  ['git add -p', 'Stage changes hunk by hunk.'],
  ['git commit -m "msg"', 'Commit staged changes.'],
  ['git commit --amend', 'Change the last commit (message or contents). Avoid after pushing.'],
  ['git restore <file>', 'Discard unstaged changes in a file.'],
  ['git restore --staged <file>', 'Unstage a file, keeping the changes.'],
  ['git reset --soft HEAD~1', 'Undo the last commit, keeping its changes staged.'],
  ['git reset --hard HEAD~1', 'Delete the last commit and its changes (destructive).'],
  ['git revert <sha>', 'Create a new commit that undoes <sha> (safe on shared branches).'],
  ['git switch -c <branch>', 'Create and switch to a new branch.'],
  ['git switch <branch>', 'Switch branches.'],
  ['git branch -d <branch>', 'Delete a merged local branch (-D forces).'],
  ['git push -u origin <branch>', 'Push a new branch and track it.'],
  ['git push --force-with-lease', 'Force-push only if nobody else pushed meanwhile.'],
  ['git pull --rebase', 'Fetch and replay your commits on top of the remote.'],
  ['git fetch --prune', 'Fetch and drop references to deleted remote branches.'],
  ['git rebase -i HEAD~3', 'Edit, squash or reorder the last 3 commits.'],
  ['git rebase --onto <new> <old> <branch>', 'Move a branch to a new base.'],
  ['git merge --no-ff <branch>', 'Merge with a merge commit.'],
  ['git cherry-pick <sha>', 'Apply one commit onto the current branch.'],
  ['git stash push -m "msg"', 'Shelve uncommitted changes.'],
  ['git stash pop', 'Re-apply and drop the latest stash.'],
  ['git log --oneline --graph --all', 'Compact history graph.'],
  ['git log -p <file>', 'History of a file with diffs.'],
  ['git log -S "text"', 'Find commits that added or removed "text".'],
  ['git blame <file>', 'Who last changed each line.'],
  ['git diff --staged', 'Show staged changes.'],
  ['git diff main...HEAD', 'Changes on this branch since it left main.'],
  ['git reflog', 'Every position HEAD has been at; recover "lost" commits.'],
  ['git bisect start / good / bad', 'Binary-search for the commit that introduced a bug.'],
  ['git tag -a v1.0.0 -m "msg"', 'Create an annotated tag.'],
  ['git push origin --tags', 'Push tags.'],
  ['git remote -v', 'List remotes.'],
  ['git remote set-url origin <url>', 'Change a remote URL.'],
  ['git clean -fd', 'Delete untracked files and folders (destructive; -n to preview).'],
  ['git rm --cached <file>', 'Stop tracking a file but keep it on disk (then add to .gitignore).'],
  ['git worktree add ../dir <branch>', 'Check out another branch in a second folder.'],
  ['git submodule update --init --recursive', 'Fetch submodules.'],
  ['git config --global user.name "Name"', 'Set your commit name (user.email likewise).'],
  ['git shortlog -sn', 'Commit counts per author.'],
];

const GITIGNORE: Record<string, string[]> = {
  node: ['node_modules/', 'dist/', 'build/', '.next/', '.nuxt/', 'coverage/', '*.log', 'npm-debug.log*', 'yarn-error.log*', '.pnpm-store/', '.env', '.env.*', '!.env.example', '.turbo/', '.vercel/'],
  python: ['__pycache__/', '*.py[cod]', '.venv/', 'venv/', 'env/', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '*.egg-info/', 'dist/', 'build/', '.coverage', 'htmlcov/', '.ipynb_checkpoints/', '.env'],
  go: ['bin/', '*.exe', '*.test', '*.out', 'vendor/', 'go.work.sum'],
  rust: ['target/', '**/*.rs.bk', 'Cargo.lock  # keep it for binaries; ignore for libraries'],
  java: ['target/', 'build/', '*.class', '*.jar', '.gradle/', 'out/', 'hs_err_pid*'],
  dotnet: ['bin/', 'obj/', '*.user', '.vs/', '*.suo', 'TestResults/'],
  ruby: ['/.bundle/', '/vendor/bundle', '/log/*', '/tmp/*', '/coverage/', '.env'],
  php: ['/vendor/', '.phpunit.result.cache', '.env'],
  swift: ['.build/', 'DerivedData/', '*.xcuserstate', 'xcuserdata/', 'Pods/'],
  flutter: ['.dart_tool/', '.flutter-plugins', '.flutter-plugins-dependencies', 'build/', '.pub-cache/'],
  terraform: ['.terraform/', '*.tfstate', '*.tfstate.*', 'crash.log', '*.tfvars', '.terraform.lock.hcl  # usually committed; remove this line to keep it'],
  macos: ['.DS_Store', '.AppleDouble', '.LSOverride', '._*', '.Spotlight-V100', '.Trashes'],
  windows: ['Thumbs.db', 'ehthumbs.db', 'Desktop.ini', '$RECYCLE.BIN/'],
  linux: ['*~', '.directory', '.Trash-*'],
  vscode: ['.vscode/*', '!.vscode/settings.json', '!.vscode/extensions.json', '!.vscode/launch.json'],
  jetbrains: ['.idea/', '*.iml', 'out/'],
  secrets: ['.env', '.env.*', '!.env.example', '*.pem', '*.key', 'id_rsa*', 'credentials.json', 'secrets.*'],
};

const COMMIT_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'] as const;

export const gitHelper = defineTool({
  name: 'git_helper',
  title: 'Git helper',
  category: 'dev',
  description:
    'Git help: commands (search a cheat sheet, e.g. "undo commit"), gitignore (build a .gitignore from templates: node, python, go, rust, java, dotnet, ruby, php, swift, flutter, terraform, macos, windows, linux, vscode, jetbrains, secrets), commit_message (Conventional Commits message from parts, or validate one), branch_name (from a task description).',
  input: {
    op: z.enum(['commands', 'gitignore', 'commit_message', 'branch_name']),
    query: z.string().default('').describe('commands: what you want to do. branch_name: the task description. commit_message (validate): the message to check.'),
    templates: z.array(z.string()).default([]).describe('gitignore: template names.'),
    type: z.enum(COMMIT_TYPES).optional().describe('commit_message: commit type. Leave empty with `query` set to validate a message instead.'),
    scope: z.string().optional(),
    summary: z.string().optional().describe('commit_message: short description.'),
    body: z.string().optional(),
    breaking: z.string().optional().describe('commit_message: description of a breaking change.'),
    issue: z.string().optional().describe('commit_message/branch_name: issue reference such as "#42" or "ABC-123".'),
    prefix: z.string().default('feature').describe('branch_name: prefix such as feature, fix, chore.'),
  },
  example: { op: 'commands', query: 'undo', templates: [], prefix: 'feature' },
  run(args) {
    switch (args.op) {
      case 'commands': {
        const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = GIT_COMMANDS.filter(([c, d]) => terms.every((t) => (c + ' ' + d).toLowerCase().includes(t)));
        const rows = hits.length ? hits : GIT_COMMANDS.filter(([c, d]) => terms.some((t) => (c + ' ' + d).toLowerCase().includes(t)));
        return { text: rows.length ? rows.map(([c, d]) => `${c}\n  ${d}`).join('\n') : `Nothing matches "${args.query}". Try words like undo, branch, stash, history.`, data: { results: rows } };
      }
      case 'gitignore': {
        const names = args.templates.map((t) => t.toLowerCase());
        const unknown = names.filter((n) => !GITIGNORE[n]);
        if (unknown.length) throw new Error(`Unknown template(s): ${unknown.join(', ')}. Available: ${Object.keys(GITIGNORE).join(', ')}.`);
        if (!names.length) throw new Error(`Pick templates from: ${Object.keys(GITIGNORE).join(', ')}.`);
        const seen = new Set<string>();
        const blocks = names.map((n) => `# ${n}\n${GITIGNORE[n]!.filter((l) => (seen.has(l) ? false : (seen.add(l), true))).join('\n')}`);
        const out = blocks.join('\n\n') + '\n';
        return { text: out, data: { result: out } };
      }
      case 'commit_message': {
        if (!args.type) {
          const msg = args.query.trim();
          const m = /^(\w+)(\(([^)]+)\))?(!)?: (.+)$/.exec(msg.split('\n')[0] ?? '');
          const problems: string[] = [];
          if (!m) problems.push('First line must look like "type(scope): summary" or "type: summary".');
          else {
            if (!(COMMIT_TYPES as readonly string[]).includes(m[1]!)) problems.push(`Unknown type "${m[1]}". Use one of: ${COMMIT_TYPES.join(', ')}.`);
            if (m[5]!.length > 72) problems.push(`Summary is ${m[5]!.length} characters; keep the first line under 72.`);
            if (/\.$/.test(m[5]!)) problems.push('Drop the period at the end of the summary.');
            if (/^[A-Z]/.test(m[5]!)) problems.push('Conventionally the summary starts with a lower-case letter.');
          }
          const lines = msg.split('\n');
          if (lines.length > 1 && lines[1] !== '') problems.push('Leave a blank line between the summary and the body.');
          return { text: problems.length ? `Not a valid Conventional Commit:\n- ${problems.join('\n- ')}` : 'Valid Conventional Commit message.', data: { valid: problems.length === 0, problems } };
        }
        if (!args.summary) throw new Error('commit_message needs `summary` (or leave `type` empty and pass `query` to validate).');
        const head = `${args.type}${args.scope ? `(${args.scope})` : ''}${args.breaking ? '!' : ''}: ${args.summary.replace(/\.$/, '').replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}`;
        const parts = [head];
        if (args.body) parts.push(args.body.trim());
        const footer = [args.breaking ? `BREAKING CHANGE: ${args.breaking}` : '', args.issue ? `Refs: ${args.issue}` : ''].filter(Boolean);
        if (footer.length) parts.push(footer.join('\n'));
        const msg = parts.join('\n\n');
        return { text: msg + (head.length > 72 ? `\n\n(Note: the first line is ${head.length} characters; under 72 is recommended.)` : ''), data: { message: msg } };
      }
      case 'branch_name': {
        if (!args.query.trim()) throw new Error('branch_name needs `query` (the task description).');
        const words = convertCase(args.query, 'slug').split('-').filter((w) => !['a', 'an', 'the', 'to', 'for', 'of', 'and', 'in', 'on'].includes(w)).slice(0, 6);
        const issue = args.issue ? args.issue.replace(/^#/, '').toLowerCase() + '-' : '';
        const name = `${args.prefix.replace(/\/$/, '')}/${issue}${words.join('-')}`.slice(0, 60).replace(/-$/, '');
        return { text: name, data: { result: name } };
      }
    }
  },
});

// ---------------------------------------------------------------- sql_generate

const DIALECTS = ['postgresql', 'mysql', 'sqlite', 'sqlserver'] as const;
type Dialect = (typeof DIALECTS)[number];

const ident = (name: string, d: Dialect) => (d === 'mysql' ? `\`${name.replace(/`/g, '``')}\`` : d === 'sqlserver' ? `[${name.replace(/]/g, ']]')}]` : `"${name.replace(/"/g, '""')}"`);

export function sqlValue(v: unknown, d: Dialect): string {
  if (v === null || v === undefined || v === '') return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return d === 'postgresql' ? (v ? 'TRUE' : 'FALSE') : v ? '1' : '0';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  const s = String(v).replace(/'/g, "''");
  return d === 'mysql' ? `'${s.replace(/\\/g, '\\\\')}'` : d === 'sqlserver' && /[^\x00-\x7f]/.test(s) ? `N'${s}'` : `'${s}'`;
}

function inferSqlType(values: unknown[], d: Dialect): string {
  const present = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (!present.length) return d === 'sqlserver' ? 'NVARCHAR(255)' : 'TEXT';
  if (present.every((v) => typeof v === 'boolean')) return d === 'sqlserver' ? 'BIT' : d === 'sqlite' ? 'INTEGER' : 'BOOLEAN';
  if (present.every((v) => typeof v === 'number' && Number.isInteger(v))) return present.some((v) => Math.abs(v as number) > 2147483647) ? 'BIGINT' : 'INTEGER';
  if (present.every((v) => typeof v === 'number')) return d === 'postgresql' ? 'DOUBLE PRECISION' : d === 'sqlite' ? 'REAL' : 'FLOAT';
  if (present.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v))) return 'DATE';
  if (present.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v))) return d === 'postgresql' ? 'TIMESTAMPTZ' : d === 'sqlserver' ? 'DATETIME2' : 'DATETIME';
  if (present.some((v) => typeof v === 'object')) return d === 'postgresql' ? 'JSONB' : d === 'mysql' ? 'JSON' : 'TEXT';
  const max = Math.max(...present.map((v) => String(v).length));
  if (d === 'sqlite' || d === 'postgresql') return max > 255 ? 'TEXT' : `VARCHAR(${Math.max(16, 2 ** Math.ceil(Math.log2(max)))})`;
  return max > 255 ? (d === 'sqlserver' ? 'NVARCHAR(MAX)' : 'TEXT') : `${d === 'sqlserver' ? 'NVARCHAR' : 'VARCHAR'}(${Math.max(16, 2 ** Math.ceil(Math.log2(max)))})`;
}

export function rowsToSql(rows: Record<string, unknown>[], table: string, d: Dialect, opts: { create: boolean; batch: number }): string {
  if (!rows.length) throw new Error('No rows to convert.');
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const out: string[] = [];
  if (opts.create) {
    const defs = cols.map((c) => `  ${ident(c, d)} ${inferSqlType(rows.map((r) => r[c]), d)}`);
    out.push(`CREATE TABLE ${ident(table, d)} (\n${defs.join(',\n')}\n);`);
  }
  for (let i = 0; i < rows.length; i += opts.batch) {
    const chunk = rows.slice(i, i + opts.batch);
    const values = chunk.map((r) => `  (${cols.map((c) => sqlValue(r[c], d)).join(', ')})`);
    out.push(`INSERT INTO ${ident(table, d)} (${cols.map((c) => ident(c, d)).join(', ')}) VALUES\n${values.join(',\n')};`);
  }
  return out.join('\n\n') + '\n';
}

export const sqlGenerate = defineTool({
  name: 'sql_generate',
  title: 'Generate SQL from data',
  category: 'dev',
  description:
    'Generate SQL: inserts (CREATE TABLE with inferred column types plus INSERT statements from CSV, TSV, JSON or NDJSON rows), or in_clause (a quoted IN (...) list from values). Dialects: postgresql, mysql, sqlite, sqlserver.',
  input: {
    op: z.enum(['inserts', 'in_clause']),
    ...textInput,
    format: z.enum(['csv', 'tsv', 'json', 'ndjson']).default('csv').describe('inserts: format of the input rows.'),
    values: z.array(z.union([z.string(), z.number()])).optional().describe('in_clause: the values (or give text with one value per line).'),
    table: z.string().default('my_table'),
    column: z.string().default('id').describe('in_clause: the column name.'),
    dialect: z.enum(DIALECTS).default('postgresql'),
    create_table: z.boolean().default(true),
    batch_size: z.number().int().min(1).max(10000).default(500).describe('Rows per INSERT statement.'),
    ...outputFile,
  },
  example: { op: 'inserts', text: 'id,name,joined\n1,Ann,2026-01-02\n2,Bo,2026-03-04', format: 'csv', table: 'users', column: 'id', dialect: 'postgresql', create_table: true, batch_size: 500, overwrite: false },
  async run(args) {
    if (args.op === 'in_clause') {
      const vals = args.values ?? readTextInput(args).split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
      const allNumeric = vals.every((v) => typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(String(v)));
      const list = [...new Set(vals.map(String))].map((v) => (allNumeric ? v : sqlValue(v, args.dialect)));
      const out = `${ident(args.column, args.dialect)} IN (${list.join(', ')})`;
      return deliver(out, args, `${list.length} value(s).`);
    }
    const data = await parseData(readTextInput(args), args.format, { xml_attributes: false });
    const rows = (Array.isArray(data) ? data : [data]) as Record<string, unknown>[];
    return deliver(rowsToSql(rows, args.table, args.dialect, { create: args.create_table, batch: args.batch_size }), args, `${rows.length} row(s) → ${args.dialect}.`);
  },
});

// ---------------------------------------------------------------- mock_data

const PRESETS: Record<string, Record<string, string>> = {
  users: { id: 'string.uuid', first_name: 'person.firstName', last_name: 'person.lastName', email: 'internet.email', phone: 'phone.number', city: 'location.city', country: 'location.country', created_at: 'date.past' },
  products: { id: 'string.uuid', name: 'commerce.productName', category: 'commerce.department', price: 'commerce.price', sku: 'string.alphanumeric', in_stock: 'datatype.boolean', description: 'commerce.productDescription' },
  orders: { id: 'string.uuid', customer: 'person.fullName', email: 'internet.email', total: 'commerce.price', status: 'helpers.arrayElement:pending|paid|shipped|cancelled', ordered_at: 'date.recent' },
  addresses: { street: 'location.streetAddress', city: 'location.city', state: 'location.state', zip: 'location.zipCode', country: 'location.country', latitude: 'location.latitude', longitude: 'location.longitude' },
  companies: { name: 'company.name', industry: 'company.buzzNoun', catch_phrase: 'company.catchPhrase', website: 'internet.url', employees: 'number.int:10-5000' },
  posts: { id: 'number.int:1-100000', title: 'lorem.sentence', body: 'lorem.paragraph', author: 'person.fullName', tags: 'lorem.words', published_at: 'date.past' },
};

export const mockData = defineTool({
  name: 'mock_data',
  title: 'Generate fake test data',
  category: 'dev',
  description:
    'Generate realistic fake data for tests and demos: presets (users, products, orders, addresses, companies, posts) or custom fields mapped to Faker methods such as "person.fullName", "internet.email", "number.int:1-100", "helpers.arrayElement:a|b|c". Output as json, csv, ndjson or sql. Use seed for repeatable data.',
  input: {
    preset: z.enum(Object.keys(PRESETS) as [string, ...string[]]).optional(),
    fields: z.record(z.string(), z.string()).optional().describe('Column name → Faker method. Overrides or extends the preset.'),
    count: z.number().int().min(1).max(10000).default(10),
    format: z.enum(['json', 'csv', 'ndjson', 'sql']).default('json'),
    seed: z.number().int().optional(),
    locale: z.enum(['en', 'en_GB', 'en_IN', 'de', 'fr', 'es', 'it', 'pt_BR', 'ja', 'zh_CN']).default('en'),
    table: z.string().default('mock_data').describe('sql: table name.'),
    ...outputFile,
  },
  example: { preset: 'users', count: 2, format: 'json', locale: 'en', table: 'mock_data', overwrite: false },
  async run(args) {
    const fakerMod = await import('@faker-js/faker');
    const byName = fakerMod as unknown as Record<string, typeof fakerMod.faker | undefined>;
    const f = args.locale === 'en' ? fakerMod.faker : (byName[`faker${args.locale.toUpperCase()}`] ?? fakerMod.faker);
    if (args.seed !== undefined) f.seed(args.seed);
    const fields = { ...(args.preset ? PRESETS[args.preset] : {}), ...(args.fields ?? {}) };
    if (!Object.keys(fields).length) throw new Error(`Give a preset (${Object.keys(PRESETS).join(', ')}) or fields.`);
    const gen = (spec: string): unknown => {
      const [path, arg] = spec.split(':') as [string, string | undefined];
      const [mod, method] = path.split('.');
      const fn = (f as unknown as Record<string, Record<string, unknown>>)[mod!]?.[method!];
      if (typeof fn !== 'function') throw new Error(`Unknown Faker method "${path}". Examples: person.fullName, internet.email, number.int, date.past.`);
      const call = (...a: unknown[]) => (fn as (...x: unknown[]) => unknown).apply((f as unknown as Record<string, unknown>)[mod!], a);
      let v: unknown;
      if (arg !== undefined && path === 'helpers.arrayElement') v = call(arg.split('|'));
      else if (arg !== undefined && /^-?\d+(\.\d+)?--?\d+(\.\d+)?$/.test(arg)) {
        const [min, max] = arg.split(/(?<=\d)-/).map(Number);
        v = call({ min, max });
      } else v = arg !== undefined ? call(isNaN(Number(arg)) ? arg : Number(arg)) : call();
      if (v instanceof Date) return v.toISOString();
      if (path === 'commerce.price') return Number(v);
      if (path === 'string.alphanumeric' && arg === undefined) return (call(10) as string).toUpperCase();
      if (Array.isArray(v)) return v;
      return v;
    };
    const rows = Array.from({ length: args.count }, () => Object.fromEntries(Object.entries(fields).map(([k, spec]) => [k, gen(spec)])));
    let out: string;
    if (args.format === 'json') out = JSON.stringify(rows, null, 2) + '\n';
    else if (args.format === 'ndjson') out = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    else if (args.format === 'csv') {
      const Papa = (await import('papaparse')).default;
      out = Papa.unparse(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : v])))) + '\n';
    } else out = rowsToSql(rows, args.table, 'postgresql', { create: true, batch: 500 });
    return deliver(out, args, `${rows.length} row(s).`);
  },
});

export const MISC_TOOLS = [networkCalc, httpReference, chmodCalc, semverTool, gitHelper, sqlGenerate, mockData];
