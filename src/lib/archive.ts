/**
 * Small, careful zip and tar readers/writers on top of Node's zlib. They only ever create regular
 * files and folders (never links), keep every path inside the destination, and check CRCs.
 */
import { closeSync, createReadStream, createWriteStream, existsSync, fstatSync, openSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';

// ---------------------------------------------------------------- CRC-32

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const nativeCrc = (zlib as unknown as { crc32?: (d: Uint8Array, v?: number) => number }).crc32;
export function crc32(data: Uint8Array, prev = 0): number {
  if (nativeCrc) return nativeCrc(data, prev);
  let c = ~prev >>> 0;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** Pass-through stream that counts bytes and computes the CRC-32. */
class Meter extends Transform {
  crc = 0;
  bytes = 0;
  constructor(private limit = Infinity) {
    super();
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: (err?: Error | null, data?: Buffer) => void) {
    this.bytes += chunk.length;
    if (this.bytes > this.limit) return cb(new Error('An entry is larger than the archive says. The archive may be corrupt or malicious; extraction stopped.'));
    this.crc = crc32(chunk, this.crc);
    cb(null, chunk);
  }
}

// ---------------------------------------------------------------- path safety

/** Clean an entry name; returns undefined for names that would escape the destination. */
export function safeEntryName(raw: string): string | undefined {
  if (raw.includes('\0')) return undefined;
  let n = raw.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(n) || n.startsWith('/') || n.startsWith('//')) return undefined;
  const parts = n.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) return undefined;
  n = parts.join('/');
  return n || undefined;
}

/** Resolve an entry under `dest`, refusing anything that ends up outside it (including through existing symlinks). */
export function targetPath(dest: string, name: string): string {
  const full = resolve(dest, ...name.split('/'));
  const rel = relative(dest, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Unsafe path in archive: ${name}`);
  // An existing parent that is a symlink could point elsewhere.
  let p = dirname(full);
  while (p.length > dest.length && !existsSync(p)) p = dirname(p);
  if (existsSync(p)) {
    const real = realpathSync(p);
    const realDest = realpathSync(dest);
    if (real !== realDest && !real.startsWith(realDest + sep)) throw new Error(`Unsafe path in archive (through a symlink): ${name}`);
  }
  return full;
}

// ---------------------------------------------------------------- entries

export interface Entry {
  name: string;
  /** Name after cleaning; undefined when unsafe. */
  safe?: string;
  dir: boolean;
  size: number;
  compressed?: number;
  mtime?: Date;
  mode?: number;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  encrypted?: boolean;
  method?: number;
  crc?: number;
  /** zip: offset of the local header. */
  offset?: number;
}

export type ArchiveFormat = 'zip' | 'tar' | 'tgz' | 'gz';

export function formatOf(path: string): ArchiveFormat | undefined {
  const p = path.toLowerCase();
  if (p.endsWith('.zip') || p.endsWith('.jar') || p.endsWith('.epub') || p.endsWith('.docx') || p.endsWith('.xlsx') || p.endsWith('.pptx') || p.endsWith('.apk')) return 'zip';
  if (p.endsWith('.tar.gz') || p.endsWith('.tgz')) return 'tgz';
  if (p.endsWith('.tar')) return 'tar';
  if (p.endsWith('.gz')) return 'gz';
  return undefined;
}

export const UNSUPPORTED: Record<string, string> = {
  '.7z': '7-Zip', '.rar': 'RAR', '.xz': 'xz', '.bz2': 'bzip2', '.zst': 'Zstandard', '.lz': 'lzip', '.lzma': 'LZMA', '.cab': 'CAB', '.iso': 'ISO', '.dmg': 'DMG',
};

// ---------------------------------------------------------------- zip reading

const ZIP_METHODS: Record<number, string> = { 0: 'stored', 8: 'deflate', 9: 'deflate64', 12: 'bzip2', 14: 'LZMA', 93: 'Zstandard', 95: 'xz', 99: 'AES' };

function decodeName(b: Buffer, utf8Flag: boolean): string {
  if (utf8Flag) return b.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return b.toString('latin1');
  }
}

function dosDate(time: number, date: number): Date | undefined {
  if (!date) return undefined;
  return new Date(((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0xf) - 1, date & 0x1f, (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2);
}

function readAt(fd: number, pos: number, len: number): Buffer {
  const b = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, b, got, len - got, pos + got);
    if (!n) break;
    got += n;
  }
  return got === len ? b : b.subarray(0, got);
}

export function readZipEntries(path: string): Entry[] {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const tailLen = Math.min(size, 65_557);
    const tail = readAt(fd, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a zip file, or it is truncated (no central directory).');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      const loc = eocd - 20;
      if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) {
        const recPos = Number(tail.readBigUInt64LE(loc + 8));
        const rec = readAt(fd, recPos, 56);
        if (rec.readUInt32LE(0) === 0x06064b50) {
          count = Number(rec.readBigUInt64LE(32));
          cdSize = Number(rec.readBigUInt64LE(40));
          cdOffset = Number(rec.readBigUInt64LE(48));
        }
      }
    }
    if (cdOffset + cdSize > size) throw new Error('The zip is truncated or corrupt (its directory points past the end of the file).');
    if (cdSize > 512 * 1024 * 1024) throw new Error('The zip directory is unreasonably large.');
    const cd = readAt(fd, cdOffset, cdSize);
    const entries: Entry[] = [];
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('The zip directory is corrupt.');
      const madeBy = cd.readUInt16LE(p + 4) >> 8;
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const time = cd.readUInt16LE(p + 12);
      const date = cd.readUInt16LE(p + 14);
      const crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28);
      const xlen = cd.readUInt16LE(p + 30);
      const clen = cd.readUInt16LE(p + 32);
      const ext = cd.readUInt32LE(p + 38);
      let offset = cd.readUInt32LE(p + 42);
      const name = decodeName(cd.subarray(p + 46, p + 46 + nlen), !!(flags & 0x800));
      // ZIP64 extra field
      let x = p + 46 + nlen;
      const xend = x + xlen;
      while (x + 4 <= xend) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (offset === 0xffffffff) { offset = Number(cd.readBigUInt64LE(q)); q += 8; }
        }
        x += 4 + len;
      }
      const unixMode = madeBy === 3 ? ext >>> 16 : 0;
      const isDir = name.endsWith('/') || name.endsWith('\\') || (ext & 0x10) !== 0 || (unixMode & 0o170000) === 0o040000;
      const isLink = (unixMode & 0o170000) === 0o120000;
      entries.push({
        name,
        safe: safeEntryName(name),
        dir: isDir,
        size: usize,
        compressed: csize,
        mtime: dosDate(time, date),
        mode: unixMode & 0o7777 || undefined,
        kind: isLink ? 'symlink' : isDir ? 'dir' : 'file',
        encrypted: !!(flags & 1),
        method,
        crc,
        offset,
      });
      p += 46 + nlen + xlen + clen;
    }
    return entries;
  } finally {
    closeSync(fd);
  }
}

/** Stream one zip entry's data (decompressed) into `sink`, checking size and CRC. */
export async function extractZipEntry(path: string, e: Entry, sink: NodeJS.WritableStream): Promise<void> {
  if (e.encrypted) throw new Error(`${e.name} is password-protected. getmcp cannot open encrypted zips; use 7-Zip or unzip.`);
  if (e.method !== 0 && e.method !== 8) throw new Error(`${e.name} uses ${ZIP_METHODS[e.method!] ?? `method ${e.method}`} compression, which getmcp cannot read. Use 7-Zip.`);
  const fd = openSync(path, 'r');
  let start: number;
  try {
    const lh = readAt(fd, e.offset!, 30);
    if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`The zip is corrupt (bad local header for ${e.name}).`);
    start = e.offset! + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  } finally {
    closeSync(fd);
  }
  const meter = new Meter(e.size);
  const parts: (NodeJS.ReadableStream | NodeJS.WritableStream)[] = [];
  if (e.compressed) parts.push(createReadStream(path, { start, end: start + e.compressed - 1 }));
  else parts.push((await import('node:stream')).Readable.from([]));
  if (e.method === 8 && e.compressed) parts.push(zlib.createInflateRaw());
  parts.push(meter, sink);
  await (pipeline as (...s: unknown[]) => Promise<void>)(...parts);
  if (meter.bytes !== e.size) throw new Error(`${e.name}: expected ${e.size} bytes, got ${meter.bytes}. The archive is corrupt.`);
  if ((meter.crc >>> 0) !== (e.crc! >>> 0)) throw new Error(`${e.name}: CRC check failed. The archive is corrupt.`);
}

// ---------------------------------------------------------------- zip writing

function dos(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

export interface SourceEntry { name: string; path?: string; stat: Stats }

const STORE_EXTS = /\.(jpe?g|png|gif|webp|avif|heic|mp4|m4v|mov|mkv|webm|mp3|m4a|aac|ogg|opus|flac|zip|gz|tgz|bz2|xz|7z|rar|zst|docx|xlsx|pptx|pdf|woff2?)$/i;

/** Write a zip (with data descriptors) to `out`. Returns totals. */
export async function writeZip(out: string, entries: SourceEntry[], level: number): Promise<{ bytesIn: number; bytesOut: number; files: number }> {
  if (entries.length > 65_534) throw new Error('More than 65,534 entries needs ZIP64, which getmcp does not write. Use .tar.gz instead.');
  const ws = createWriteStream(out);
  let offset = 0;
  let bytesIn = 0;
  let files = 0;
  const central: Buffer[] = [];
  const write = (b: Buffer) =>
    new Promise<void>((res, rej) => {
      offset += b.length;
      if (offset > 0xfffffff0) return rej(new Error('The zip would be over 4 GB, which needs ZIP64. Use .tar.gz instead.'));
      ws.write(b, (err) => (err ? rej(err) : res()));
    });
  try {
    for (const e of entries) {
      const name = Buffer.from(e.stat.isDirectory() ? `${e.name.replace(/\/$/, '')}/` : e.name, 'utf8');
      const { time, date } = dos(e.stat.mtime);
      const isDir = e.stat.isDirectory();
      const method = isDir || level === 0 || STORE_EXTS.test(e.name) || e.stat.size === 0 ? 0 : 8;
      const flags = 0x0800 | (isDir ? 0 : 0x0008);
      const localOffset = offset;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(flags, 6);
      lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(time, 10);
      lh.writeUInt16LE(date, 12);
      lh.writeUInt16LE(name.length, 26);
      await write(Buffer.concat([lh, name]));
      let crc = 0;
      let csize = 0;
      let usize = 0;
      if (!isDir) {
        if (e.stat.size > 0xfffffff0) throw new Error(`${e.name} is over 4 GB, which needs ZIP64. Use .tar.gz instead.`);
        const meter = new Meter();
        const src = createReadStream(e.path!);
        const counter = new Transform({
          transform(chunk: Buffer, _e, cb) {
            csize += chunk.length;
            cb(null, chunk);
          },
        });
        const sink = new (await import('node:stream')).Writable({
          write(chunk: Buffer, _e, cb) {
            write(chunk).then(() => cb(), cb);
          },
        });
        const chain: (Readable | Transform | NodeJS.WritableStream)[] = [src, meter];
        if (method === 8) chain.push(zlib.createDeflateRaw({ level }));
        chain.push(counter, sink);
        await (pipeline as (...s: unknown[]) => Promise<void>)(...chain);
        crc = meter.crc >>> 0;
        usize = meter.bytes;
        bytesIn += usize;
        files++;
        const dd = Buffer.alloc(16);
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(crc, 4);
        dd.writeUInt32LE(csize, 8);
        dd.writeUInt32LE(usize, 12);
        await write(dd);
      }
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE((3 << 8) | 20, 4);
      ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(flags, 8);
      ch.writeUInt16LE(method, 10);
      ch.writeUInt16LE(time, 12);
      ch.writeUInt16LE(date, 14);
      ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(csize, 20);
      ch.writeUInt32LE(usize, 24);
      ch.writeUInt16LE(name.length, 28);
      const mode = isDir ? 0o40755 : 0o100000 | (e.stat.mode & 0o777 || 0o644);
      ch.writeUInt32LE(((mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
      ch.writeUInt32LE(localOffset, 42);
      central.push(ch, name);
    }
    const cd = Buffer.concat(central);
    const cdOffset = offset;
    await write(cd);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    await write(eocd);
  } finally {
    await new Promise<void>((res) => ws.end(() => res()));
  }
  return { bytesIn, bytesOut: offset, files };
}

// ---------------------------------------------------------------- tar

function octal(b: Buffer, off: number, len: number): number {
  // Base-256 for big values (GNU)
  if (b[off]! & 0x80) {
    let v = 0;
    for (let i = off + 1; i < off + len; i++) v = v * 256 + b[i]!;
    return v;
  }
  const s = b.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}
const cstr = (b: Buffer, off: number, len: number) => {
  const sub = b.subarray(off, off + len);
  const z = sub.indexOf(0);
  return (z >= 0 ? sub.subarray(0, z) : sub).toString('utf8');
};

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let p = 0;
  while (p < body.length) {
    const sp = body.indexOf(0x20, p);
    if (sp < 0) break;
    const len = parseInt(body.toString('latin1', p, sp), 10);
    if (!Number.isFinite(len) || len <= 0 || p + len > body.length) break;
    const rec = body.toString('utf8', sp + 1, p + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    p += len;
  }
  return out;
}

/**
 * Walk a tar (optionally gzipped) stream. `onFile` gets each regular file entry and a readable
 * for its body; resolve it after consuming or ignoring the body.
 */
export async function walkTar(path: string, gz: boolean, onEntry: (e: Entry, body: Readable | undefined) => Promise<void>): Promise<void> {
  const { Readable: R, PassThrough } = await import('node:stream');
  const src: NodeJS.ReadableStream = gz ? createReadStream(path).pipe(zlib.createGunzip()) : createReadStream(path);
  let buf: Buffer = Buffer.alloc(0);
  let pending: { remaining: number; pad: number; sink?: InstanceType<typeof PassThrough>; done?: Promise<void>; meta?: 'pax' | 'gnu-name' | 'skip'; collect?: Buffer[] } | undefined;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let zeroBlocks = 0;
  let ended = false;
  const iter = (src as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const more = async () => {
    const r = await iter.next();
    if (r.done) return false;
    buf = buf.length ? Buffer.concat([buf, r.value]) : (r.value as Buffer);
    return true;
  };
  for (;;) {
    if (pending) {
      while (pending.remaining > 0) {
        if (!buf.length && !(await more())) throw new Error('The tar file is truncated.');
        const take = Math.min(pending.remaining, buf.length);
        const chunk = buf.subarray(0, take);
        buf = buf.subarray(take);
        pending.remaining -= take;
        if (pending.sink) {
          if (!pending.sink.write(chunk)) await new Promise((r) => pending!.sink!.once('drain', r));
        } else if (pending.collect) pending.collect.push(Buffer.from(chunk));
      }
      while (buf.length < pending.pad) if (!(await more())) break;
      buf = buf.subarray(Math.min(pending.pad, buf.length));
      if (pending.sink) {
        pending.sink.end();
        await pending.done;
      }
      if (pending.meta === 'pax') pax = { ...pax, ...parsePax(Buffer.concat(pending.collect!)) };
      if (pending.meta === 'gnu-name') longName = Buffer.concat(pending.collect!).toString('utf8').replace(/\0+$/, '');
      pending = undefined;
    }
    while (buf.length < 512) if (!(await more())) { ended = true; break; }
    if (ended && buf.length < 512) break;
    const h = buf.subarray(0, 512);
    buf = buf.subarray(512);
    if (h.every((b) => b === 0)) {
      if (++zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    const sum = octal(h, 148, 8);
    let calc = 0;
    for (let i = 0; i < 512; i++) calc += i >= 148 && i < 156 ? 32 : h[i]!;
    if (sum !== calc) throw new Error('This is not a tar file, or it is corrupt (header checksum mismatch).');
    const type = String.fromCharCode(h[156]!) || '0';
    let size = octal(h, 124, 12);
    const magic = h.toString('latin1', 257, 263);
    const prefix = magic.startsWith('ustar') ? cstr(h, 345, 155) : '';
    let name = cstr(h, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const pad = (512 - (size % 512)) % 512;
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (size > 16 * 1024 * 1024) throw new Error('The tar has an oversized metadata header.');
      pending = { remaining: size, pad, meta: type === 'x' ? 'pax' : type === 'L' ? 'gnu-name' : 'skip', collect: [] };
      if (type === 'g' || type === 'K') pending.meta = 'skip';
      continue;
    }
    if (pax.path) name = pax.path;
    else if (longName) name = longName;
    if (pax.size && /^\d+$/.test(pax.size)) size = Number(pax.size);
    const mtime = new Date((pax.mtime ? parseFloat(pax.mtime) : octal(h, 136, 12)) * 1000);
    const mode = octal(h, 100, 8) & 0o7777;
    pax = {};
    longName = undefined;
    const kind: Entry['kind'] = type === '0' || type === '\0' || type === '7' ? 'file' : type === '5' ? 'dir' : type === '2' || type === '1' ? 'symlink' : 'other';
    const e: Entry = { name, safe: safeEntryName(name), dir: kind === 'dir' || (kind === 'file' && name.endsWith('/') && size === 0), size: kind === 'file' ? size : 0, mtime, mode, kind };
    const bodyPad = (512 - (size % 512)) % 512;
    if (kind === 'file' && !e.dir) {
      const sink = new PassThrough({ highWaterMark: 1024 * 1024 });
      const done = onEntry(e, sink);
      pending = { remaining: size, pad: bodyPad, sink, done };
    } else {
      await onEntry(e, undefined);
      pending = { remaining: size, pad: bodyPad, meta: 'skip' };
    }
    void R;
  }
  if ((src as unknown as { destroy?: () => void }).destroy) (src as unknown as { destroy: () => void }).destroy();
}

function tarHeader(name: string, size: number, mode: number, mtime: Date, type: '0' | '5' | 'x'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(`${(mode & 0o7777).toString(8).padStart(7, '0')}\0`, 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${Math.min(size, 0o77777777777).toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write(`${Math.floor(mtime.getTime() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

/** Write a tar (gzipped when `gz`). */
export async function writeTar(out: string, entries: SourceEntry[], gz: boolean, level: number): Promise<{ bytesIn: number; bytesOut: number; files: number }> {
  let bytesIn = 0;
  let files = 0;
  async function* gen() {
    for (const e of entries) {
      const isDir = e.stat.isDirectory();
      const name = isDir ? `${e.name.replace(/\/$/, '')}/` : e.name;
      const size = isDir ? 0 : e.stat.size;
      const needPax = Buffer.byteLength(name) > 100 || size > 0o77777777777 || /[^\x20-\x7e]/.test(name);
      if (needPax) {
        let recs = paxRecord('path', name);
        if (size > 0o77777777777) recs += paxRecord('size', String(size));
        const body = Buffer.from(recs, 'utf8');
        yield tarHeader('PaxHeader/' + name.slice(-80).replace(/[^\x20-\x7e]/g, '_'), body.length, 0o644, e.stat.mtime, 'x');
        yield body;
        const pad = (512 - (body.length % 512)) % 512;
        if (pad) yield Buffer.alloc(pad);
      }
      yield tarHeader(needPax ? name.replace(/[^\x20-\x7e]/g, '_').slice(-100) : name, size, isDir ? 0o755 : e.stat.mode & 0o777 || 0o644, e.stat.mtime, isDir ? '5' : '0');
      if (!isDir) {
        let n = 0;
        for await (const chunk of createReadStream(e.path!)) {
          n += (chunk as Buffer).length;
          yield chunk as Buffer;
        }
        if (n !== size) throw new Error(`${e.path} changed size while being archived.`);
        bytesIn += n;
        files++;
        const pad = (512 - (size % 512)) % 512;
        if (pad) yield Buffer.alloc(pad);
      }
    }
    yield Buffer.alloc(1024);
  }
  const { Readable: R } = await import('node:stream');
  const stages: (NodeJS.ReadableStream | NodeJS.WritableStream)[] = [R.from(gen())];
  if (gz) stages.push(zlib.createGzip({ level }));
  stages.push(createWriteStream(out));
  await (pipeline as (...s: unknown[]) => Promise<void>)(...stages);
  return { bytesIn, bytesOut: statSync(out).size, files };
}

