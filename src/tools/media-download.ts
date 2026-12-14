import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { humanBytes } from '../lib/image.js';
import { clock, codecName, ffmpegPath, ffmpegUnavailable, hasEncoder, parseTime, probe, runFfmpeg, writeVia } from '../lib/ffmpeg.js';
import { ensureYtdlp, runYtdlp, type YtdlpFound } from '../lib/ytdlp-engine.js';

// ---------------------------------------------------------------- media_download

/** The parts of yt-dlp's info JSON getmcp reads. */
export interface YtInfo {
  _type?: string;
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  upload_date?: string;
  license?: string;
  is_live?: boolean;
  live_status?: string;
  webpage_url?: string;
  url?: string;
  extractor_key?: string;
  filesize_approx?: number;
  formats?: { vcodec?: string; acodec?: string; height?: number; abr?: number; filesize?: number; filesize_approx?: number }[];
  entries?: YtInfo[];
  playlist_count?: number;
}

/** A file name from a title: no path separators, reserved characters or trailing dots; 120 characters at most. */
export function safeName(title: string | undefined, fallback = 'download'): string {
  const s = (title ?? '')
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  const cut = Array.from(s).slice(0, 120).join('').replace(/[ .]+$/, '');
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cut) || !cut ? fallback : cut;
}

/** yt-dlp's format selection for each output. Unknown fields match (the ? in <=?), so direct file links work too. */
export function formatSelector(format: 'mp4' | 'mp3' | 'm4a', maxHeight: number): string {
  if (format !== 'mp4') return 'bestaudio[ext=m4a]/bestaudio/best';
  const h = `[height<=?${maxHeight}]`;
  // H.264 plays everywhere but YouTube stops at 1080p with it; above that take the best codec.
  const compatible = maxHeight <= 1080 ? [`bv*${h}[vcodec^=avc1]+ba[ext=m4a]`, `bv*${h}[ext=mp4]+ba[ext=m4a]`] : [];
  return [...compatible, `bv*${h}+ba`, `b${h}`, 'bv*+ba', 'b'].join('/');
}

/** Arguments every yt-dlp call gets. */
export function baseArgs(y: YtdlpFound): string[] {
  const a = ['--ignore-config', '--no-progress', '--no-color'];
  // yt-dlp 2025.11+ needs a JavaScript runtime for YouTube; Node is right here.
  if (y.version >= '2025.11') a.push('--js-runtimes', `node:${process.execPath}`);
  const ff = ffmpegPath();
  if (ff && ff !== 'ffmpeg') a.push('--ffmpeg-location', ff);
  return a;
}

/** 83.5 → "1m23.5s", for file names (no colons, which Windows forbids). */
export function stamp(t: number): string {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = +(t % 60).toFixed(1);
  const ss = `${sec < 10 ? '0' : ''}${sec}s`;
  return h ? `${h}h${String(m).padStart(2, '0')}m${ss}` : `${m}m${ss}`;
}

function freePath(dir: string, stem: string, ext: string, overwrite: boolean): string {
  let p = join(dir, `${stem}${ext}`);
  if (!overwrite) for (let n = 2; existsSync(p); n++) p = join(dir, `${stem} (${n})${ext}`);
  return p;
}

const describeLicense = (info: YtInfo) =>
  info.license ? `Licence: ${info.license}.` : 'No licence is listed: keep it to what you have the rights to use (your own uploads, permission from the owner, or fair use).';

function summarizeInfo(info: YtInfo): Record<string, unknown> {
  const fm = info.formats ?? [];
  const heights = [...new Set(fm.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height).map((f) => f.height!))].sort((a, b) => b - a);
  const abr = Math.max(0, ...fm.filter((f) => f.acodec && f.acodec !== 'none' && f.abr).map((f) => f.abr!));
  return {
    id: info.id, title: info.title, uploader: info.uploader ?? info.channel, duration: info.duration, upload_date: info.upload_date,
    license: info.license ?? null, live: info.is_live === true || info.live_status === 'is_upcoming', url: info.webpage_url,
    site: info.extractor_key, video_heights: heights, best_audio_kbps: abr ? Math.round(abr) : null,
  };
}

interface Opts {
  format: 'mp4' | 'mp3' | 'm4a';
  max_height: number;
  audio_bitrate: number;
  start?: string | number;
  end?: string | number;
  cover_art: boolean;
  max_size_mb: number;
  overwrite: boolean;
}

/** Download one item (its full info JSON already fetched) and convert it into `out`. */
async function downloadOne(y: YtdlpFound, info: YtInfo, dir: string, outFile: string | undefined, o: Opts): Promise<{ path: string; line: string; data: Record<string, unknown> }> {
  if (info.is_live || info.live_status === 'is_upcoming' || info.live_status === 'is_live') throw new Error(`"${info.title ?? info.id}" is a live stream. Download it after it ends.`);
  const dur = info.duration;
  const s = o.start !== undefined ? parseTime(o.start, dur, 'start') : undefined;
  const e = o.end !== undefined ? parseTime(o.end, dur, 'end') : undefined;
  if (s !== undefined && dur !== undefined && s >= dur) throw new Error(`start ${clock(s)} is past the end (${clock(dur)}).`);
  if (s !== undefined && e !== undefined && e <= s) throw new Error('end must be after start.');
  const clip = s !== undefined || e !== undefined;
  const ext = `.${o.format}`;
  const out = outFile ? (extname(outFile) ? outFile : `${outFile}${ext}`) : freePath(dir, safeName(info.title, info.id) + (clip ? ` (${stamp(s ?? 0)}-${e !== undefined ? stamp(e) : 'end'})` : ''), ext, o.overwrite);
  if (existsSync(out) && !o.overwrite) throw new Error(`${out} already exists. Pass overwrite: true to replace it.`);
  mkdirSync(dir, { recursive: true });

  const tmp = mkdtempSync(join(dir, '.getmcp-download-'));
  try {
    const infoFile = join(tmp, 'info.json');
    writeFileSync(infoFile, JSON.stringify(info));
    const audio = o.format !== 'mp4';
    const args = [
      ...baseArgs(y), '--load-info-json', infoFile, '--no-playlist', '--no-mtime',
      '-f', formatSelector(o.format, o.max_height), '--max-filesize', `${o.max_size_mb}M`,
      '-o', join(tmp, 'media.%(ext)s'), '--print', 'after_move:filepath',
    ];
    if (!audio) args.push('--merge-output-format', 'mp4', '--remux-video', 'mp4');
    if (audio && o.cover_art) args.push('--write-thumbnail', '--convert-thumbnails', 'jpg', '-o', `thumbnail:${join(tmp, 'cover.%(ext)s')}`);
    const printed = (await runYtdlp(y, args)).trim().split(/\r?\n/).filter(Boolean).at(-1);
    const media = printed && existsSync(printed) ? printed : readdirSync(tmp).map((f) => join(tmp, f)).find((f) => /^media\./.test(f.split(/[\\/]/).pop()!) && !f.endsWith('.part'));
    if (!media) throw new Error('yt-dlp finished but left no file.');
    const cover = audio && o.cover_art ? readdirSync(tmp).find((f) => /^cover\.jpe?g$/i.test(f)) : undefined;

    const meta = ['-metadata', `title=${info.title ?? ''}`, '-metadata', `artist=${info.uploader ?? info.channel ?? ''}`, '-metadata', `comment=${info.webpage_url ?? ''}`];
    if (info.upload_date && /^\d{8}$/.test(info.upload_date)) meta.push('-metadata', `date=${info.upload_date.slice(0, 4)}`);
    const seek = [...(s !== undefined ? ['-ss', String(s)] : []), ...(e !== undefined ? ['-to', String(e)] : [])];

    let how: string;
    if (!audio && !clip) {
      // Already an MP4 from yt-dlp: move it into place as is.
      if (existsSync(out) && o.overwrite) rmSync(out, { force: true });
      renameSync(media, out);
      how = 'as downloaded';
    } else {
      await writeVia(out, o.overwrite, async (t) => {
        const a = [...seek, '-i', media];
        if (cover) a.push('-i', join(tmp, cover));
        if (audio) {
          a.push('-map', '0:a:0');
          if (cover) a.push('-map', '1:v:0', '-c:v', o.format === 'mp3' ? 'mjpeg' : 'copy', '-disposition:v:0', 'attached_pic');
          if (o.format === 'mp3') {
            if (!hasEncoder('libmp3lame')) throw new Error('This ffmpeg cannot encode MP3. Use format "m4a".');
            a.push('-c:a', 'libmp3lame', '-b:a', `${o.audio_bitrate}k`, '-id3v2_version', '3');
          } else {
            const src = await probe(media);
            if (!clip && src.audio?.codec === 'aac') a.push('-c:a', 'copy');
            else a.push('-c:a', 'aac', '-b:a', `${o.audio_bitrate}k`);
            a.push('-movflags', '+faststart');
          }
        } else {
          a.push('-map', '0:v:0?', '-map', '0:a:0?');
          if (hasEncoder('libx264')) a.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p');
          a.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');
        }
        a.push(...meta, '-y', t);
        await runFfmpeg(a);
      });
      how = audio ? (o.format === 'mp3' ? `MP3 ${o.audio_bitrate} kbps` : 'M4A') : 'trimmed';
    }
    const got = await probe(out);
    const v = got.video ? `${got.video.width}×${got.video.height} ${codecName(got.video.codec)}, ` : '';
    const line = `${out}: ${clock(got.duration ?? 0)}, ${v}${got.audio ? codecName(got.audio.codec) : 'no audio'}, ${humanBytes(statSync(out).size)} (${how})`;
    return { path: out, line, data: { file: out, size: statSync(out).size, duration: got.duration, ...summarizeInfo(info), formats: undefined } };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const getInfo = async (y: YtdlpFound, url: string, playlist: boolean, maxItems: number): Promise<YtInfo> =>
  JSON.parse(await runYtdlp(y, [...baseArgs(y), '-J', ...(playlist ? ['--yes-playlist', '--flat-playlist', '--playlist-items', `1:${maxItems}`] : ['--no-playlist']), '--', url])) as YtInfo;

export const mediaDownload = defineTool({
  name: 'media_download',
  title: 'Download a video or its audio (YouTube and more)',
  category: 'media',
  description:
    'Save an online video (YouTube, Vimeo, SoundCloud and the other sites yt-dlp supports, or a direct media link) as MP4 video, or as MP3/M4A audio, optionally just a section (start/end). op info shows the title, length, qualities and licence without downloading. Public media only: no sign-ins, private or DRM-protected media. Only download what the user has the right to (their own uploads, Creative Commons or public-domain media, or with permission). Uses the network. Needs yt-dlp: if it is missing, ask the user, then pass install_engine: true.',
  input: {
    url: z.string().url().describe('Page or media address, e.g. a YouTube watch or youtu.be link.'),
    op: z.enum(['download', 'info']).default('download'),
    format: z.enum(['mp4', 'mp3', 'm4a']).default('mp4').describe('mp4: video. mp3 or m4a: audio only.'),
    max_height: z.number().int().min(144).max(4320).default(1080).describe('mp4: highest video height in pixels (1080 = Full HD). H.264 is preferred up to 1080 so it plays everywhere.'),
    audio_bitrate: z.number().int().min(32).max(320).default(192).describe('mp3/m4a: kbps.'),
    start: z.union([z.string(), z.number()]).optional().describe('Keep from this time ("1:23", 83, "1m23s").'),
    end: z.union([z.string(), z.number()]).optional().describe('Keep up to this time; negative counts from the end.'),
    playlist: z.boolean().default(false).describe('For a playlist link, download its items (up to max_items). Default: only the one video.'),
    max_items: z.number().int().min(1).max(50).default(10),
    output_dir: z.string().default('~/Downloads').describe('Folder for the files. Created if missing.'),
    output_file: z.string().optional().describe('Exact path for a single download.'),
    overwrite: z.boolean().default(false).describe('Replace an existing file. Otherwise getmcp numbers the new name.'),
    cover_art: z.boolean().default(true).describe('mp3/m4a: embed the thumbnail as cover art.'),
    max_size_mb: z.number().int().min(1).max(50_000).default(4096).describe('Skip downloads larger than this.'),
    install_engine: z.boolean().default(false).describe('Install yt-dlp into ~/.getmcp/engines if it is missing. Ask the user first.'),
  },
  network: true,
  example: { url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', op: 'download', format: 'mp3', max_height: 1080, audio_bitrate: 192, playlist: false, max_items: 10, output_dir: '~/Downloads', overwrite: false, cover_art: true, max_size_mb: 4096, install_engine: false },
  async run(a) {
    const y = await ensureYtdlp({ install: a.install_engine });
    const installed = a.install_engine && y.source === 'engine' ? `\n(Installed yt-dlp ${y.version} into getmcp's engines folder.)` : '';
    if (a.playlist && (a.start !== undefined || a.end !== undefined)) throw new Error('start/end work on one video at a time. Leave playlist off.');
    if (a.playlist && a.output_file) throw new Error('output_file is for one download. Use output_dir for a playlist.');

    const top = await getInfo(y, a.url, a.playlist, a.max_items);
    const isList = top._type === 'playlist' || Array.isArray(top.entries);

    if (a.op === 'info') {
      if (isList) {
        const items = (top.entries ?? []).slice(0, a.max_items);
        const lines = items.map((it, i) => `${i + 1}. ${it.title ?? it.id}${it.duration ? ` (${clock(it.duration, 0)})` : ''}`);
        return {
          text: `Playlist "${top.title ?? top.id}"${top.uploader ? ` by ${top.uploader}` : ''}: ${top.playlist_count ?? items.length} items.\n${lines.join('\n')}${installed}`,
          data: { playlist: true, title: top.title, count: top.playlist_count ?? items.length, items: items.map((it) => ({ id: it.id, title: it.title, duration: it.duration, url: it.url })) },
        };
      }
      const s = summarizeInfo(top);
      const heights = (s.video_heights as number[]).map((h) => `${h}p`).join(', ');
      return {
        text: [
          `"${top.title}"${s.uploader ? ` by ${s.uploader}` : ''}${top.duration ? `, ${clock(top.duration, 0)}` : ''}${top.upload_date ? `, uploaded ${top.upload_date.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3')}` : ''}.`,
          heights ? `Video: ${heights}.` : 'No separate video qualities listed.',
          s.best_audio_kbps ? `Best audio: about ${s.best_audio_kbps} kbps.` : '',
          s.live ? 'This is a live stream; it can be downloaded after it ends.' : '',
          describeLicense(top),
        ].filter(Boolean).join('\n') + installed,
        data: s,
      };
    }

    if (ffmpegUnavailable()) throw new Error(ffmpegUnavailable());
    const dir = expandPath(a.output_dir);
    const o: Opts = { format: a.format, max_height: a.max_height, audio_bitrate: a.audio_bitrate, start: a.start, end: a.end, cover_art: a.cover_art, max_size_mb: a.max_size_mb, overwrite: a.overwrite };

    if (!isList) {
      const r = await downloadOne(y, top, dir, a.output_file ? expandPath(a.output_file) : undefined, o);
      return { text: `Saved ${r.line}\nFrom "${top.title}"${top.uploader ? ` by ${top.uploader}` : ''}. ${describeLicense(top)}${installed}`, data: r.data };
    }

    const entries = (top.entries ?? []).slice(0, a.max_items);
    if (!entries.length) throw new Error('The playlist has no items getmcp can read.');
    const saved: string[] = [];
    const failed: string[] = [];
    const files: Record<string, unknown>[] = [];
    for (const [i, it] of entries.entries()) {
      const url = it.webpage_url ?? it.url;
      try {
        if (!url) throw new Error('no address');
        const full = await getInfo(y, url, false, 1);
        const r = await downloadOne(y, full, dir, undefined, o);
        saved.push(`${i + 1}. ${r.line}`);
        files.push(r.data);
      } catch (err) {
        failed.push(`${i + 1}. ${it.title ?? it.id}: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    return {
      text: `Playlist "${top.title ?? top.id}": saved ${saved.length} of ${entries.length} into ${dir}.\n${saved.join('\n')}${failed.length ? `\nFailed:\n${failed.join('\n')}` : ''}\nOnly keep what you have the rights to use.${installed}`,
      data: { playlist: true, title: top.title, saved: files, failed },
    };
  },
});

export const MEDIA_DOWNLOAD_TOOLS = [mediaDownload];
