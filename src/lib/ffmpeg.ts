import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- finding ffmpeg

function works(cmd: string): boolean {
  try {
    return spawnSync(cmd, ['-version'], { stdio: 'ignore', timeout: 15_000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

let ffmpegCache: string | null | undefined;
/**
 * The ffmpeg getmcp uses: GETMCP_FFMPEG, else the copy npm installed (ffmpeg-static), else one on PATH.
 * The bundled copy comes first because its codecs are known.
 */
export function ffmpegPath(): string | undefined {
  if (ffmpegCache !== undefined) return ffmpegCache ?? undefined;
  const env = process.env.GETMCP_FFMPEG?.trim();
  let found: string | undefined;
  if (env) found = works(env) ? env : undefined;
  else {
    try {
      const p = require('ffmpeg-static') as string | null;
      if (p && existsSync(p) && works(p)) found = p;
    } catch {
      /* optional dependency not installed */
    }
    if (!found && works('ffmpeg')) found = 'ffmpeg';
  }
  ffmpegCache = found ?? null;
  return found;
}

let ffprobeCache: string | null | undefined;
/** ffprobe if there is one (GETMCP_FFPROBE, next to ffmpeg, or on PATH). GETMCP_FFPROBE=none turns it off. */
export function ffprobePath(): string | undefined {
  if (ffprobeCache !== undefined) return ffprobeCache ?? undefined;
  const env = process.env.GETMCP_FFPROBE?.trim();
  let found: string | undefined;
  if (env) found = env !== 'none' && works(env) ? env : undefined;
  else {
    const ff = ffmpegPath();
    const exe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const sibling = ff && ff !== 'ffmpeg' ? join(dirname(ff), exe) : undefined;
    if (sibling && existsSync(sibling) && works(sibling)) found = sibling;
    else if (works('ffprobe')) found = 'ffprobe';
  }
  ffprobeCache = found ?? null;
  return found;
}

export const FFMPEG_HELP =
  'ffmpeg was not found. Reinstall getmcp (npm installs a copy), install ffmpeg (macOS: brew install ffmpeg; ' +
  'Windows: winget install ffmpeg; Linux: your package manager) or set GETMCP_FFMPEG to its path.';

/** For a tool's `unavailable`: why media tools cannot run here. */
export const ffmpegUnavailable = (): string | undefined => (ffmpegPath() ? undefined : FFMPEG_HELP);

function need(): string {
  const p = ffmpegPath();
  if (!p) throw new Error(FFMPEG_HELP);
  return p;
}

const listCache = new Map<string, Set<string>>();
function listed(kind: '-encoders' | '-filters'): Set<string> {
  let set = listCache.get(kind);
  if (!set) {
    const r = spawnSync(need(), ['-hide_banner', kind], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    set = new Set<string>();
    for (const line of (r.stdout ?? '').split('\n')) {
      const m = /^\s*[A-Z.|]{3,7}\s+(\S+)\s/.exec(line);
      if (m) set.add(m[1]!);
    }
    listCache.set(kind, set);
  }
  return set;
}
export const hasEncoder = (name: string) => listed('-encoders').has(name);

let versionCache: [number, number] | null | undefined;
/** ffmpeg's major and minor version, or undefined for git builds ("N-…"), which count as newest. */
export function ffmpegVersion(): [number, number] | undefined {
  if (versionCache === undefined) {
    const r = spawnSync(need(), ['-version'], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    const m = /ffmpeg version n?(\d+)\.(\d+)/.exec(r.stdout ?? '');
    versionCache = m ? [Number(m[1]), Number(m[2])] : null;
  }
  return versionCache ?? undefined;
}
export const hasFilter = (name: string) => listed('-filters').has(name);

// ---------------------------------------------------------------- running

/** Longest a single ffmpeg run may take (GETMCP_MEDIA_TIMEOUT, in seconds; default 1 hour). */
const timeoutMs = () => (Number(process.env.GETMCP_MEDIA_TIMEOUT) > 0 ? Number(process.env.GETMCP_MEDIA_TIMEOUT) * 1000 : 3_600_000);

export interface RunOpts {
  /** Collect stdout (for raw audio and images piped out). Capped at maxStdout bytes. */
  stdout?: boolean;
  maxStdout?: number;
  input?: Buffer;
}

/** The useful part of ffmpeg's stderr for an error message. */
function errorText(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(frame=|size=|video:|\[.*\] (Stream|Input|Output|Side data))/.test(l) && !/^(Input|Output) #|^Stream #|^Duration:|^Metadata:|^\w+\s+:/.test(l));
  const tail = lines.slice(-6).join('\n');
  return tail || 'ffmpeg failed without an error message.';
}

/** Run ffmpeg with an argument list (never through a shell). */
export function runFfmpeg(args: string[], o: RunOpts = {}): Promise<{ stderr: string; stdout: Buffer }> {
  const bin = need();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['-hide_banner', '-nostdin', ...args], { windowsHide: true, stdio: [o.input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const chunks: Buffer[] = [];
    let outBytes = 0;
    let tooBig = false;
    const max = o.maxStdout ?? 512 * 1024 * 1024;
    child.stdout!.on('data', (d: Buffer) => {
      if (!o.stdout || tooBig) return;
      outBytes += d.length;
      if (outBytes > max) {
        tooBig = true;
        child.kill('SIGKILL');
        return;
      }
      chunks.push(d);
    });
    child.stderr!.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs());
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start ffmpeg (${bin}): ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (tooBig) return reject(new Error('The decoded output is too large for one call. Try a shorter section.'));
      if (signal === 'SIGKILL') return reject(new Error(`ffmpeg was stopped after ${timeoutMs() / 1000} s. Set GETMCP_MEDIA_TIMEOUT (seconds) to allow longer runs.`));
      if (code !== 0) return reject(new Error(errorText(stderr)));
      resolve({ stderr: stderr.replace(/\r\n?/g, '\n'), stdout: Buffer.concat(chunks) });
    });
    if (o.input) child.stdin!.end(o.input);
  });
}

/**
 * Write through a temporary file next to `out`, then rename, so a failed or interrupted run
 * never leaves a half-written file under the real name.
 */
export async function writeVia<T>(out: string, overwrite: boolean, work: (tmp: string) => Promise<T>): Promise<T> {
  if (existsSync(out) && !overwrite) throw new Error(`${out} already exists. Pass overwrite: true to replace it.`);
  mkdirSync(dirname(out), { recursive: true });
  const ext = extname(out);
  const tmp = join(dirname(out), `.${basename(out, ext)}.getmcp-partial-${randomBytes(4).toString('hex')}${ext}`);
  try {
    const r = await work(tmp);
    if (!existsSync(tmp) || statSync(tmp).size === 0) throw new Error('ffmpeg produced no output. The input may have no stream of the kind requested.');
    renameSync(tmp, out);
    return r;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Escape a value for use inside an ffmpeg filter argument (paths for subtitles, fonts, text files). */
export function filterValue(s: string): string {
  return s.replace(/\\/g, '/').replace(/([:'\[\],;])/g, '\\$1');
}

// ---------------------------------------------------------------- times

/**
 * Parse a time: seconds ("83.5"), clock ("1:23", "01:02:03.5"), units ("1m30s", "90s"),
 * or a percentage of `duration` ("50%"). Negative values count back from the end.
 */
export function parseTime(v: string | number, duration?: number, label = 'time'): number {
  let s = typeof v === 'number' ? String(v) : v.trim();
  let neg = false;
  if (s.startsWith('-')) {
    neg = true;
    s = s.slice(1).trim();
  }
  let t: number;
  if (/^\d+(\.\d+)?%$/.test(s)) {
    if (duration === undefined) throw new Error(`${label} "${v}" is a percentage, but the duration is unknown.`);
    t = (parseFloat(s) / 100) * duration;
  } else if (/^\d+(\.\d+)?$/.test(s)) t = parseFloat(s);
  else if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) t = s.split(':').reduce((acc, p) => acc * 60 + parseFloat(p), 0);
  else if (/^(\d+(\.\d+)?h)?\s*(\d+(\.\d+)?m(?!s))?\s*(\d+(\.\d+)?s)?\s*(\d+ms)?$/i.test(s) && /\d/.test(s)) {
    const g = (re: RegExp) => parseFloat(re.exec(s)?.[1] ?? '0');
    t = g(/(\d+(?:\.\d+)?)h/i) * 3600 + g(/(\d+(?:\.\d+)?)m(?!s)/i) * 60 + g(/(\d+(?:\.\d+)?)s/i) + g(/(\d+)ms/i) / 1000;
  } else throw new Error(`${label} "${v}" is not a time. Use seconds (83.5), a clock time (1:23 or 01:02:03.5) or a percentage (50%).`);
  if (neg) {
    if (duration === undefined) throw new Error(`${label} "${v}" counts from the end, but the duration is unknown.`);
    t = duration - t;
  }
  return Math.max(0, t);
}

/** 83.5 → "1:23.5"; 3725 → "1:02:05". */
export function clock(sec: number, decimals = 1): string {
  if (!Number.isFinite(sec)) return '?';
  const neg = sec < 0;
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  let ss = s.toFixed(decimals);
  if (decimals > 0) ss = ss.replace(/\.?0+$/, '');
  if (parseFloat(ss) < 10) ss = `0${ss}`;
  return `${neg ? '-' : ''}${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${ss}`;
}

// ---------------------------------------------------------------- probing

export interface VideoStream {
  index: number;
  codec: string;
  profile?: string;
  width: number;
  height: number;
  /** Width and height as displayed, after rotation metadata. */
  displayWidth: number;
  displayHeight: number;
  fps?: number;
  pixFmt?: string;
  bitRate?: number;
  rotation?: number;
  hdr?: string;
  isImage?: boolean;
}
export interface AudioStream {
  index: number;
  codec: string;
  profile?: string;
  sampleRate?: number;
  channels?: number;
  layout?: string;
  bitRate?: number;
  language?: string;
}
export interface MediaInfo {
  file: string;
  size: number;
  format: string;
  formatLong?: string;
  duration?: number;
  bitRate?: number;
  tags: Record<string, string>;
  video?: VideoStream;
  audio?: AudioStream;
  streams: { index: number; type: string; codec: string; language?: string; title?: string }[];
  chapters: { start: number; end: number; title?: string }[];
}

const num = (v: unknown) => (v === undefined || v === null || v === '' || v === 'N/A' ? undefined : Number(v));
function rate(r: unknown): number | undefined {
  if (typeof r !== 'string' || !r.includes('/')) return num(r);
  const [a, b] = r.split('/').map(Number);
  return a && b ? a / b : undefined;
}
const IMAGE_CODECS = new Set(['mjpeg', 'png', 'bmp', 'gif', 'webp', 'tiff']);

function normaliseTags(t: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(t ?? {})) if (typeof v === 'string' && v.trim()) out[k.toLowerCase()] = v.trim();
  return out;
}

function finishVideo(v: VideoStream): VideoStream {
  const rot = Math.abs(Math.round(v.rotation ?? 0)) % 180 === 90;
  v.displayWidth = rot ? v.height : v.width;
  v.displayHeight = rot ? v.width : v.height;
  return v;
}

async function probeWithFfprobe(bin: string, file: string): Promise<MediaInfo> {
  const r = spawnSync(bin, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`Not a media file ffmpeg can read: ${(r.stderr || '').trim().split('\n').pop() ?? ''}`.trim());
  const j = JSON.parse(r.stdout) as { format?: Record<string, unknown>; streams?: Record<string, unknown>[]; chapters?: Record<string, unknown>[] };
  const f = j.format ?? {};
  const info: MediaInfo = {
    file,
    size: statSync(file).size,
    format: String(f.format_name ?? 'unknown'),
    formatLong: f.format_long_name as string | undefined,
    duration: num(f.duration),
    bitRate: num(f.bit_rate),
    tags: normaliseTags(f.tags as Record<string, unknown>),
    streams: [],
    chapters: (j.chapters ?? []).map((c) => ({ start: Number(c.start_time), end: Number(c.end_time), title: normaliseTags(c.tags as Record<string, unknown>).title })),
  };
  for (const s of j.streams ?? []) {
    const tags = normaliseTags(s.tags as Record<string, unknown>);
    const type = String(s.codec_type ?? 'data');
    const codec = String(s.codec_name ?? 'unknown');
    info.streams.push({ index: Number(s.index), type, codec, language: tags.language, title: tags.title });
    const disp = (s.disposition ?? {}) as Record<string, number>;
    if (type === 'video' && !info.video && !disp.attached_pic) {
      let rotation = num(tags.rotate);
      for (const sd of (s.side_data_list ?? []) as Record<string, unknown>[]) if (sd.rotation !== undefined) rotation = Number(sd.rotation);
      const transfer = String(s.color_transfer ?? '');
      info.video = finishVideo({
        index: Number(s.index),
        codec,
        profile: s.profile as string | undefined,
        width: Number(s.width),
        height: Number(s.height),
        displayWidth: 0,
        displayHeight: 0,
        fps: rate(s.avg_frame_rate) || rate(s.r_frame_rate),
        pixFmt: s.pix_fmt as string | undefined,
        bitRate: num(s.bit_rate),
        rotation: rotation || undefined,
        hdr: transfer === 'smpte2084' ? 'HDR10/PQ' : transfer === 'arib-std-b67' ? 'HLG' : undefined,
        isImage: IMAGE_CODECS.has(codec) && (!info.duration || info.duration < 0.1 || Number(s.nb_frames) === 1),
      });
    }
    if (type === 'audio' && !info.audio)
      info.audio = {
        index: Number(s.index),
        codec,
        profile: s.profile as string | undefined,
        sampleRate: num(s.sample_rate),
        channels: num(s.channels),
        layout: s.channel_layout as string | undefined,
        bitRate: num(s.bit_rate),
        language: tags.language && tags.language !== 'und' ? tags.language : undefined,
      };
  }
  return info;
}

/** Fallback when there is no ffprobe: parse what `ffmpeg -i` prints. */
async function probeWithFfmpeg(file: string): Promise<MediaInfo> {
  const r = spawnSync(need(), ['-hide_banner', '-nostdin', '-i', file], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  // Windows builds end lines with CRLF; '.' in a regex does not match '\r'.
  const err = (r.stderr ?? '').replace(/\r\n?/g, '\n');
  const inputLine = /^Input #0, ([^,]+(?:,[^,]+)*?), from/m.exec(err);
  if (!inputLine) throw new Error(`Not a media file ffmpeg can read: ${err.trim().split('\n').pop() ?? ''}`.trim());
  const info: MediaInfo = { file, size: statSync(file).size, format: inputLine[1]!.trim(), tags: {}, streams: [], chapters: [] };
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  if (d) info.duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
  const br = /bitrate: (\d+) kb\/s/.exec(err);
  if (br) info.bitRate = Number(br[1]) * 1000;
  // Container metadata: indented "key : value" lines between "Input #0" and the first stream.
  const head = err.slice(err.indexOf('Input #0'), err.search(/^\s*Stream #0/m) >= 0 ? err.search(/^\s*Stream #0/m) : undefined);
  for (const m of head.matchAll(/^ {4}(\w[\w-]*)\s*: (.+)$/gm)) if (m[1]!.toLowerCase() !== 'duration') info.tags[m[1]!.toLowerCase()] = m[2]!.trim();
  for (const m of err.matchAll(/Chapter #\d+:\d+: start (\d+(?:\.\d+)?), end (\d+(?:\.\d+)?)(?:\s+Metadata:\s+title\s*: (.+))?/g))
    info.chapters.push({ start: Number(m[1]), end: Number(m[2]), title: m[3]?.trim() });
  const lines = err.split('\n');
  lines.forEach((line, i) => {
    const m = /Stream #0:(\d+)(?:\[[^\]]*\])?(?:\((\w+)\))?: (Video|Audio|Subtitle|Data|Attachment): (\w+)(?: \(([^)]*)\))?(.*)$/.exec(line);
    if (!m) return;
    const index = Number(m[1]);
    const type = m[3]!.toLowerCase();
    const codec = m[4]!;
    const rest = m[6] ?? '';
    const lang = m[2] && m[2] !== 'und' ? m[2] : undefined;
    const prof = m[5] && !m[5].toLowerCase().includes(codec.slice(0, 3).toLowerCase()) && !/ \/ |0x/.test(m[5]) ? m[5] : undefined;
    info.streams.push({ index, type, codec, language: lang });
    if (type === 'video' && !info.video && !/attached pic/.test(rest)) {
      const size = /, (\d{2,5})x(\d{2,5})/.exec(rest);
      const fps = /, (\d+(?:\.\d+)?) fps/.exec(rest);
      const kbs = /, (\d+) kb\/s/.exec(rest);
      const pix = /^, (\w+)/.exec(rest.replace(/^ \([^)]*\)/, ''));
      let rotation: number | undefined;
      for (let k = i + 1; k < Math.min(lines.length, i + 12) && !/Stream #/.test(lines[k]!); k++) {
        const rm = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(lines[k]!) ?? /^\s+rotate\s*: (-?\d+)/.exec(lines[k]!);
        if (rm) rotation = Number(rm[1]);
      }
      info.video = finishVideo({
        index,
        codec,
        profile: prof,
        width: Number(size?.[1] ?? 0),
        height: Number(size?.[2] ?? 0),
        displayWidth: 0,
        displayHeight: 0,
        fps: fps ? Number(fps[1]) : undefined,
        pixFmt: pix?.[1],
        bitRate: kbs ? Number(kbs[1]) * 1000 : undefined,
        rotation,
        hdr: /smpte2084/.test(rest) ? 'HDR10/PQ' : /arib-std-b67/.test(rest) ? 'HLG' : undefined,
        isImage: IMAGE_CODECS.has(codec) && (!info.duration || info.duration < 0.1),
      });
    }
    if (type === 'audio' && !info.audio) {
      const hz = /, (\d+) Hz/.exec(rest);
      const layout = /Hz, ([\w.()]+)/.exec(rest)?.[1];
      const kbs = /, (\d+) kb\/s/.exec(rest);
      const channels = layout === 'mono' ? 1 : layout === 'stereo' ? 2 : layout ? Number(/^(\d+)/.exec(layout)?.[1] ?? (layout.startsWith('5.1') ? 6 : layout.startsWith('7.1') ? 8 : NaN)) || undefined : undefined;
      info.audio = { index, codec, profile: prof, sampleRate: hz ? Number(hz[1]) : undefined, channels, layout, bitRate: kbs ? Number(kbs[1]) * 1000 : undefined, language: lang };
    }
  });
  return info;
}

/** The parser used when there is no ffprobe (exported for tests). */
export const probeWithoutFfprobe = (file: string) => probeWithFfmpeg(file);

/** Read a media file's format, duration and streams. */
export async function probe(file: string): Promise<MediaInfo> {
  const fp = ffprobePath();
  return fp ? probeWithFfprobe(fp, file) : probeWithFfmpeg(file);
}

/** Probe and insist on a stream of the given kind. */
export async function probeFor(file: string, kind: 'video' | 'audio' | 'any'): Promise<MediaInfo> {
  const info = await probe(file);
  if (kind === 'video' && (!info.video || info.video.isImage)) throw new Error(`${basename(file)} has no video stream${info.audio ? ' (it is audio only)' : ''}.`);
  if (kind === 'audio' && !info.audio) throw new Error(`${basename(file)} has no audio stream.`);
  return info;
}

// ---------------------------------------------------------------- files

export const VIDEO_EXTS = ['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.wmv', '.flv', '.mpg', '.mpeg', '.ts', '.mts', '.m2ts', '.3gp', '.ogv', '.gif'];
export const AUDIO_EXTS = ['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.oga', '.opus', '.wma', '.aiff', '.aif', '.alac', '.amr', '.weba', '.caf'];

const hasGlob = (s: string) => /[*?[\]{}]/.test(s);

/** Expand `file` and `files` (paths or globs) into existing files with one of `exts`. */
export async function resolveMedia(args: { file?: string; files?: string[] }, exts: string[], label = 'media files', max = 200, keepDuplicates = false): Promise<string[]> {
  const { expandPath, resolveInputPath } = await import('./io.js');
  const specs = [...(args.file ? [args.file] : []), ...(args.files ?? [])];
  if (!specs.length) throw new Error(`Give \`file\` or \`files\` (paths or globs).`);
  const out: string[] = [];
  for (const spec of specs) {
    if (hasGlob(spec)) {
      const { glob } = await import('tinyglobby');
      const hits = (await glob(expandPath(spec).replace(/\\/g, '/'), { absolute: true, onlyFiles: true, caseSensitiveMatch: false }))
        .filter((h) => exts.includes(extname(h).toLowerCase()))
        .sort();
      if (!hits.length) throw new Error(`No ${label} match ${spec}.`);
      out.push(...hits);
    } else out.push(resolveInputPath(spec));
  }
  const unique = keepDuplicates ? out : [...new Set(out)];
  if (unique.length > max) throw new Error(`That is ${unique.length} files; the limit is ${max} per call.`);
  return unique;
}

const CODEC_NAMES: Record<string, string> = {
  h264: 'H.264', hevc: 'H.265/HEVC', vp9: 'VP9', vp8: 'VP8', av1: 'AV1', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2', prores: 'ProRes', mjpeg: 'Motion JPEG',
  gif: 'GIF', aac: 'AAC', mp3: 'MP3', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', alac: 'ALAC', ac3: 'AC-3', eac3: 'E-AC-3', pcm_s16le: 'PCM 16-bit',
  pcm_s24le: 'PCM 24-bit', pcm_f32le: 'PCM 32-bit float', wmav2: 'WMA', amr_nb: 'AMR', theora: 'Theora', png: 'PNG', webp: 'WebP',
};
export const codecName = (c: string) => CODEC_NAMES[c] ?? c.toUpperCase();

/** "mov,mp4,m4a,..." → "MP4" when the file's extension is one of the names. */
export function containerName(info: MediaInfo): string {
  const names = info.format.split(',').map((s) => s.trim());
  const ext = extname(info.file).slice(1).toLowerCase();
  const pick = names.find((n) => n === ext) ?? (ext === 'mkv' && names.includes('matroska') ? 'mkv' : names[0]!);
  return ({ matroska: 'MKV', mpegts: 'MPEG-TS', ogg: 'Ogg', wav: 'WAV' } as Record<string, string>)[pick] ?? pick.toUpperCase();
}
