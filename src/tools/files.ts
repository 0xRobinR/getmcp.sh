import { createHash, randomBytes } from 'node:crypto';
import { exifBytes } from '../lib/exif.js';
import {
  closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync,
  rmSync, statSync, utimesSync, writeFileSync, type Stats,
} from 'node:fs';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { basename, dirname, extname, join, sep } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { humanBytes } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { buildRegex } from '../lib/safe-regex.js';
import {
  type Entry, type SourceEntry, UNSUPPORTED, extractZipEntry, formatOf, readZipEntries, safeEntryName, targetPath, walkTar, writeTar, writeZip,
} from '../lib/archive.js';

const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', 'ehthumbs.db', '__MACOSX', '.Spotlight-V100', '.Trashes', '.fseventsd']);
const MAX_WALK = 500_000;

const hasGlob = (s: string) => /[*?[\]{}]/.test(s);

/** Glob ("*.jpg", "**\/cache/**") to a RegExp over "/"-separated relative paths. */
function globRe(g: string): RegExp {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        re += '.*';
        i++;
        if (g[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',' && re.includes('(?:')) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
function matcher(globs: string[] | undefined): ((rel: string) => boolean) | undefined {
  if (!globs?.length) return undefined;
  const res = globs.map(globRe);
  return (rel) => res.some((r) => r.test(rel) || r.test(rel.split('/').pop()!) || rel.split('/').some((seg) => r.test(seg)));
}

interface Walked { path: string; rel: string; stat: Stats }

/** Walk a folder without following symlinks. */
function walk(root: string, o: { junk?: boolean; skip?: (rel: string) => boolean; dirs?: boolean } = {}): { items: Walked[]; links: number; unreadable: number } {
  const items: Walked[] = [];
  let links = 0;
  let unreadable = 0;
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(join(root, rel));
    } catch {
      unreadable++;
      continue;
    }
    for (const n of names.sort()) {
      if (!o.junk && JUNK.has(n)) continue;
      const r = rel ? `${rel}/${n}` : n;
      if (o.skip?.(r)) continue;
      const p = join(root, r);
      let st: Stats;
      try {
        st = lstatSync(p);
      } catch {
        unreadable++;
        continue;
      }
      if (st.isSymbolicLink()) { links++; continue; }
      if (st.isDirectory()) {
        if (o.dirs) items.push({ path: p, rel: r, stat: st });
        stack.push(r);
      } else if (st.isFile()) items.push({ path: p, rel: r, stat: st });
      if (items.length > MAX_WALK) throw new Error(`More than ${MAX_WALK.toLocaleString('en-US')} files; pick a smaller folder.`);
    }
  }
  return { items, links, unreadable };
}

async function expandPaths(specs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const s of specs) {
    if (hasGlob(s)) {
      const { glob } = await import('tinyglobby');
      const hits = await glob(expandPath(s).replace(/\\/g, '/'), { absolute: true, onlyFiles: false, caseSensitiveMatch: false });
      if (!hits.length) throw new Error(`Nothing matches ${s}.`);
      out.push(...hits.sort());
    } else {
      const p = expandPath(s);
      if (!existsSync(p)) throw new Error(`Not found: ${p}`);
      out.push(p);
    }
  }
  return [...new Set(out.map((p) => p.replace(/[\\/]+$/, '') || p))];
}

function numbered(p: string): string {
  if (!existsSync(p)) return p;
  const m = /^(.*?)((?:\.tar)?\.[^./\\]+)?$/.exec(p)!;
  for (let n = 2; ; n++) {
    const c = `${m[1]}-${n}${m[2] ?? ''}`;
    if (!existsSync(c)) return c;
  }
}

async function sha256(path: string, limit?: number): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(path, limit ? { start: 0, end: limit - 1 } : {}), new Writable({ write(c: Buffer, _e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}

const savedPct = (out: number, inp: number) => { const r = (1 - out / inp) * 100; return r > 99 ? '>99%' : `${Math.max(0, Math.round(r))}%`; };

const tree = (entries: { name: string; size: number; dir: boolean }[], max = 60) => {
  const lines = entries.slice(0, max).map((e) => `${e.dir ? '📁' : '  '} ${e.name}${e.dir ? '' : `  (${humanBytes(e.size)})`}`);
  if (entries.length > max) lines.push(`… and ${entries.length - max} more`);
  return lines.join('\n');
};

// ---------------------------------------------------------------- archive

const archiveInput = {
    op: z.enum(['create', 'list', 'extract', 'test']),
    paths: z.array(z.string()).optional().describe('create: files and folders to put in the archive (globs allowed).'),
    file: z.string().optional().describe('list/extract/test: the archive.'),
    output_file: z.string().optional().describe('create: archive path; the extension picks the format (.zip, .tar, .tar.gz, .tgz, .gz). Default: <name>.zip next to the first path.'),
    output_dir: z.string().optional().describe('extract: destination folder. Default: next to the archive (in a folder named after it unless it has a single top folder).'),
    exclude: z.array(z.string()).optional().describe('create: glob patterns to leave out, e.g. ["node_modules", "*.log", ".git"].'),
    only: z.array(z.string()).optional().describe('extract: only entries matching these globs, e.g. ["*.pdf", "docs/**"].'),
    level: z.number().int().min(0).max(9).default(6).describe('create: compression level (0 store, 9 smallest).'),
    include_junk: z.boolean().default(false).describe('create: keep .DS_Store, Thumbs.db and similar.'),
    allow_large: z.boolean().default(false).describe('extract: allow archives that expand to more than 50 GB or 200,000 files.'),
    overwrite: z.boolean().default(false),
  };
type ArchiveArgs = z.infer<z.ZodObject<typeof archiveInput>>;

const archive = defineTool({
  name: 'archive',
  title: 'Zip and unzip',
  category: 'files',
  description:
    'Create, list, extract and test archives: .zip, .tar, .tar.gz/.tgz and single-file .gz. Creating keeps folder names, ' +
    'skips junk (.DS_Store, Thumbs.db), stores already-compressed files (photos, videos) without wasting time, and can ' +
    'exclude patterns. Extracting is safe: paths can never escape the destination, links are not created, existing files ' +
    'are not replaced unless overwrite is set, every file is CRC-checked, and zip bombs are refused. Encrypted zips, 7z ' +
    'and RAR are recognised but not opened.',
  input: archiveInput,
  example: { op: 'create', paths: ['~/Documents/project'], exclude: ['node_modules', '.git'], level: 6, include_junk: false, allow_large: false, overwrite: false },
  selftest: (dir) => ({ op: 'create', paths: [sample('logo.png'), sample('sample.pdf')], output_file: join(dir, 't.zip') }),
  async run(args) {
    if (args.op === 'create') return createArchive(args);
    if (!args.file) throw new Error(`${args.op} needs \`file\` (the archive).`);
    const file = expandPath(args.file);
    if (!existsSync(file)) throw new Error(`Not found: ${file}`);
    const ext = extname(file).toLowerCase();
    const fmt = formatOf(file) ?? sniffFormat(file);
    if (!fmt) throw new Error(UNSUPPORTED[ext] ? `${UNSUPPORTED[ext]} archives are not supported. Use 7-Zip (7z x file) or The Unarchiver.` : `${basename(file)} is not a zip, tar or gz file.`);
    if (fmt === 'gz') return gzipSingle(file, args);
    const entries = await listEntries(file, fmt);
    if (args.op === 'list') return listResult(file, entries);
    if (args.op === 'test') return testArchive(file, fmt, entries);
    return extract(file, fmt, entries, args);
  },
});


function sniffFormat(file: string): 'zip' | 'tgz' | 'tar' | undefined {
  const fd = openSync(file, 'r');
  const b = Buffer.alloc(512);
  const n = readSync(fd, b, 0, 512, 0);
  closeSync(fd);
  if (n >= 4 && b.readUInt32LE(0) === 0x04034b50) return 'zip';
  if (n >= 2 && b[0] === 0x1f && b[1] === 0x8b) return 'tgz';
  if (n >= 262 && b.toString('latin1', 257, 262) === 'ustar') return 'tar';
  return undefined;
}

async function listEntries(file: string, fmt: 'zip' | 'tar' | 'tgz'): Promise<Entry[]> {
  if (fmt === 'zip') return readZipEntries(file);
  const out: Entry[] = [];
  try {
    await walkTar(file, fmt === 'tgz', async (e, body) => {
      out.push(e);
      if (body) body.resume();
    });
  } catch (err) {
    if (fmt === 'tgz' && /incorrect header check|unknown compression/i.test((err as Error).message)) throw new Error(`${basename(file)} is gzip but not a tar inside. Use it as a .gz file.`);
    throw err;
  }
  return out;
}

function listResult(file: string, entries: Entry[]) {
  const files = entries.filter((e) => e.kind === 'file' && !e.dir);
  const total = files.reduce((s, e) => s + e.size, 0);
  const csize = statSync(file).size;
  const issues: string[] = [];
  const unsafe = entries.filter((e) => !e.safe);
  if (unsafe.length) issues.push(`⚠ ${unsafe.length} entr${unsafe.length === 1 ? 'y has a path' : 'ies have paths'} that would escape the folder (${unsafe.slice(0, 3).map((e) => e.name).join(', ')}); extract skips them.`);
  const enc = files.filter((e) => e.encrypted).length;
  if (enc) issues.push(`🔒 ${enc} file(s) are password-protected; getmcp cannot extract those.`);
  const links = entries.filter((e) => e.kind === 'symlink').length;
  if (links) issues.push(`${links} link(s); extract skips links.`);
  if (total > 100 * 1024 * 1024 && total / Math.max(csize, 1) > 100) issues.push(`⚠ It expands ${Math.round(total / csize)}× (to ${humanBytes(total)}): possibly a zip bomb.`);
  const text = [
    `${basename(file)}: ${files.length} file${files.length === 1 ? '' : 's'}, ${entries.filter((e) => e.dir).length} folders, ${humanBytes(total)} uncompressed, ${humanBytes(csize)} on disk${total ? ` (${savedPct(csize, total)} saved)` : ''}.`,
    ...issues,
    '',
    tree(entries.map((e) => ({ name: e.name, size: e.size, dir: e.dir }))),
  ].join('\n');
  return { text, data: { files: files.length, total_bytes: total, entries: entries.slice(0, 5000).map((e) => ({ name: e.name, size: e.size, dir: e.dir, kind: e.kind, encrypted: e.encrypted ?? false, modified: e.mtime?.toISOString() })) } };
}

async function testArchive(file: string, fmt: 'zip' | 'tar' | 'tgz', entries: Entry[]) {
  const bad: string[] = [];
  let ok = 0;
  const sink = () => new Writable({ write(_c, _e, cb) { cb(); } });
  if (fmt === 'zip') {
    for (const e of entries.filter((x) => x.kind === 'file' && !x.dir)) {
      try {
        await extractZipEntry(file, e, sink());
        ok++;
      } catch (err) {
        bad.push(`${e.name}: ${(err as Error).message.replace(`${e.name}: `, '')}`);
      }
    }
  } else {
    try {
      await walkTar(file, fmt === 'tgz', async (e, body) => {
        if (body) { await pipeline(body, sink()); ok++; }
        void e;
      });
    } catch (err) {
      bad.push((err as Error).message);
    }
  }
  return {
    text: bad.length ? `${basename(file)} has problems: ${ok} file(s) OK, ${bad.length} failed.\n${bad.slice(0, 20).join('\n')}` : `${basename(file)} is OK: all ${ok} file(s) read back correctly${fmt === 'zip' ? ' (CRC checked)' : fmt === 'tgz' ? ' (gzip CRC checked)' : ''}.`,
    data: { ok, failed: bad.length, problems: bad },
  };
}

async function extract(file: string, fmt: 'zip' | 'tar' | 'tgz', entries: Entry[], args: ArchiveArgs) {
  const only = matcher(args.only);
  const wanted = entries.filter((e) => e.safe && (e.kind === 'file' || e.kind === 'dir') && !e.encrypted && (!only || only(e.safe!) || e.dir));
  const skippedUnsafe = entries.filter((e) => !e.safe).length;
  const skippedLinks = entries.filter((e) => e.kind === 'symlink' || e.kind === 'other').length;
  const encrypted = entries.filter((e) => e.encrypted && !e.dir).length;
  const files = wanted.filter((e) => !e.dir && e.kind === 'file');
  if (!files.length) {
    if (encrypted) throw new Error(`${basename(file)} is password-protected. getmcp cannot open encrypted zips; use 7-Zip or unzip.`);
    throw new Error(only ? 'No files match `only`.' : 'The archive has no files getmcp can extract.');
  }
  const total = files.reduce((s, e) => s + e.size, 0);
  if (!args.allow_large && (total > 50 * 1024 ** 3 || files.length > 200_000)) throw new Error(`It would expand to ${humanBytes(total)} in ${files.length.toLocaleString('en-US')} files. Pass allow_large: true if you expect that.`);
  // Destination: a folder named after the archive unless everything is already in one top folder.
  const stem = basename(file).replace(/(\.tar)?\.[^.]+$/i, '');
  const tops = new Set(wanted.map((e) => e.safe!.split('/')[0]));
  const singleTop = tops.size === 1 && wanted.some((e) => e.safe!.includes('/'));
  let dest: string;
  if (args.output_dir) dest = expandPath(args.output_dir);
  else dest = singleTop ? dirname(file) : join(dirname(file), stem);
  if (!args.output_dir && !args.overwrite) {
    if (!singleTop && existsSync(dest)) dest = numbered(dest);
    else if (singleTop && existsSync(join(dest, [...tops][0]!))) dest = numbered(join(dirname(file), stem));
  }
  mkdirSync(dest, { recursive: true });
  const conflicts = files.filter((e) => existsSync(join(dest, ...e.safe!.split('/'))));
  if (conflicts.length && !args.overwrite) throw new Error(`${conflicts.length} file(s) already exist in ${dest} (${conflicts.slice(0, 3).map((e) => e.safe).join(', ')}). Pass overwrite: true or another output_dir.`);
  const byName = new Map(files.map((e) => [e.name, e]));
  let written = 0;
  let bytes = 0;
  const writeEntry = async (e: Entry, feed: (sink: NodeJS.WritableStream) => Promise<void>) => {
    const target = targetPath(dest, e.safe!);
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.getmcp-partial-${randomBytes(3).toString('hex')}`;
    try {
      await feed(createWriteStream(tmp, { mode: e.mode && e.mode & 0o111 ? 0o755 : 0o644 }));
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
    if (e.mtime && !Number.isNaN(e.mtime.getTime())) try { utimesSync(target, e.mtime, e.mtime); } catch { /* ignore */ }
    written++;
    bytes += e.size;
  };
  for (const e of wanted.filter((x) => x.dir)) mkdirSync(targetPath(dest, e.safe!), { recursive: true });
  if (fmt === 'zip') for (const e of files) await writeEntry(e, (sink) => extractZipEntry(file, e, sink));
  else {
    let budget = total;
    await walkTar(file, fmt === 'tgz', async (e, body) => {
      if (!body) return;
      const mine = byName.get(e.name);
      if (!mine) { body.resume(); await new Promise((r) => body.on('end', r)); return; }
      budget -= e.size;
      if (budget < 0) throw new Error('The archive contents changed while extracting.');
      await writeEntry(mine, (sink) => pipeline(body, sink));
    });
  }
  const notes = [
    skippedUnsafe ? `Skipped ${skippedUnsafe} entr${skippedUnsafe === 1 ? 'y' : 'ies'} with unsafe paths.` : '',
    skippedLinks ? `Skipped ${skippedLinks} link(s).` : '',
    encrypted ? `Skipped ${encrypted} password-protected file(s).` : '',
  ].filter(Boolean);
  const where = singleTop ? join(dest, [...tops][0]!) : dest;
  return { text: `Extracted ${written} file(s), ${humanBytes(bytes)}, to ${where}${fmt === 'zip' ? ' (all CRCs OK)' : ''}.${notes.length ? ` ${notes.join(' ')}` : ''}`, data: { dir: where, files: written, bytes } };
}

async function gzipSingle(file: string, args: ArchiveArgs) {
  if (args.op === 'list' || args.op === 'test') {
    let n = 0;
    await pipeline(createReadStream(file), createGunzip(), new Writable({ write(c: Buffer, _e, cb) { n += c.length; cb(); } }));
    return { text: `${basename(file)}: gzip of one file, ${humanBytes(n)} uncompressed, ${humanBytes(statSync(file).size)} compressed${args.op === 'test' ? ' (CRC OK)' : ''}.`, data: { bytes: n } };
  }
  const outName = basename(file).replace(/\.gz$/i, '') || 'output';
  let target = args.output_dir ? join(expandPath(args.output_dir), outName) : join(dirname(file), outName);
  if (existsSync(target) && !args.overwrite) throw new Error(`${target} already exists. Pass overwrite: true or output_dir.`);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.getmcp-partial`;
  try {
    await pipeline(createReadStream(file), createGunzip(), createWriteStream(tmp));
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { text: `Extracted ${target} (${humanBytes(statSync(target).size)}).`, data: { output_file: target } };
}

async function createArchive(args: ArchiveArgs) {
  if (!args.paths?.length) throw new Error('create needs `paths` (files and folders to archive).');
  const paths = await expandPaths(args.paths);
  const first = paths[0]!;
  let out: string;
  if (args.output_file) out = expandPath(args.output_file);
  else {
    const name = paths.length === 1 ? (statSync(first).isDirectory() ? basename(first) : basename(first, extname(first))) : 'archive';
    out = numbered(join(dirname(first), `${name}.zip`));
  }
  const fmt = formatOf(out);
  if (!fmt) throw new Error(UNSUPPORTED[extname(out).toLowerCase()] ? `getmcp cannot write ${UNSUPPORTED[extname(out).toLowerCase()]} archives. Use .zip or .tar.gz.` : 'output_file must end in .zip, .tar, .tar.gz, .tgz or .gz.');
  if (existsSync(out) && !args.overwrite) throw new Error(`${out} already exists. Pass overwrite: true or another output_file.`);
  const skip = matcher(args.exclude);
  const entries: SourceEntry[] = [];
  let links = 0;
  const names = new Set<string>();
  for (const p of paths) {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) { links++; continue; }
    if (st.isDirectory()) {
      const top = basename(p) || 'root';
      entries.push({ name: top, stat: st });
      const w = walk(p, { junk: args.include_junk, skip: skip ? (r) => skip(`${top}/${r}`) || skip(r) : undefined, dirs: true });
      links += w.links;
      for (const it of w.items) {
        if (it.path === out) continue;
        entries.push({ name: `${top}/${it.rel}`, path: it.path, stat: it.stat });
      }
    } else {
      if (skip?.(basename(p))) continue;
      entries.push({ name: basename(p), path: p, stat: st });
    }
  }
  for (const e of entries) {
    if (names.has(e.name)) throw new Error(`Two items would both be stored as "${e.name}". Put them in folders first, or archive them separately.`);
    names.add(e.name);
  }
  const fileCount = entries.filter((e) => !e.stat.isDirectory()).length;
  if (!fileCount) throw new Error('Nothing to archive (everything was excluded or empty).');
  if (fmt === 'gz' && (entries.length !== 1 || entries[0]!.stat.isDirectory())) throw new Error('.gz holds a single file. Use .tar.gz or .zip for folders or several files.');
  mkdirSync(dirname(out), { recursive: true });
  const tmp = join(dirname(out), `.${basename(out)}.getmcp-partial-${randomBytes(3).toString('hex')}`);
  let r: { bytesIn: number; bytesOut: number; files: number };
  try {
    if (fmt === 'zip') r = await writeZip(tmp, entries, args.level);
    else if (fmt === 'gz') {
      await pipeline(createReadStream(entries[0]!.path!), createGzip({ level: args.level }), createWriteStream(tmp));
      r = { bytesIn: entries[0]!.stat.size, bytesOut: statSync(tmp).size, files: 1 };
    } else r = await writeTar(tmp, entries, fmt === 'tgz', args.level);
    renameSync(tmp, out);
  } finally {
    rmSync(tmp, { force: true });
  }
  const raw = r.bytesIn ? (1 - r.bytesOut / r.bytesIn) * 100 : 0;
  const pct = raw > 99 && raw < 100 ? +raw.toFixed(1) : Math.round(raw);
  return {
    text: `Created ${out}: ${r.files} file(s), ${humanBytes(r.bytesIn)} → ${humanBytes(r.bytesOut)}${r.bytesIn ? ` (${pct >= 0 ? `${pct}% smaller` : `${-pct}% larger`})` : ''}.${links ? ` Skipped ${links} symlink(s).` : ''}${pct < 5 && r.bytesIn > 1e6 ? ' The files were already compressed (photos, videos, PDFs), so the archive is about the same size.' : ''}`,
    data: { output_file: out, files: r.files, bytes_in: r.bytesIn, bytes_out: r.bytesOut },
  };
}

// ---------------------------------------------------------------- file_inspect

const perms = (m: number) => ['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x'].map((c, i) => (m & (1 << (8 - i)) ? c : '-')).join('');

function textInfo(buf: Buffer): { text: boolean; encoding?: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: true, encoding: 'UTF-8 with BOM' };
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: true, encoding: 'UTF-16 LE' };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: true, encoding: 'UTF-16 BE' };
  if (buf.includes(0)) return { text: false };
  let ctrl = 0;
  for (const b of buf) if (b < 9 || (b > 13 && b < 32 && b !== 27)) ctrl++;
  if (ctrl > buf.length * 0.01) return { text: false };
  // Avoid failing on a multi-byte character cut at the end of the sample.
  const body = buf.length === 65536 ? buf.subarray(0, buf.length - 4) : buf;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body);
    return { text: true, encoding: body.every((b) => b < 128) ? 'ASCII' : 'UTF-8' };
  } catch {
    return { text: true, encoding: 'not UTF-8 (probably Windows-1252 or Latin-1)' };
  }
}

function entropy(buf: Buffer): number {
  if (!buf.length) return 0;
  const counts = new Array<number>(256).fill(0);
  for (const b of buf) counts[b]!++;
  let e = 0;
  for (const c of counts) if (c) { const p = c / buf.length; e -= p * Math.log2(p); }
  return e;
}

const fileInspect = defineTool({
  name: 'file_inspect',
  title: 'Inspect a file or folder',
  category: 'files',
  description:
    'Look inside a file or folder. Files: real type from the content (magic bytes) and whether the extension lies, size, ' +
    'dates, permissions, text encoding, line endings and line count, entropy (compressed or encrypted data), ' +
    'executables, symlink target, optional SHA-256. Hex dump of any range. Folders: total size and file count, size by ' +
    'file type, largest files and subfolders, newest and oldest files, empty files and folders.',
  input: {
    path: z.string().describe('File or folder.'),
    op: z.enum(['auto', 'hexdump']).default('auto').describe('auto: file info or folder summary. hexdump: bytes of a file.'),
    offset: z.number().int().min(0).default(0).describe('hexdump: first byte (negative not allowed; use tail via a large offset).'),
    length: z.number().int().min(1).max(65536).default(256).describe('hexdump: number of bytes.'),
    hash: z.boolean().default(false).describe('Also compute the SHA-256 of a file.'),
    top: z.number().int().min(1).max(100).default(15).describe('Folders: how many largest files and types to list.'),
  },
  example: { path: '~/Downloads/invoice.pdf', op: 'auto', offset: 0, length: 256, hash: true, top: 15 },
  selftest: () => ({ path: sample('photo.jpg'), hash: true }),
  async run(args) {
    const p = expandPath(args.path);
    if (!existsSync(p) && !lstatSync(p, { throwIfNoEntry: false })) throw new Error(`Not found: ${p}`);
    const l = lstatSync(p);
    if (args.op === 'hexdump') {
      if (!statSync(p).isFile()) throw new Error('hexdump needs a file.');
      const fd = openSync(p, 'r');
      const buf = Buffer.alloc(args.length);
      const n = readSync(fd, buf, 0, args.length, args.offset);
      closeSync(fd);
      const lines: string[] = [];
      for (let i = 0; i < n; i += 16) {
        const row = buf.subarray(i, Math.min(i + 16, n));
        const hex = [...row].map((b) => b.toString(16).padStart(2, '0'));
        const left = hex.slice(0, 8).join(' ');
        const right = hex.slice(8).join(' ');
        lines.push(`${(args.offset + i).toString(16).padStart(8, '0')}  ${left.padEnd(23)}  ${right.padEnd(23)}  |${[...row].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('')}|`);
      }
      return { text: n ? `${basename(p)}, bytes ${args.offset}–${args.offset + n - 1} of ${statSync(p).size}:\n${lines.join('\n')}` : `Offset ${args.offset} is past the end (${statSync(p).size} bytes).`, data: { hex: buf.subarray(0, n).toString('hex') } };
    }
    if (l.isSymbolicLink() || statSync(p).isFile()) return inspectFile(p, l, args.hash);
    return inspectFolder(p, args.top);
  },
});

async function inspectFile(p: string, l: Stats, hash: boolean) {
  const lines: string[] = [];
  const data: Record<string, unknown> = { path: p };
  if (l.isSymbolicLink()) {
    const target = readlinkSync(p);
    lines.push(`${basename(p)} is a symlink to ${target}${existsSync(p) ? '' : ' (broken: the target does not exist)'}.`);
    data.symlink_target = target;
    if (!existsSync(p)) return { text: lines.join('\n'), data };
  }
  const st = statSync(p);
  const fd = openSync(p, 'r');
  const head = Buffer.alloc(Math.min(st.size, 65536));
  readSync(fd, head, 0, head.length, 0);
  const sampleLen = Math.min(st.size, 1024 * 1024);
  const sampleBuf = Buffer.alloc(sampleLen);
  readSync(fd, sampleBuf, 0, sampleLen, 0);
  closeSync(fd);
  const { fileTypeFromFile } = await import('file-type');
  const ft = st.size ? await fileTypeFromFile(p).catch(() => undefined) : undefined;
  const ext = extname(p).slice(1).toLowerCase();
  const ti = textInfo(head);
  const typeLine = ft ? `${ft.mime} (.${ft.ext})` : ti.text ? `text (${ti.encoding})` : st.size ? 'unknown binary data' : 'empty';
  lines.push(`${basename(p)}: ${typeLine}, ${humanBytes(st.size)}${st.size >= 1024 ? ` (${st.size.toLocaleString('en-US')} bytes)` : ''}`);
  const sameFamily = (a: string, b: string) => a === b || [['jpg', 'jpeg', 'jpe', 'jfif'], ['tif', 'tiff'], ['htm', 'html'], ['mp4', 'm4v', 'm4a', 'mov', 'm4b', '3gp'], ['zip', 'docx', 'xlsx', 'pptx', 'jar', 'apk', 'epub', 'odt', 'ods', 'ipa', 'xpi', 'whl'], ['ogg', 'oga', 'opus', 'ogv'], ['heic', 'heif', 'avif'], ['mkv', 'webm'], ['gz', 'tgz'], ['xml', 'svg', 'plist', 'kml', 'gpx'], ['ts', 'mts', 'm2ts'], ['exe', 'dll', 'msi']].some((g) => g.includes(a) && g.includes(b));
  if (ft && ext && !sameFamily(ft.ext, ext)) lines.push(`⚠ The extension says .${ext}, but the content is ${ft.ext.toUpperCase()}. ${['exe', 'elf', 'mach', 'msi', 'dll'].some((x) => ft.ext.includes(x)) ? 'It is a program disguised as another file type: do not open it.' : `Renaming it to .${ft.ext} may let apps open it.`}`);
  if (!ft && ext && ti.text && ['jpg', 'png', 'pdf', 'zip', 'mp4', 'docx', 'xlsx'].includes(ext)) lines.push(`⚠ The extension says .${ext}, but the content is plain text (maybe an error page saved by a failed download).`);
  const sig = head.subarray(0, 4).toString('latin1');
  if (sig.startsWith('MZ') || sig === '\x7fELF' || [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(head.length >= 4 ? head.readUInt32BE(0) : 0)) lines.push(`Executable program (${sig.startsWith('MZ') ? 'Windows' : sig === '\x7fELF' ? 'Linux' : 'macOS'}).`);
  lines.push(`Modified ${st.mtime.toISOString().replace('T', ' ').slice(0, 19)} UTC; created ${st.birthtime.getTime() ? st.birthtime.toISOString().replace('T', ' ').slice(0, 19) : 'unknown'}${process.platform !== 'win32' ? `; permissions ${perms(st.mode)}${st.mode & 0o111 ? ' (executable)' : ''}` : ''}${basename(p).startsWith('.') ? '; hidden' : ''}`);
  if (ti.text && st.size) {
    const whole = st.size <= 200 * 1024 * 1024 ? readFileSync(p) : head;
    let lf = 0, crlf = 0, cr = 0, longest = 0, cur = 0;
    for (let i = 0; i < whole.length; i++) {
      const b = whole[i]!;
      if (b === 10) { if (whole[i - 1] === 13) crlf++; else lf++; longest = Math.max(longest, cur); cur = 0; }
      else if (b === 13) { if (whole[i + 1] !== 10) { cr++; longest = Math.max(longest, cur); cur = 0; } }
      else cur++;
    }
    longest = Math.max(longest, cur);
    const total = lf + crlf + cr + (whole.length && whole[whole.length - 1] !== 10 ? 1 : 0);
    const endings = [lf && 'LF (Unix/macOS)', crlf && 'CRLF (Windows)', cr && 'CR (old Mac)'].filter(Boolean);
    lines.push(`Text: ${ti.encoding}, ${total.toLocaleString('en-US')} lines${whole === head && st.size > head.length ? ' in the first 64 KB' : ''}, line endings ${endings.length > 1 ? `mixed: ${endings.join(' and ')}` : endings[0] ?? 'none'}, longest line ${longest.toLocaleString('en-US')} characters${whole.length && whole[whole.length - 1] !== 10 ? ', no newline at the end' : ''}.`);
    Object.assign(data, { encoding: ti.encoding, lines: total, line_endings: endings });
  }
  if (!ti.text && st.size > 256) {
    const e = entropy(sampleBuf);
    const verdict = e > 7.9 ? 'random-looking: compressed or encrypted' : e > 7.2 ? 'mostly compressed data' : e < 4 ? 'very repetitive' : 'ordinary binary data';
    lines.push(`Entropy: ${e.toFixed(2)} bits per byte (${verdict}).`);
    data.entropy = +e.toFixed(3);
  }
  if (hash) {
    const h = await sha256(p);
    lines.push(`SHA-256: ${h}`);
    data.sha256 = h;
  }
  Object.assign(data, { size: st.size, mime: ft?.mime, detected_ext: ft?.ext, modified: st.mtime.toISOString() });
  return { text: lines.join('\n'), data };
}

function inspectFolder(root: string, top: number) {
  const w = walk(root, { junk: true, dirs: true });
  const files = w.items.filter((i) => i.stat.isFile());
  const dirs = w.items.filter((i) => i.stat.isDirectory());
  const total = files.reduce((s, f) => s + f.stat.size, 0);
  const byExt = new Map<string, { n: number; size: number }>();
  for (const f of files) {
    const e = extname(f.rel).toLowerCase() || '(no extension)';
    const v = byExt.get(e) ?? { n: 0, size: 0 };
    v.n++;
    v.size += f.stat.size;
    byExt.set(e, v);
  }
  const children = new Map<string, number>();
  for (const f of files) {
    const k = f.rel.includes('/') ? f.rel.split('/')[0]! + '/' : '(files here)';
    children.set(k, (children.get(k) ?? 0) + f.stat.size);
  }
  const nonEmptyDirs = new Set<string>();
  for (const i of w.items) {
    let d = dirname(i.rel);
    while (d && d !== '.') { nonEmptyDirs.add(d.split(sep).join('/')); d = dirname(d); }
  }
  const emptyDirs = dirs.filter((d) => !nonEmptyDirs.has(d.rel));
  const emptyFiles = files.filter((f) => f.stat.size === 0);
  const largest = [...files].sort((a, b) => b.stat.size - a.stat.size).slice(0, top);
  const byTime = [...files].sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
  const pct = (n: number) => (total ? `${Math.round((n / total) * 100)}%` : '0%');
  const lines = [
    `${root}: ${files.length.toLocaleString('en-US')} files in ${dirs.length.toLocaleString('en-US')} folders, ${humanBytes(total)}.`,
    '',
    'By type:',
    ...[...byExt.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, top).map(([e, v]) => `  ${e.padEnd(16)} ${String(v.n).padStart(7)} files  ${humanBytes(v.size).padStart(10)}  ${pct(v.size)}`),
    '',
    'Largest files:',
    ...largest.map((f) => `  ${humanBytes(f.stat.size).padStart(10)}  ${f.rel}`),
  ];
  if (children.size > 1) lines.push('', 'Largest subfolders:', ...[...children.entries()].sort((a, b) => b[1] - a[1]).slice(0, Math.min(top, 10)).map(([k, v]) => `  ${humanBytes(v).padStart(10)}  ${k}  ${pct(v)}`));
  if (byTime.length) lines.push('', `Newest: ${byTime[byTime.length - 1]!.rel} (${byTime[byTime.length - 1]!.stat.mtime.toISOString().slice(0, 10)}); oldest: ${byTime[0]!.rel} (${byTime[0]!.stat.mtime.toISOString().slice(0, 10)}).`);
  const extras = [emptyFiles.length && `${emptyFiles.length} empty file(s)`, emptyDirs.length && `${emptyDirs.length} empty folder(s)`, w.links && `${w.links} symlink(s) not followed`, w.unreadable && `${w.unreadable} item(s) could not be read`].filter(Boolean);
  if (extras.length) lines.push(`${extras.join(', ')}.`);
  lines.push('file_compare with op: duplicates finds duplicate files here.');
  return {
    text: lines.join('\n'),
    data: {
      files: files.length, folders: dirs.length, total_bytes: total,
      by_type: Object.fromEntries([...byExt.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 50)),
      largest: largest.map((f) => ({ path: f.path, size: f.stat.size })),
      empty_files: emptyFiles.slice(0, 500).map((f) => f.path), empty_folders: emptyDirs.slice(0, 500).map((d) => d.path),
    },
  };
}

// ---------------------------------------------------------------- file_compare

const fileCompare = defineTool({
  name: 'file_compare',
  title: 'Compare files and find duplicates',
  category: 'files',
  description:
    'Compare two files (identical? text diff with changed lines, or the first differing byte for binaries), compare two ' +
    'folders (added, removed and changed files by content), or find duplicate files across folders by content (size, ' +
    'then SHA-256) with the space they waste. Reports only; it never deletes anything.',
  input: {
    op: z.enum(['files', 'folders', 'duplicates']).default('files'),
    a: z.string().optional().describe('files/folders: the first file or folder.'),
    b: z.string().optional().describe('files/folders: the second file or folder.'),
    paths: z.array(z.string()).optional().describe('duplicates: folders (or globs) to search.'),
    min_size: z.number().int().min(0).default(1).describe('duplicates: ignore files smaller than this many bytes.'),
    context: z.number().int().min(0).max(20).default(3).describe('files: lines of context in the text diff.'),
    max_lines: z.number().int().min(10).max(5000).default(200).describe('files: longest diff to show.'),
  },
  example: { op: 'duplicates', paths: ['~/Pictures', '~/Downloads'], min_size: 1024, context: 3, max_lines: 200 },
  selftest: () => ({ op: 'files', a: sample('logo.png'), b: sample('product.png') }),
  async run(args) {
    if (args.op === 'duplicates') return duplicates(args.paths ?? [args.a, args.b].filter((x): x is string => !!x), args.min_size);
    if (!args.a || !args.b) throw new Error(`${args.op} needs \`a\` and \`b\`.`);
    const a = expandPath(args.a);
    const b = expandPath(args.b);
    for (const p of [a, b]) if (!existsSync(p)) throw new Error(`Not found: ${p}`);
    if (args.op === 'folders' || (statSync(a).isDirectory() && statSync(b).isDirectory())) return compareFolders(a, b);
    if (!statSync(a).isFile() || !statSync(b).isFile()) throw new Error('op: files needs two files (use op: folders for folders).');
    return compareFiles(a, b, args.context, args.max_lines);
  },
});

async function compareFiles(a: string, b: string, context: number, maxLines: number) {
  const sa = statSync(a).size;
  const sb = statSync(b).size;
  const [ha, hb] = sa === sb ? await Promise.all([sha256(a), sha256(b)]) : ['', ''];
  if (sa === sb && ha === hb) return { text: `Identical: ${basename(a)} and ${basename(b)} have the same content (${humanBytes(sa)}, SHA-256 ${ha.slice(0, 16)}…).`, data: { identical: true, sha256: ha } };
  const heads = [a, b].map((p) => { const fd = openSync(p, 'r'); const buf = Buffer.alloc(Math.min(statSync(p).size, 65536)); readSync(fd, buf, 0, buf.length, 0); closeSync(fd); return buf; });
  const bothText = heads.every((h) => textInfo(h).text) && sa < 20 * 1024 * 1024 && sb < 20 * 1024 * 1024;
  if (bothText) {
    const Diff = await import('diff');
    const ta = readFileSync(a, 'utf8');
    const tb = readFileSync(b, 'utf8');
    const parts = Diff.diffLines(ta, tb, { stripTrailingCr: true });
    let added = 0, removed = 0;
    for (const p of parts) { if (p.added) added += p.count ?? 0; else if (p.removed) removed += p.count ?? 0; }
    const eol = (t: string) => (t.includes('\r\n') ? 'CRLF' : 'LF');
    const eolNote = eol(ta) !== eol(tb) ? ` Line endings also differ (${eol(ta)} vs ${eol(tb)}).` : '';
    if (!added && !removed) return { text: `Same text, different bytes: ${basename(a)} and ${basename(b)} differ only in ${eolNote ? `line endings (${eol(ta)} vs ${eol(tb)})` : 'whitespace at line ends or encoding'}.`, data: { identical: false, added: 0, removed: 0 } };
    const patch = Diff.createTwoFilesPatch(a, b, ta, tb, undefined, undefined, { context, stripTrailingCr: true });
    const pl = patch.split('\n');
    const shown = pl.length > maxLines ? `${pl.slice(0, maxLines).join('\n')}\n… (${pl.length - maxLines} more lines; raise max_lines or use text_diff)` : patch;
    return { text: `Different: ${added} line(s) added, ${removed} removed (${basename(a)} ${humanBytes(sa)} → ${basename(b)} ${humanBytes(sb)}).${eolNote}\n\n${shown}`, data: { identical: false, added, removed } };
  }
  // Binary: first difference.
  const fa = openSync(a, 'r');
  const fb = openSync(b, 'r');
  let first = -1;
  let diffBytes = 0;
  const bufA = Buffer.alloc(1024 * 1024);
  const bufB = Buffer.alloc(1024 * 1024);
  let pos = 0;
  const min = Math.min(sa, sb);
  while (pos < min) {
    const n = Math.min(bufA.length, min - pos);
    readSync(fa, bufA, 0, n, pos);
    readSync(fb, bufB, 0, n, pos);
    for (let i = 0; i < n; i++) if (bufA[i] !== bufB[i]) { if (first < 0) first = pos + i; diffBytes++; }
    pos += n;
  }
  closeSync(fa);
  closeSync(fb);
  const ext = extname(a).toLowerCase();
  const hint = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? ' For a visual difference, use image_compose with op: compare.' : ext === '.pdf' ? ' For PDFs, pdf_compare shows text and visual changes.' : '';
  const where = first >= 0 ? `first difference at byte ${first.toLocaleString('en-US')} (0x${first.toString(16)})` : `the shorter file matches the start of the longer one`;
  return {
    text: `Different binary files: ${basename(a)} ${humanBytes(sa)}, ${basename(b)} ${humanBytes(sb)}; ${where}${sa === sb ? `, ${diffBytes.toLocaleString('en-US')} byte(s) differ` : ''}.${hint}`,
    data: { identical: false, first_difference: first, differing_bytes: sa === sb ? diffBytes : undefined, size_a: sa, size_b: sb },
  };
}

async function compareFolders(a: string, b: string) {
  const wa = walk(a);
  const wb = walk(b);
  const ma = new Map(wa.items.map((i) => [i.rel, i]));
  const mb = new Map(wb.items.map((i) => [i.rel, i]));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  let same = 0;
  for (const [rel, ia] of ma) {
    const ib = mb.get(rel);
    if (!ib) { removed.push(rel); continue; }
    if (ia.stat.size !== ib.stat.size || (await sha256(ia.path)) !== (await sha256(ib.path))) changed.push(rel);
    else same++;
  }
  for (const rel of mb.keys()) if (!ma.has(rel)) added.push(rel);
  const list = (label: string, xs: string[]) => (xs.length ? [`${label} (${xs.length}):`, ...xs.slice(0, 100).map((x) => `  ${x}`), ...(xs.length > 100 ? [`  … and ${xs.length - 100} more`] : [])] : []);
  const text = [
    added.length || removed.length || changed.length ? `${basename(a)} → ${basename(b)}: ${added.length} added, ${removed.length} removed, ${changed.length} changed, ${same} identical.` : `The folders match: all ${same} files are identical.`,
    ...list('Only in the second (added)', added),
    ...list('Only in the first (removed)', removed),
    ...list('Changed', changed),
  ].join('\n');
  return { text, data: { added, removed, changed, same } };
}

async function duplicates(specs: string[], minSize: number) {
  if (!specs.length) throw new Error('duplicates needs `paths` (folders to search).');
  const roots = await expandPaths(specs);
  const files: Walked[] = [];
  for (const r of roots) {
    const st = statSync(r);
    if (st.isDirectory()) files.push(...walk(r).items);
    else if (st.isFile()) files.push({ path: r, rel: basename(r), stat: st });
  }
  const seen = new Set<string>();
  const uniq = files.filter((f) => { const k = `${f.stat.dev}:${f.stat.ino}`; if (seen.has(k) && f.stat.ino) return false; seen.add(k); return f.stat.size >= minSize; });
  const bySize = new Map<number, Walked[]>();
  for (const f of uniq) { const g = bySize.get(f.stat.size) ?? []; g.push(f); bySize.set(f.stat.size, g); }
  const groups: Walked[][] = [];
  for (const g of bySize.values()) {
    if (g.length < 2) continue;
    const byHead = new Map<string, Walked[]>();
    for (const f of g) { const h = await sha256(f.path, 65536); const x = byHead.get(h) ?? []; x.push(f); byHead.set(h, x); }
    for (const hg of byHead.values()) {
      if (hg.length < 2) continue;
      if (hg[0]!.stat.size <= 65536) { groups.push(hg); continue; }
      const byFull = new Map<string, Walked[]>();
      for (const f of hg) { const h = await sha256(f.path); const x = byFull.get(h) ?? []; x.push(f); byFull.set(h, x); }
      for (const fg of byFull.values()) if (fg.length > 1) groups.push(fg);
    }
  }
  groups.sort((x, y) => y[0]!.stat.size * (y.length - 1) - x[0]!.stat.size * (x.length - 1));
  const wasted = groups.reduce((s, g) => s + g[0]!.stat.size * (g.length - 1), 0);
  if (!groups.length) return { text: `No duplicates among ${uniq.length.toLocaleString('en-US')} files.`, data: { groups: [], wasted_bytes: 0 } };
  const lines = [`${groups.length} set(s) of duplicates among ${uniq.length.toLocaleString('en-US')} files; removing the extra copies would free ${humanBytes(wasted)}.`, ''];
  for (const g of groups.slice(0, 50)) {
    const sorted = [...g].sort((x, y) => x.stat.mtimeMs - y.stat.mtimeMs);
    lines.push(`${humanBytes(g[0]!.stat.size)} × ${g.length}:`, ...sorted.map((f, i) => `  ${f.path}${i === 0 ? '  (oldest)' : ''}`));
  }
  if (groups.length > 50) lines.push(`… and ${groups.length - 50} more sets (full list in the data).`);
  lines.push('', 'Nothing was deleted.');
  return { text: lines.join('\n'), data: { wasted_bytes: wasted, groups: groups.map((g) => ({ size: g[0]!.stat.size, files: g.map((f) => f.path) })) } };
}

// ---------------------------------------------------------------- batch_rename

const ILLEGAL = /[<>:"/\\|?*\x00-\x1f]/g;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

function applyCase(s: string, c: string): string {
  const words = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-.]+/).filter(Boolean);
  switch (c) {
    case 'lower': return s.toLowerCase();
    case 'upper': return s.toUpperCase();
    case 'title': return s.toLowerCase().replace(/(^|[\s_\-(])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
    case 'kebab': return words.join('-').toLowerCase();
    case 'snake': return words.join('_').toLowerCase();
    default: return s;
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hms = (d: Date) => `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;

const batchRename = defineTool({
  name: 'batch_rename',
  title: 'Batch rename files',
  category: 'files',
  description:
    'Rename many files at once. Template with tokens {name} {ext} {n} {n:3} {date} {time} {taken} (photo capture date ' +
    'from EXIF) {parent}, find and replace (plain or regex), case (lower, upper, title, kebab, snake), prefix, suffix, ' +
    'new extension, numbering sorted by name, date, capture date or size. Shows a preview first (apply: false); with ' +
    'apply: true it renames safely (no overwrites, swaps handled) and writes an undo file. undo_file reverses a batch.',
  input: {
    files: z.array(z.string()).optional().describe('Files or globs to rename, e.g. ["~/Pictures/trip/*.jpg"].'),
    folder: z.string().optional().describe('Or a folder: every file in it (not subfolders) matching `include`.'),
    include: z.string().default('*').describe('With folder: glob for names to include, e.g. "*.jpg".'),
    template: z.string().optional().describe('New name. Tokens: {name}, {ext} (with dot), {n} or {n:3} (zero-padded), {date}, {time}, {taken}, {parent}. Add {ext} to keep the extension.'),
    find: z.string().optional().describe('Text (or regex with regex: true) to replace in the name, before the extension.'),
    replace: z.string().default('').describe('Replacement for find ($1 groups work with regex).'),
    regex: z.boolean().default(false),
    case: z.enum(['lower', 'upper', 'title', 'kebab', 'snake']).optional().describe('Change the case of the name (not the extension).'),
    prefix: z.string().optional(),
    suffix: z.string().optional().describe('Added before the extension.'),
    extension: z.string().optional().describe('New extension, e.g. "jpg" (renames only; it does not convert the file). "" removes it.'),
    lowercase_ext: z.boolean().default(false).describe('Make extensions lower case (.JPG → .jpg).'),
    sort: z.enum(['name', 'date', 'taken', 'size']).default('name').describe('Order used for {n}.'),
    start: z.number().int().min(0).default(1).describe('First number for {n}.'),
    apply: z.boolean().default(false).describe('false: preview only. true: rename the files.'),
    undo_file: z.string().optional().describe('Path of an undo file written by an earlier batch, to reverse it.'),
  },
  example: { folder: '~/Pictures/trip', include: '*.jpg', template: 'trip-{taken}-{n:3}{ext}', replace: '', regex: false, lowercase_ext: true, sort: 'taken', start: 1, apply: false },
  selftest: () => ({ files: [sample('photo.jpg'), sample('logo.png')], template: '{date}-{n:2}-{name}{ext}', case: 'kebab', apply: false }),
  async run(args) {
    if (args.undo_file) return undo(expandPath(args.undo_file), args.apply);
    let paths: string[];
    if (args.folder) {
      const dir = expandPath(args.folder);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Not a folder: ${dir}`);
      const m = globRe(args.include);
      paths = readdirSync(dir).filter((n) => !JUNK.has(n) && !n.startsWith('.getmcp-rename-') && m.test(n)).map((n) => join(dir, n)).filter((p) => lstatSync(p).isFile());
    } else if (args.files?.length) paths = (await expandPaths(args.files)).filter((p) => lstatSync(p).isFile());
    else throw new Error('Give `files` or `folder` (or undo_file).');
    if (!paths.length) throw new Error('No files to rename.');
    if (paths.length > 10_000) throw new Error(`That is ${paths.length} files; the limit is 10,000 per batch.`);
    if (!args.template && args.find === undefined && !args.case && !args.prefix && !args.suffix && args.extension === undefined && !args.lowercase_ext) throw new Error('Say how to rename: template, find/replace, case, prefix, suffix or extension.');

    const needsTaken = args.sort === 'taken' || args.template?.includes('{taken');
    const taken = new Map<string, Date | undefined>();
    let noExif = 0;
    if (needsTaken) {
      const exifr = (await import('exifr')).default;
      for (const p of paths) {
        let d: Date | undefined;
        try {
          // Capture dates sit in the EXIF block at the start of the file; no need to read whole videos.
          const t = (await exifr.parse(await exifBytes(p, 1024 * 1024), { pick: ['DateTimeOriginal', 'CreateDate'] })) as { DateTimeOriginal?: Date; CreateDate?: Date } | undefined;
          d = t?.DateTimeOriginal ?? t?.CreateDate;
          if (!(d instanceof Date) || Number.isNaN(d.getTime())) d = undefined;
        } catch { /* not an image */ }
        if (!d) noExif++;
        taken.set(p, d);
      }
    }
    const stats = new Map(paths.map((p) => [p, statSync(p)]));
    const when = (p: string) => taken.get(p) ?? stats.get(p)!.mtime;
    const ordered = [...paths].sort((x, y) => {
      if (args.sort === 'date') return stats.get(x)!.mtimeMs - stats.get(y)!.mtimeMs || x.localeCompare(y);
      if (args.sort === 'taken') return when(x).getTime() - when(y).getTime() || x.localeCompare(y);
      if (args.sort === 'size') return stats.get(x)!.size - stats.get(y)!.size || x.localeCompare(y);
      return basename(x).localeCompare(basename(y), undefined, { numeric: true, sensitivity: 'base' });
    });
    const re = args.find !== undefined && args.find !== '' ? (args.regex ? buildRegex(args.find, 'g') : new RegExp(args.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) : undefined;
    const notes = new Set<string>();
    const plan = ordered.map((p, i) => {
      const ext0 = extname(p);
      let stem = basename(p, ext0);
      let ext = ext0;
      if (re) stem = stem.replace(re, args.replace);
      if (args.case) stem = applyCase(stem, args.case);
      if (args.extension !== undefined) ext = args.extension ? `.${args.extension.replace(/^\./, '')}` : '';
      if (args.lowercase_ext) ext = ext.toLowerCase();
      let name: string;
      if (args.template) {
        const st = stats.get(p)!;
        const t = taken.get(p);
        name = args.template.replace(/\{(\w+)(?::(\d+))?\}/g, (m, tok: string, width?: string) => {
          switch (tok) {
            case 'name': return stem;
            case 'ext': return ext;
            case 'n': return String(args.start + i).padStart(width ? Number(width) : 0, '0');
            case 'date': return ymd(st.mtime);
            case 'time': return hms(st.mtime);
            case 'taken': return t ? `${ymd(t)}_${hms(t)}` : `${ymd(st.mtime)}_${hms(st.mtime)}`;
            case 'parent': return basename(dirname(p));
            default: throw new Error(`Unknown token ${m}. Use {name} {ext} {n} {n:3} {date} {time} {taken} {parent}.`);
          }
        });
        if (args.case && !args.template.includes('{name}')) name = applyCase(name, args.case);
      } else name = `${stem}${ext}`;
      if (args.prefix) name = args.prefix + name;
      if (args.suffix) {
        const e = extname(name);
        name = `${name.slice(0, name.length - e.length)}${args.suffix}${e}`;
      }
      if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) { notes.add('Characters not allowed in file names (/ \\ : * ? " < > |) were replaced with "-".'); name = name.replace(ILLEGAL, '-'); }
      name = name.trim().replace(/[. ]+$/, '');
      if (RESERVED.test(name)) { notes.add('Names reserved on Windows (CON, NUL, …) got a "_" prefix.'); name = `_${name}`; }
      if (!name) throw new Error(`The new name for ${basename(p)} would be empty.`);
      if (Buffer.byteLength(name) > 255) throw new Error(`The new name for ${basename(p)} is longer than 255 bytes.`);
      return { from: p, to: join(dirname(p), name) };
    });
    if (needsTaken && noExif) notes.add(`${noExif} file(s) have no EXIF capture date; their modified date was used.`);
    // Conflicts
    const targets = new Map<string, string>();
    const moving = new Set(plan.filter((x) => x.from !== x.to).map((x) => x.from.toLowerCase()));
    const problems: string[] = [];
    for (const x of plan) {
      const k = x.to.toLowerCase();
      if (targets.has(k) && targets.get(k) !== x.from) problems.push(`${basename(x.from)} and ${basename(targets.get(k)!)} would both become ${basename(x.to)}`);
      targets.set(k, x.from);
      if (x.from.toLowerCase() !== k && existsSync(x.to) && !moving.has(k)) problems.push(`${basename(x.to)} already exists`);
    }
    const changes = plan.filter((x) => x.from !== x.to);
    const preview = changes.slice(0, 100).map((x) => `  ${basename(x.from)}  →  ${basename(x.to)}`);
    if (changes.length > 100) preview.push(`  … and ${changes.length - 100} more`);
    const noteText = notes.size ? `\n${[...notes].join(' ')}` : '';
    if (problems.length) return { text: `Cannot rename: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}. Add {n} to the template, or change the pattern.\n\nPreview:\n${preview.join('\n')}${noteText}`, data: { ok: false, problems, plan: changes } };
    if (!changes.length) return { text: `Nothing to change: all ${plan.length} names already match.${noteText}`, data: { ok: true, renamed: 0 } };
    if (!args.apply) return { text: `Preview: ${changes.length} of ${plan.length} file(s) would be renamed. Nothing has changed yet; call again with apply: true.\n\n${preview.join('\n')}${noteText}`, data: { ok: true, applied: false, plan: changes.map((x) => ({ from: x.from, to: x.to })) } };
    const done = renameAll(changes);
    const undoPath = numbered(join(dirname(changes[0]!.from), `.getmcp-rename-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`));
    writeFileSync(undoPath, JSON.stringify({ tool: 'batch_rename', created: new Date().toISOString(), renames: done }, null, 2));
    return { text: `Renamed ${done.length} file(s).\n\n${preview.join('\n')}\n\nTo undo: batch_rename with undo_file: "${undoPath}" and apply: true.${noteText}`, data: { ok: true, applied: true, renamed: done.length, undo_file: undoPath } };
  },
});

/** Rename in two phases through temporary names so that swaps and case-only changes work. */
function renameAll(changes: { from: string; to: string }[]): { from: string; to: string }[] {
  const tag = randomBytes(4).toString('hex');
  const staged: { from: string; tmp: string; to: string }[] = [];
  try {
    for (const x of changes) {
      const tmp = join(dirname(x.from), `.getmcp-tmp-${tag}-${staged.length}`);
      renameSync(x.from, tmp);
      staged.push({ ...x, tmp });
    }
    const done: { from: string; to: string }[] = [];
    for (const s of staged) {
      if (existsSync(s.to)) throw new Error(`${s.to} appeared while renaming; stopped.`);
      renameSync(s.tmp, s.to);
      done.push({ from: s.from, to: s.to });
      s.tmp = '';
    }
    return done;
  } catch (e) {
    // Put back whatever is still under a temporary name.
    for (const s of staged) if (s.tmp && existsSync(s.tmp)) try { renameSync(s.tmp, s.from); } catch { /* leave it */ }
    throw e;
  }
}

function undo(file: string, apply: boolean) {
  if (!existsSync(file)) throw new Error(`Not found: ${file}`);
  const j = JSON.parse(readFileSync(file, 'utf8')) as { tool?: string; renames?: { from: string; to: string }[] };
  if (j.tool !== 'batch_rename' || !Array.isArray(j.renames)) throw new Error('That is not a batch_rename undo file.');
  const back = j.renames.map((r) => ({ from: r.to, to: r.from }));
  const missing = back.filter((r) => !existsSync(r.from));
  const blocked = back.filter((r) => existsSync(r.to) && !back.some((o) => o.from.toLowerCase() === r.to.toLowerCase()));
  if (missing.length || blocked.length) return { text: `Cannot undo: ${missing.length ? `${missing.length} renamed file(s) are gone or renamed again (${missing.slice(0, 3).map((m) => basename(m.from)).join(', ')})` : ''}${missing.length && blocked.length ? '; ' : ''}${blocked.length ? `${blocked.length} original name(s) are taken again` : ''}.`, data: { ok: false } };
  const preview = back.slice(0, 100).map((x) => `  ${basename(x.from)}  →  ${basename(x.to)}`).join('\n');
  if (!apply) return { text: `Preview: undo would rename ${back.length} file(s) back. Call again with apply: true.\n\n${preview}`, data: { ok: true, applied: false } };
  renameAll(back);
  rmSync(file, { force: true });
  return { text: `Undone: ${back.length} file(s) have their original names again.\n\n${preview}`, data: { ok: true, applied: true, renamed: back.length } };
}

export const FILE_TOOLS = [archive, fileInspect, fileCompare, batchRename];
