import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { fileSize, getSharp, humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { measureText, svgToPng, wrapText, xml } from '../lib/render.js';
import {
  AUDIO_EXTS, VIDEO_EXTS, type MediaInfo, clock, codecName, containerName, ffmpegUnavailable, filterValue, hasEncoder, hasFilter, parseTime, probe, probeFor,
  resolveMedia, runFfmpeg, writeVia,
} from '../lib/ffmpeg.js';

const mediaIn = {
  file: z.string().optional().describe('Path of the video or audio file.'),
  files: z.array(z.string()).optional().describe('Several files, or glob patterns such as "~/Movies/*.mov".'),
};
const out = {
  output_file: z.string().optional().describe('Where to save the result (one input). Default: next to the input, with a suffix.'),
  output_dir: z.string().optional().describe('Folder for the results. Created if missing.'),
  overwrite: z.boolean().default(false).describe('Allow replacing existing files.'),
};

// ---------------------------------------------------------------- shared

/** Like outputPathFor, but keeps the suffix when output_dir is given (frames need their time in the name). */
function suffixed(input: string, args: { output_file?: string; output_dir?: string; overwrite: boolean }, suffix: string, ext: string, multi: boolean): string {
  if (args.output_file || !args.output_dir) return outputPathFor(input, args, { suffix, ext, multi });
  return outputPathFor(join(expandPath(args.output_dir), basename(input)), { overwrite: args.overwrite }, { suffix, ext, multi });
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const kbps = (b?: number) => (b ? `${Math.round(b / 1000)} kb/s` : undefined);
const khz = (hz?: number) => (hz ? `${+(hz / 1000).toFixed(1)} kHz` : undefined);
const channelsName = (n?: number, layout?: string) => (n === 1 ? 'mono' : n === 2 ? 'stereo' : layout ?? (n ? `${n} channels` : undefined));

function describe(info: MediaInfo): string[] {
  const kind = info.video && !info.video.isImage ? 'video' : info.audio ? 'audio' : info.video?.isImage ? 'image' : 'media';
  const lines = [`${basename(info.file)}: ${containerName(info)} ${kind}${info.duration ? `, ${clock(info.duration)}` : ''}, ${humanBytes(info.size)}${info.bitRate ? `, ${kbps(info.bitRate)} overall` : ''}`];
  const v = info.video;
  if (v) {
    const parts = [`${codecName(v.codec)}${v.profile ? ` (${v.profile})` : ''}`, `${v.displayWidth}×${v.displayHeight}`, v.fps ? `${+v.fps.toFixed(3)} fps` : undefined, v.pixFmt, kbps(v.bitRate), v.hdr];
    lines.push(`Video: ${parts.filter(Boolean).join(', ')}${v.rotation ? ` (stored ${v.width}×${v.height}, rotated ${v.rotation}°)` : ''}`);
  }
  const a = info.audio;
  if (a) lines.push(`Audio: ${[`${codecName(a.codec)}${a.profile && a.profile !== 'unknown' ? ` ${a.profile}` : ''}`, khz(a.sampleRate), channelsName(a.channels, a.layout), kbps(a.bitRate), a.language].filter(Boolean).join(', ')}`);
  const extra = info.streams.filter((s) => s.index !== v?.index && s.index !== a?.index);
  if (extra.length) lines.push(`Other streams: ${extra.map((s) => `${s.type} ${s.codec}${s.language ? ` (${s.language})` : ''}`).join(', ')}`);
  const tagNames: [string, string][] = [['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['date', 'Date'], ['creation_time', 'Created'], ['encoder', 'Encoder'], ['comment', 'Comment']];
  for (const [k, label] of tagNames) if (info.tags[k]) lines.push(`${label}: ${info.tags[k]}`);
  if (info.chapters.length) lines.push(`Chapters: ${info.chapters.length} (${info.chapters.slice(0, 5).map((c) => `${clock(c.start, 0)} ${c.title ?? ''}`.trim()).join('; ')}${info.chapters.length > 5 ? '; …' : ''})`);
  return lines;
}

const locationTag = (info: MediaInfo) => Object.entries(info.tags).find(([k]) => /location|gps|iso6709/i.test(k));

/** Encoder settings for a container. */
export function videoCodecArgs(ext: string, o: { crf?: number; bitrate?: number; audioBitrate?: number; copyAudio?: boolean; noAudio?: boolean }): { args: string[]; note?: string } {
  const args: string[] = [];
  let note: string | undefined;
  if (ext === '.webm') {
    if (!hasEncoder('libvpx-vp9')) throw new Error('This ffmpeg cannot encode WebM (VP9). Save as .mp4 instead.');
    args.push('-c:v', 'libvpx-vp9', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p');
    if (o.bitrate) args.push('-b:v', `${Math.round(o.bitrate)}`);
    else args.push('-crf', String(Math.round((o.crf ?? 23) + 9)), '-b:v', '0');
    if (!o.noAudio) args.push('-c:a', 'libopus', '-b:a', `${o.audioBitrate ?? 128000}`);
  } else {
    if (hasEncoder('libx264')) args.push('-c:v', 'libx264', '-preset', 'medium', '-pix_fmt', 'yuv420p');
    else {
      args.push('-c:v', 'mpeg4', '-pix_fmt', 'yuv420p');
      note = 'This ffmpeg has no H.264 encoder, so MPEG-4 Part 2 was used (bigger files). Install a full ffmpeg for H.264.';
    }
    if (o.bitrate) args.push('-b:v', `${Math.round(o.bitrate)}`, '-maxrate', `${Math.round(o.bitrate * 1.5)}`, '-bufsize', `${Math.round(o.bitrate * 2)}`);
    else if (hasEncoder('libx264')) args.push('-crf', String(o.crf ?? 23));
    else args.push('-q:v', String(Math.max(2, Math.round(((o.crf ?? 23) - 14) / 2))));
    if (!o.noAudio) args.push(...(o.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', `${o.audioBitrate ?? 160000}`]));
    if (ext === '.mp4' || ext === '.mov' || ext === '.m4v') args.push('-movflags', '+faststart');
  }
  return { args, note };
}

const QUALITY_CRF = { high: 19, medium: 23, small: 28 } as const;
const OUT_VIDEO_EXTS = ['.mp4', '.mov', '.mkv', '.webm', '.m4v'];

function audioTempo(speed: number): string[] {
  const f: string[] = [];
  let s = speed;
  while (s > 2) { f.push('atempo=2'); s /= 2; }
  while (s < 0.5) { f.push('atempo=0.5'); s /= 0.5; }
  f.push(`atempo=${+s.toFixed(5)}`);
  return f;
}

function parseVolume(v: string | number): string {
  if (typeof v === 'number') return String(v);
  const s = v.trim();
  if (/^[+-]?\d+(\.\d+)?\s*dB$/i.test(s)) return s.replace(/\s+/g, '');
  if (/^\d+(\.\d+)?%$/.test(s)) return String(parseFloat(s) / 100);
  if (/^\d+(\.\d+)?$/.test(s)) return s;
  throw new Error(`volume "${v}" should be a factor (1.5), a percentage (150%) or decibels ("+6dB").`);
}

const POSITIONS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'] as const;
function placeXY(pos: (typeof POSITIONS)[number], w: string, h: string, margin: string): [string, string] {
  const x = pos.endsWith('left') || pos === 'left' ? margin : pos.endsWith('right') || pos === 'right' ? `W-${w}-${margin}` : `(W-${w})/2`;
  const y = pos.startsWith('top') ? margin : pos.startsWith('bottom') ? `H-${h}-${margin}` : `(H-${h})/2`;
  return [x, y];
}

// ---------------------------------------------------------------- media_inspect

const mediaInspect = defineTool({
  name: 'media_inspect',
  title: 'Inspect audio/video',
  category: 'media',
  description:
    'Read a video or audio file: container, duration, size, bitrate, video codec, resolution, frame rate, rotation, HDR, ' +
    'audio codec, sample rate, channels, tags, chapters and GPS location. `loudness: true` also measures loudness ' +
    '(LUFS, true peak, range) and compares it with podcast and streaming targets.',
  input: {
    ...mediaIn,
    loudness: z.boolean().default(false).describe('Also measure integrated loudness (EBU R128). Decodes the whole audio track.'),
  },
  example: { file: '~/Movies/holiday.mp4', loudness: false },
  selftest: () => ({ file: sample('clip.mp4'), loudness: true }),
  unavailable: ffmpegUnavailable,
  async run(args) {
    const files = await resolveMedia(args, [...VIDEO_EXTS, ...AUDIO_EXTS], 'media files');
    const blocks: string[] = [];
    const data: Record<string, unknown>[] = [];
    for (const f of files) {
      try {
        const info = await probe(f);
        const lines = describe(info);
        const loc = locationTag(info);
        if (loc) lines.push(`Location: ${loc[1]} (GPS). video_edit with remove_metadata: true removes it before sharing.`);
        let loud: Record<string, number> | undefined;
        if (args.loudness && info.audio) {
          const { stderr } = await runFfmpeg(['-i', f, '-map', `0:${info.audio.index}`, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
          const sum = stderr.slice(stderr.lastIndexOf('Summary:'));
          const g = (re: RegExp) => { const m = re.exec(sum); return m ? Number(m[1]) : undefined; };
          const I = g(/I:\s+(-?[\d.]+) LUFS/);
          const LRA = g(/LRA:\s+(-?[\d.]+) LU/);
          const peak = g(/Peak:\s+(-?[\d.]+|-inf) dBFS/);
          if (I !== undefined) {
            loud = { integrated_lufs: I, ...(LRA !== undefined ? { range_lu: LRA } : {}), ...(peak !== undefined ? { true_peak_dbfs: peak } : {}) };
            const verdict = I < -20 ? 'quiet: audio_edit normalize brings it to -16 (podcasts) or -14 LUFS (YouTube, Spotify)' : I > -12 ? 'loud: normalizing to -14 LUFS avoids streaming services turning it down' : 'within the usual -20 to -12 LUFS range';
            lines.push(`Loudness: ${I} LUFS integrated${LRA !== undefined ? `, range ${LRA} LU` : ''}${peak !== undefined ? `, true peak ${peak} dBFS` : ''} (${verdict})${peak !== undefined && peak > -1 ? '. The peak is above -1 dBFS, which can clip after lossy encoding.' : ''}`);
          }
        }
        blocks.push(lines.join('\n'));
        data.push({ ...info, ...(loud ? { loudness: loud } : {}) });
      } catch (e) {
        blocks.push(`${basename(f)}: ${(e as Error).message}`);
      }
    }
    return { text: blocks.join('\n\n'), data: { files: data } };
  },
});

// ---------------------------------------------------------------- video_edit

const RES = { '2160p': 2160, '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480, '360p': 360 } as const;

const editInput = {
    ...mediaIn,
    ...out,
    join: z.boolean().default(false).describe('Join `files` into one video in the given order (sizes are matched to the first clip).'),
    start: z.union([z.string(), z.number()]).optional().describe('Trim: start time (83.5, "1:23", "50%").'),
    end: z.union([z.string(), z.number()]).optional().describe('Trim: end time. Negative counts from the end ("-5" drops the last 5 s).'),
    duration: z.union([z.string(), z.number()]).optional().describe('Trim: length instead of end.'),
    fast_trim: z.boolean().default(false).describe('Trim without re-encoding (instant, but cuts land on the nearest keyframe). Only with start/end alone.'),
    crop: z
      .union([z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() }), z.string()])
      .optional()
      .describe('A box in pixels, or an aspect ratio to crop to from the centre ("9:16", "1:1", "4:5").'),
    resolution: z.enum(['2160p', '1440p', '1080p', '720p', '480p', '360p']).optional().describe('Scale so the short side is this size (never upscales).'),
    width: z.number().int().positive().optional().describe('Target width in pixels (height follows unless also given).'),
    height: z.number().int().positive().optional().describe('Target height in pixels.'),
    fit: z.enum(['contain', 'cover', 'blur', 'stretch']).default('contain').describe('With width and height: pad (contain), crop to fill (cover), blurred-video background (blur) or stretch.'),
    pad_color: z.string().default('black').describe('Padding colour for fit: contain.'),
    rotate: z.union([z.literal(90), z.literal(180), z.literal(270)]).optional().describe('Rotate clockwise by this many degrees.'),
    flip: z.enum(['horizontal', 'vertical']).optional(),
    speed: z.number().min(0.25).max(8).optional().describe('Playback speed (2 = twice as fast, 0.5 = slow motion). Audio keeps its pitch.'),
    reverse: z.boolean().default(false).describe('Play backwards (clips up to 2 minutes).'),
    fps: z.number().positive().max(240).optional().describe('Change the frame rate.'),
    mute: z.boolean().default(false).describe('Remove the audio.'),
    volume: z.union([z.string(), z.number()]).optional().describe('Volume: factor (1.5), percentage ("150%") or decibels ("+6dB").'),
    audio_file: z.string().optional().describe('Music or voice-over to add.'),
    audio_mode: z.enum(['replace', 'mix']).default('replace').describe('Replace the original audio, or mix it underneath.'),
    audio_volume: z.number().min(0).max(4).default(1).describe('Volume of audio_file (0.3 for background music).'),
    overlay_image: z.string().optional().describe('Logo or watermark image to place on the video.'),
    overlay_position: z.enum(POSITIONS).default('bottom-right'),
    overlay_size: z.number().min(0.02).max(1).default(0.15).describe('Overlay width as a fraction of the video width.'),
    overlay_opacity: z.number().min(0).max(1).default(1),
    text: z.string().optional().describe('Text to draw on the video (title, caption, credit).'),
    text_position: z.enum(POSITIONS).default('bottom'),
    text_size: z.number().min(0.01).max(0.3).default(0.05).describe('Text height as a fraction of the video height.'),
    text_color: z.string().default('white'),
    text_box: z.boolean().default(true).describe('Draw a translucent box behind the text so it stays readable.'),
    subtitles_file: z.string().optional().describe('An .srt, .vtt or .ass file to burn into the picture.'),
    remove_metadata: z.boolean().default(false).describe('Strip metadata such as GPS location, device and dates.'),
    quality: z.enum(['high', 'medium', 'small']).default('medium').describe('Encoding quality: high (big), medium, small (compressed).'),
    target_size_mb: z.number().positive().optional().describe('Aim for this file size in MB instead of a quality level (e.g. 25 for email, 8 for Discord).'),
    format: z.enum(['mp4', 'mov', 'mkv', 'webm']).optional().describe('Output container. Default: the output_file extension, else the input format if it is one of these, else MP4.'),
  };
type EditArgs = z.infer<z.ZodObject<typeof editInput>>;

const videoEdit = defineTool({
  name: 'video_edit',
  title: 'Edit video',
  category: 'media',
  description:
    'Edit, convert and compress videos with ffmpeg in one pass: trim, crop (box or aspect ratio such as 9:16), resize or fit ' +
    'into an exact size (pad, crop or blurred background), rotate, flip, speed up or slow down, reverse, change frame rate, ' +
    'mute, change volume, replace or mix in music, add a logo or text, burn in subtitles, strip metadata (GPS), compress by ' +
    'quality or to a target size, convert to MP4, MOV, MKV or WebM, or join several clips (join: true). Never overwrites ' +
    'the input; the result is checked and described.',
  input: editInput,
  example: { file: '~/Movies/talk.mov', start: '0:30', end: '2:15', resolution: '720p', quality: 'small', format: 'mp4' } as never,
  selftest: (dir) => ({ file: sample('clip.mp4'), output_dir: dir, start: 0.5, crop: '1:1', width: 160, speed: 1.5, text: 'getmcp', overlay_image: sample('logo.png'), quality: 'small' }),
  unavailable: ffmpegUnavailable,
  async run(args) {
    const files = await resolveMedia(args, VIDEO_EXTS, 'videos', 200, args.join);
    if (args.join) return joinVideos(files, args);
    const results: string[] = [];
    const errors: string[] = [];
    for (const f of files) {
      try {
        results.push(await editOne(f, args, files.length > 1));
      } catch (e) {
        if (files.length === 1) throw e;
        errors.push(`✗ ${basename(f)}: ${(e as Error).message}`);
      }
    }
    if (files.length === 1) return { text: results[0]!, data: { results } };
    return { text: [`Edited ${results.length} of ${files.length} videos.`, ...results.map((r) => `✓ ${r}`), ...errors].join('\n'), data: { ok: results.length, failed: errors.length } };
  },
});


function outExt(input: string, args: { output_file?: string; format?: string }): string {
  if (args.output_file && extname(args.output_file)) {
    const e = extname(args.output_file).toLowerCase();
    if (!OUT_VIDEO_EXTS.includes(e)) throw new Error(`Cannot write ${e} video. Use .mp4, .mov, .mkv or .webm (GIFs: video_extract).`);
    return e;
  }
  if (args.format) return `.${args.format}`;
  const e = extname(input).toLowerCase();
  return OUT_VIDEO_EXTS.includes(e) ? e : '.mp4';
}

async function editOne(f: string, args: EditArgs, multi: boolean): Promise<string> {
  const info = await probeFor(f, 'video');
  const v = info.video!;
  const dur = info.duration ?? 0;
  const ext = outExt(f, args);
  const outPath = outputPathFor(f, args, { suffix: 'edited', ext, multi });
  const changes: string[] = [];
  const notes: string[] = [];

  // Trim
  const start = args.start !== undefined ? parseTime(args.start, dur, 'start') : 0;
  let end = args.end !== undefined ? parseTime(args.end, dur, 'end') : args.duration !== undefined ? start + parseTime(args.duration, dur, 'duration') : undefined;
  if (end !== undefined && dur) end = Math.min(end, dur);
  if (end !== undefined && end <= start) throw new Error(`The end (${clock(end)}) must be after the start (${clock(start)}).`);
  if (dur && start >= dur) throw new Error(`start ${clock(start)} is past the end of the video (${clock(dur)}).`);
  const trimmed = start > 0 || end !== undefined;
  const span = (end ?? dur) - start;
  if (trimmed) changes.push(`trimmed to ${clock(start)}–${clock(end ?? dur)}`);

  const pre = ['-y'];
  if (start > 0) pre.push('-ss', String(start));
  if (end !== undefined) pre.push('-t', String(end - start));

  // Fast path: stream copy.
  const others = ['crop', 'resolution', 'width', 'height', 'rotate', 'flip', 'speed', 'fps', 'volume', 'audio_file', 'overlay_image', 'text', 'subtitles_file', 'target_size_mb'] as const;
  if (args.fast_trim) {
    const used = others.filter((k) => args[k] !== undefined);
    if (used.length || args.reverse) throw new Error(`fast_trim copies the streams, so it cannot be combined with ${used.join(', ') || 'reverse'}. Drop fast_trim to re-encode.`);
    await writeVia(outPath, args.overwrite, (tmp) =>
      runFfmpeg([...pre, '-i', f, '-map', '0', '-c', 'copy', '-avoid_negative_ts', 'make_zero', ...(args.mute ? ['-an'] : []), ...(args.remove_metadata ? ['-map_metadata', '-1'] : []), tmp]),
    );
    notes.push('Cut without re-encoding, so the start may be up to a few seconds early (nearest keyframe).');
    return finish(f, outPath, info, changes, notes);
  }

  if (args.reverse && span > 120) throw new Error(`reverse holds the whole clip in memory; trim it to 2 minutes or less first (it is ${clock(span)}).`);
  if (v.hdr) notes.push(`The input is ${v.hdr} HDR; the result is SDR and may look flat. Keep the original for HDR displays.`);

  const inputs: string[] = [...pre, '-i', f];
  let nextInput = 1;
  const graph: string[] = [];
  let vl = '[0:v]';
  let n = 0;
  const step = (filter: string) => {
    const label = `[v${n++}]`;
    graph.push(`${vl}${filter}${label}`);
    vl = label;
  };
  let W = v.displayWidth;
  let H = v.displayHeight;

  // Crop
  if (args.crop !== undefined) {
    if (typeof args.crop === 'string') {
      const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(args.crop.trim());
      if (!m) throw new Error(`crop "${args.crop}" should be a box {x, y, width, height} or a ratio like "9:16".`);
      const r = Number(m[1]) / Number(m[2]);
      let cw = W;
      let ch = Math.round(W / r);
      if (ch > H) { ch = H; cw = Math.round(H * r); }
      cw -= cw % 2; ch -= ch % 2;
      step(`crop=${cw}:${ch}:${Math.floor((W - cw) / 2)}:${Math.floor((H - ch) / 2)}`);
      W = cw; H = ch;
      changes.push(`cropped to ${args.crop} (${cw}×${ch})`);
    } else {
      const c = args.crop;
      if (c.x + c.width > W || c.y + c.height > H) throw new Error(`The crop box (${c.x},${c.y} ${c.width}×${c.height}) goes outside the ${W}×${H} frame.`);
      const cw = c.width - (c.width % 2);
      const ch = c.height - (c.height % 2);
      step(`crop=${cw}:${ch}:${c.x}:${c.y}`);
      W = cw; H = ch;
      changes.push(`cropped to ${cw}×${ch} at ${c.x},${c.y}`);
    }
  }

  // Rotate / flip (after crop, before scaling so sizes refer to the result).
  if (args.rotate) {
    step(args.rotate === 90 ? 'transpose=1' : args.rotate === 270 ? 'transpose=2' : 'transpose=1,transpose=1');
    if (args.rotate !== 180) [W, H] = [H, W];
    changes.push(`rotated ${args.rotate}°`);
  }
  if (args.flip) { step(args.flip === 'horizontal' ? 'hflip' : 'vflip'); changes.push(`flipped ${args.flip}`); }

  // Scale / fit
  if (args.width && args.height) {
    const tw = args.width - (args.width % 2);
    const th = args.height - (args.height % 2);
    if (args.fit === 'stretch') step(`scale=${tw}:${th},setsar=1`);
    else if (args.fit === 'cover') step(`scale=${tw}:${th}:force_original_aspect_ratio=increase,crop=${tw}:${th},setsar=1`);
    else if (args.fit === 'contain') step(`scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=${args.pad_color},setsar=1`);
    else {
      const src = vl;
      graph.push(`${src}split=2[bgs${n}][fgs${n}]`);
      graph.push(`[bgs${n}]scale=${tw}:${th}:force_original_aspect_ratio=increase,crop=${tw}:${th},boxblur=20:5,eq=brightness=-0.08[bg${n}]`);
      graph.push(`[fgs${n}]scale=${tw}:${th}:force_original_aspect_ratio=decrease[fg${n}]`);
      graph.push(`[bg${n}][fg${n}]overlay=(W-w)/2:(H-h)/2,setsar=1[v${n}]`);
      vl = `[v${n}]`;
      n++;
    }
    W = tw; H = th;
    changes.push(`fitted to ${tw}×${th} (${args.fit})`);
  } else if (args.width || args.height || args.resolution) {
    let tw: number;
    let th: number;
    if (args.resolution) {
      const short = RES[args.resolution];
      if (Math.min(W, H) <= short) notes.push(`Already ${Math.min(W, H)}p or smaller, so it was not upscaled.`);
      const k = Math.min(1, short / Math.min(W, H));
      tw = Math.round((W * k) / 2) * 2;
      th = Math.round((H * k) / 2) * 2;
    } else if (args.width) {
      tw = args.width - (args.width % 2);
      th = Math.round((H * tw) / W / 2) * 2;
    } else {
      th = args.height! - (args.height! % 2);
      tw = Math.round((W * th) / H / 2) * 2;
    }
    if (tw !== W || th !== H) {
      step(`scale=${tw}:${th}:flags=lanczos,setsar=1`);
      changes.push(`resized to ${tw}×${th}`);
    }
    W = tw; H = th;
  }
  if (W % 2 || H % 2) { step(`crop=${W - (W % 2)}:${H - (H % 2)}`); W -= W % 2; H -= H % 2; }

  // Time
  if (args.speed && args.speed !== 1) { step(`setpts=PTS/${args.speed}`); changes.push(`${args.speed}× speed`); }
  if (args.reverse) { step('reverse'); changes.push('reversed'); }
  if (args.fps) { step(`fps=${args.fps}`); changes.push(`${args.fps} fps`); }

  // Overlays
  if (args.overlay_image) {
    const img = expandPath(args.overlay_image);
    inputs.push('-i', img);
    const idx = nextInput++;
    const ow = Math.max(2, Math.round((W * args.overlay_size) / 2) * 2);
    const margin = Math.round(Math.min(W, H) * 0.03);
    const [x, y] = placeXY(args.overlay_position, 'w', 'h', String(margin));
    graph.push(`[${idx}:v]scale=${ow}:-1,format=rgba,colorchannelmixer=aa=${args.overlay_opacity}[ov${n}]`);
    graph.push(`${vl}[ov${n}]overlay=${x}:${y}:format=auto[v${n}]`);
    vl = `[v${n}]`;
    n++;
    changes.push(`added ${basename(img)} at ${args.overlay_position}`);
  }
  let textTmp: string | undefined;
  if (args.text) {
    // Drawn with resvg and the bundled fonts, so it looks the same with any ffmpeg build.
    const size = Math.max(10, Math.round(H * args.text_size));
    const lines = wrapText(args.text, size, W * 0.86);
    const widths = await Promise.all(lines.map((l) => measureText(l, size, { bold: true })));
    const pad = args.text_box ? Math.round(size * 0.45) : Math.round(size * 0.15);
    const lh = Math.round(size * 1.25);
    const bw = Math.ceil(Math.max(...widths) + pad * 2);
    const bh = Math.ceil(lh * lines.length + pad * 2 - (lh - size) / 2);
    const tspans = lines.map((l, i) => `<text x="${bw / 2}" y="${pad + size * 0.92 + i * lh}" font-size="${size}" font-weight="bold" font-family="DejaVu Sans" fill="${xml(args.text_color)}" text-anchor="middle"${args.text_box ? '' : ' stroke="black" stroke-opacity="0.6" stroke-width="' + Math.max(1, size / 14) + '" paint-order="stroke"'}>${xml(l)}</text>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${bw}" height="${bh}">${args.text_box ? `<rect width="${bw}" height="${bh}" rx="${Math.round(size * 0.25)}" fill="black" fill-opacity="0.5"/>` : ''}${tspans}</svg>`;
    const { png } = await svgToPng(svg);
    textTmp = join(tmpdir(), `getmcp-text-${process.pid}-${Date.now()}.png`);
    writeFileSync(textTmp, png);
    inputs.push('-i', textTmp);
    const idx = nextInput++;
    const margin = Math.round(H * 0.05);
    const [x, y] = placeXY(args.text_position, 'w', 'h', String(margin));
    graph.push(`${vl}[${idx}:v]overlay=${x}:${y}:format=auto[v${n}]`);
    vl = `[v${n}]`;
    n++;
    changes.push('added text');
  }
  if (args.subtitles_file) {
    if (!hasFilter('subtitles')) throw new Error('This ffmpeg was built without libass, so it cannot burn in subtitles.');
    const sub = expandPath(args.subtitles_file);
    step(`subtitles='${filterValue(sub)}'`);
    changes.push(`burned in ${basename(sub)}`);
  }

  // Audio
  let al: string | undefined = info.audio && !args.mute ? `[0:${info.audio.index}]` : undefined;
  let audioFiltered = false;
  const aStep = (filter: string) => {
    if (!al) return;
    const label = `[a${n++}]`;
    graph.push(`${al}${filter}${label}`);
    al = label;
    audioFiltered = true;
  };
  if (args.mute) changes.push('muted');
  if (args.speed && args.speed !== 1) aStep(audioTempo(args.speed).join(','));
  if (args.reverse) aStep('areverse');
  if (args.volume !== undefined) { aStep(`volume=${parseVolume(args.volume)}`); if (al) changes.push(`volume ${args.volume}`); }
  if (args.audio_file) {
    const af = expandPath(args.audio_file);
    await probeFor(af, 'audio');
    inputs.push('-stream_loop', '-1', '-i', af);
    const idx = nextInput++;
    const outLen = span / (args.speed ?? 1);
    graph.push(`[${idx}:a]volume=${args.audio_volume},atrim=0:${outLen.toFixed(3)},afade=t=out:st=${Math.max(0, outLen - 1.5).toFixed(3)}:d=1.5[m${n}]`);
    if (args.audio_mode === 'mix' && al) {
      graph.push(`${al}[m${n}]amix=inputs=2:duration=first:normalize=0[a${n}]`);
    } else graph.push(`[m${n}]anull[a${n}]`);
    al = `[a${n}]`;
    n++;
    audioFiltered = true;
    changes.push(`${args.audio_mode === 'mix' && info.audio && !args.mute ? 'mixed in' : 'set the audio to'} ${basename(af)}`);
  }

  // Encoding
  let bitrate: number | undefined;
  const audioBitrate = 128_000;
  if (args.target_size_mb) {
    const outDur = span / (args.speed ?? 1);
    const total = (args.target_size_mb * 8 * 1024 * 1024 * 0.96) / outDur;
    bitrate = total - (al ? audioBitrate : 0);
    if (bitrate < 80_000) throw new Error(`${args.target_size_mb} MB is too small for ${clock(outDur)} of video. Allow at least ${Math.ceil(((80_000 + audioBitrate) * outDur) / 8 / 1024 / 1024 / 0.96)} MB, or trim it.`);
    changes.push(`compressed towards ${args.target_size_mb} MB`);
  } else if (args.quality !== 'medium') changes.push(`${args.quality} quality`);
  const copyAudio = !!al && !audioFiltered && al.startsWith('[0:') && ext !== '.webm' && ['aac', 'mp3'].includes(info.audio!.codec);
  const codec = videoCodecArgs(ext, { crf: QUALITY_CRF[args.quality], bitrate, audioBitrate, copyAudio, noAudio: !al });
  if (codec.note) notes.push(codec.note);
  if (args.remove_metadata) changes.push('removed metadata');

  const fc = graph.length ? ['-filter_complex', graph.join(';')] : [];
  const maps = [...(graph.length ? ['-map', vl] : ['-map', '0:v:0']), ...(al ? ['-map', al.startsWith('[0:') && !graph.some((g) => g.startsWith(al!)) ? al.slice(1, -1) : al] : [])];
  const meta = args.remove_metadata ? ['-map_metadata', '-1', '-map_chapters', '-1'] : ['-map_metadata', '0'];
  try {
    await writeVia(outPath, args.overwrite, (tmp) => runFfmpeg([...inputs, ...fc, ...maps, ...codec.args, ...meta, ...(al ? [] : ['-an']), '-shortest', tmp]));
  } finally {
    if (textTmp) rmSync(textTmp, { force: true });
  }
  if (!changes.length) changes.push('re-encoded');
  return finish(f, outPath, info, changes, notes, args.target_size_mb);
}

async function finish(input: string, outPath: string, before: MediaInfo, changes: string[], notes: string[], target?: number): Promise<string> {
  const after = await probe(outPath);
  const v = after.video;
  const size = after.size;
  let line = `Saved ${outPath} (${clock(after.duration ?? 0)}${v ? `, ${v.displayWidth}×${v.displayHeight}, ${codecName(v.codec)}` : ''}${after.audio ? `, ${codecName(after.audio.codec)} audio` : ', no audio'}, ${humanBytes(size)}; was ${humanBytes(before.size)}). ${cap(changes.join(', '))}.`;
  if (target && size > target * 1024 * 1024 * 1.03) line += ` It came out at ${humanBytes(size)}, above the ${target} MB target; try a lower resolution as well.`;
  if (notes.length) line += ` ${notes.join(' ')}`;
  void input;
  return line;
}

async function joinVideos(files: string[], args: EditArgs) {
  if (files.length < 2) throw new Error('join needs at least two videos in `files`.');
  const allowed = ['quality', 'target_size_mb', 'format', 'output_file', 'output_dir', 'overwrite', 'remove_metadata', 'join', 'files', 'file', 'fit', 'pad_color', 'fast_trim', 'mute', 'reverse'];
  const extra = Object.entries(args).filter(([k, val]) => val !== undefined && !allowed.includes(k) && !(typeof val === 'boolean' && val === false));
  const defaults = new Set(['fit', 'pad_color', 'overlay_position', 'overlay_size', 'overlay_opacity', 'text_position', 'text_size', 'text_color', 'text_box', 'audio_mode', 'audio_volume']);
  const bad = extra.filter(([k]) => !defaults.has(k)).map(([k]) => k);
  if (bad.length) throw new Error(`join only combines clips (with quality, target_size_mb and format). Edit the result in a second call for: ${bad.join(', ')}.`);
  const infos = await Promise.all(files.map((f) => probeFor(f, 'video')));
  const first = infos[0]!.video!;
  const W = first.displayWidth - (first.displayWidth % 2);
  const H = first.displayHeight - (first.displayHeight % 2);
  const fps = Math.min(60, Math.round(first.fps ?? 30));
  const ext = outExt(files[0]!, args);
  const outPath = args.output_file ? outputPathFor(files[0]!, args, { suffix: 'joined', ext, multi: false }) : outputPathFor(files[0]!, { ...args, output_file: undefined }, { suffix: 'joined', ext, multi: false });
  const inputs: string[] = ['-y'];
  const graph: string[] = [];
  const total = infos.reduce((s, i) => s + (i.duration ?? 0), 0);
  files.forEach((f) => inputs.push('-i', f));
  let extraIdx = files.length;
  const mute = args.mute;
  const parts: string[] = [];
  infos.forEach((info, i) => {
    graph.push(`[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${args.pad_color},setsar=1,fps=${fps},format=yuv420p[v${i}]`);
    if (!mute) {
      if (info.audio) graph.push(`[${i}:${info.audio.index}]aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
      else {
        inputs.push('-f', 'lavfi', '-t', String(info.duration ?? 1), '-i', 'anullsrc=r=48000:cl=stereo');
        graph.push(`[${extraIdx++}:a]anull[a${i}]`);
      }
    }
    parts.push(mute ? `[v${i}]` : `[v${i}][a${i}]`);
  });
  graph.push(`${parts.join('')}concat=n=${files.length}:v=1:a=${mute ? 0 : 1}[vout]${mute ? '' : '[aout]'}`);
  let bitrate: number | undefined;
  if (args.target_size_mb) bitrate = (args.target_size_mb * 8 * 1024 * 1024 * 0.96) / total - (mute ? 0 : 128_000);
  if (bitrate !== undefined && bitrate < 80_000) throw new Error(`${args.target_size_mb} MB is too small for ${clock(total)} of video.`);
  const codec = videoCodecArgs(ext, { crf: QUALITY_CRF[args.quality], bitrate, noAudio: mute });
  await writeVia(outPath, args.overwrite, (tmp) =>
    runFfmpeg([...inputs, '-filter_complex', graph.join(';'), '-map', '[vout]', ...(mute ? ['-an'] : ['-map', '[aout]']), ...codec.args, ...(args.remove_metadata ? ['-map_metadata', '-1'] : []), tmp]),
  );
  const after = await probe(outPath);
  const resized = infos.filter((i) => i.video!.displayWidth !== first.displayWidth || i.video!.displayHeight !== first.displayHeight).length;
  return {
    text: `Joined ${files.length} clips into ${outPath} (${clock(after.duration ?? 0)}, ${W}×${H}, ${fps} fps, ${humanBytes(after.size)}).${resized ? ` ${resized} clip(s) of another size were scaled and padded to match the first.` : ''}${codec.note ? ` ${codec.note}` : ''}`,
    data: { output_file: outPath, duration: after.duration, clips: files },
  };
}

// ---------------------------------------------------------------- video_extract

const videoExtract = defineTool({
  name: 'video_extract',
  title: 'Extract from video',
  category: 'media',
  description:
    'Get things out of a video: a frame at a time ("1:23" or "50%"), frames every N seconds or N evenly spaced frames, a ' +
    'representative thumbnail, a contact sheet (grid of frames with timestamps), the audio track (MP3, M4A, WAV, FLAC, ' +
    'Opus; copied without re-encoding when possible), or an animated GIF/WebP of a section with an optimised palette.',
  input: {
    file: z.string().describe('Path of the video.'),
    what: z.enum(['frame', 'frames', 'thumbnail', 'contact_sheet', 'audio', 'gif', 'webp']).describe('What to extract.'),
    at: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional().describe('frame/thumbnail: time(s), e.g. "0:05", 12.5, "50%". Default: 10% in.'),
    every: z.union([z.string(), z.number()]).optional().describe('frames: one frame every this many seconds.'),
    count: z.number().int().min(1).max(500).optional().describe('frames: this many evenly spaced frames; contact_sheet: frames in the grid (default 12).'),
    columns: z.number().int().min(1).max(12).default(4).describe('contact_sheet: columns.'),
    start: z.union([z.string(), z.number()]).optional().describe('gif/webp/audio/frames: start of the section.'),
    end: z.union([z.string(), z.number()]).optional().describe('gif/webp/audio/frames: end of the section.'),
    duration: z.union([z.string(), z.number()]).optional().describe('Length of the section instead of end.'),
    width: z.number().int().positive().max(4096).optional().describe('Width of frames, thumbnails or GIFs (GIF default 480).'),
    gif_fps: z.number().min(1).max(50).default(12).describe('gif/webp: frames per second.'),
    loop: z.boolean().default(true).describe('gif/webp: loop forever.'),
    image_format: z.enum(['png', 'jpg', 'webp']).default('jpg').describe('frame/frames/thumbnail/contact_sheet format when output_file has no extension.'),
    audio_format: z.enum(['mp3', 'm4a', 'wav', 'flac', 'opus', 'ogg']).optional().describe('audio: format. Default: copy the track as is when possible, else MP3.'),
    ...out,
  },
  example: { file: '~/Movies/talk.mp4', what: 'gif', start: '1:02', duration: 4, width: 480 } as never,
  selftest: (dir) => ({ file: sample('clip.mp4'), what: 'contact_sheet', count: 4, columns: 2, output_dir: dir }),
  unavailable: ffmpegUnavailable,
  async run(args) {
    const f = (await resolveMedia({ file: args.file }, VIDEO_EXTS, 'videos'))[0]!;
    const info = await probe(f);
    const dur = info.duration ?? 0;
    const start = args.start !== undefined ? parseTime(args.start, dur, 'start') : 0;
    let end = args.end !== undefined ? parseTime(args.end, dur, 'end') : args.duration !== undefined ? start + parseTime(args.duration, dur, 'duration') : undefined;
    if (end !== undefined && dur) end = Math.min(end, dur);
    if (end !== undefined && end <= start) throw new Error('The end must be after the start.');
    const section = (end ?? dur) - start;
    const sectionArgs = [...(start ? ['-ss', String(start)] : []), ...(end !== undefined ? ['-t', String(end - start)] : [])];
    const scale = args.width ? `scale=${args.width}:-2:flags=lanczos` : undefined;
    const imgExt = args.output_file && extname(args.output_file) ? extname(args.output_file).toLowerCase() : `.${args.image_format}`;
    const imgCodec = (e: string) => (e === '.png' ? [] : e === '.webp' ? ['-c:v', 'libwebp', '-quality', '85'] : ['-q:v', '2']);

    if (args.what === 'audio') {
      const a = (await probeFor(f, 'audio')).audio!;
      const copyExt: Record<string, string> = { aac: '.m4a', mp3: '.mp3', opus: '.opus', vorbis: '.ogg', flac: '.flac', alac: '.m4a' };
      const ext = args.output_file && extname(args.output_file) ? extname(args.output_file).toLowerCase() : args.audio_format ? `.${args.audio_format}` : copyExt[a.codec] ?? '.mp3';
      const copy = copyExt[a.codec] === ext || (ext === '.m4a' && a.codec === 'aac');
      const enc: Record<string, string[]> = {
        '.mp3': ['-c:a', 'libmp3lame', '-q:a', '2'], '.m4a': ['-c:a', 'aac', '-b:a', '192k'], '.wav': ['-c:a', 'pcm_s16le'], '.flac': ['-c:a', 'flac'],
        '.opus': ['-c:a', 'libopus', '-b:a', '128k'], '.ogg': ['-c:a', 'libvorbis', '-q:a', '5'],
      };
      if (!copy && !enc[ext]) throw new Error(`Cannot write ${ext} audio. Use mp3, m4a, wav, flac, opus or ogg.`);
      const outPath = outputPathFor(f, args, { suffix: 'audio', ext, multi: false });
      await writeVia(outPath, args.overwrite, (tmp) => runFfmpeg(['-y', ...sectionArgs, '-i', f, '-map', `0:${a.index}`, '-vn', ...(copy ? ['-c:a', 'copy'] : enc[ext]!), tmp]));
      const after = await probe(outPath);
      return { text: `Saved ${outPath} (${clock(after.duration ?? 0)}, ${codecName(after.audio!.codec)}, ${humanBytes(after.size)})${copy ? ', copied without re-encoding' : ''}.`, data: { output_file: outPath } };
    }

    if (args.what === 'gif' || args.what === 'webp') {
      await probeFor(f, 'video');
      const len = section;
      if (len > 60) throw new Error(`That section is ${clock(len)}. GIFs over a minute get huge; give start and duration (a few seconds), or use video_edit for a video.`);
      const w = args.width ?? Math.min(480, info.video!.displayWidth);
      const ext = args.what === 'gif' ? '.gif' : '.webp';
      const outPath = outputPathFor(f, args, { suffix: '', ext, multi: false });
      const base = `fps=${args.gif_fps},scale=${w}:-2:flags=lanczos`;
      await writeVia(outPath, args.overwrite, (tmp) =>
        args.what === 'gif'
          ? runFfmpeg(['-y', ...sectionArgs, '-i', f, '-filter_complex', `[0:v]${base},split[a][b];[a]palettegen=stats_mode=diff:max_colors=256[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, '-loop', args.loop ? '0' : '-1', '-an', tmp])
          : runFfmpeg(['-y', ...sectionArgs, '-i', f, '-vf', base, '-c:v', 'libwebp_anim', '-quality', '75', '-compression_level', '5', '-loop', args.loop ? '0' : '1', '-an', tmp]),
      );
      const size = fileSize(outPath);
      const tip = size > 10 * 1024 * 1024 ? ' That is big for a GIF: lower width (320), gif_fps (8) or the duration.' : '';
      return { text: `Saved ${outPath} (${clock(len)} at ${args.gif_fps} fps, ${w} px wide, ${humanBytes(size)}).${tip}`, data: { output_file: outPath, bytes: size } };
    }

    await probeFor(f, 'video');
    if (args.what === 'frame' || args.what === 'thumbnail') {
      const times = (args.at === undefined ? [dur * 0.1] : (Array.isArray(args.at) ? args.at : [args.at]).map((t) => parseTime(t, dur, 'at'))).map((t) => (dur ? Math.min(t, Math.max(0, dur - 0.05)) : t));
      const saved: string[] = [];
      for (const t of times) {
        const suffix = `${args.what === 'thumbnail' ? 'thumb' : 'frame'}-${clock(t, 1).replace(/:/g, '-')}`;
        const outPath = suffixed(f, args, suffix, imgExt, times.length > 1);
        const vf = [args.what === 'thumbnail' ? 'thumbnail=n=60' : undefined, scale].filter(Boolean).join(',');
        await writeVia(outPath, args.overwrite, (tmp) => runFfmpeg(['-y', '-ss', String(t), '-i', f, ...(vf ? ['-vf', vf] : []), '-frames:v', '1', ...imgCodec(imgExt), '-update', '1', tmp]));
        saved.push(outPath);
      }
      return { text: saved.length === 1 ? `Saved ${saved[0]} (${args.what} at ${clock(times[0]!)}).` : `Saved ${saved.length} frames:\n${saved.join('\n')}`, data: { files: saved } };
    }

    if (args.what === 'frames') {
      if (!args.every && !args.count) throw new Error('frames needs `every` (seconds between frames) or `count`.');
      const every = args.every !== undefined ? parseTime(args.every, dur, 'every') : section / args.count!;
      if (every <= 0) throw new Error('`every` must be more than 0 seconds.');
      const expected = Math.ceil(section / every);
      if (expected > 500) throw new Error(`That would be about ${expected} frames; the limit is 500. Increase \`every\` or give a shorter section.`);
      const dir = args.output_dir ? expandPath(args.output_dir) : join(expandPath(f).slice(0, -extname(f).length) + '-frames');
      mkdirSync(dir, { recursive: true });
      const stem = basename(f, extname(f));
      const pattern = join(dir, `${stem}-%04d${imgExt}`);
      const vf = [`fps=1/${every.toFixed(6)}`, scale].filter(Boolean).join(',');
      const before = new Set((await import('node:fs')).readdirSync(dir));
      if (!args.overwrite && [...before].some((n) => n.startsWith(`${stem}-`) && n.endsWith(imgExt))) throw new Error(`${dir} already has frames from ${stem}. Pick another output_dir or pass overwrite: true.`);
      const offset = every / 2;
      await runFfmpeg(['-y', '-ss', String(start + Math.min(offset, section / 2)), ...(end !== undefined ? ['-t', String(end - start)] : []), '-i', f, '-vf', vf, ...imgCodec(imgExt), '-frames:v', String(args.count ?? expected), pattern]);
      const made = (await import('node:fs')).readdirSync(dir).filter((n) => !before.has(n) || args.overwrite).filter((n) => n.startsWith(`${stem}-`) && n.endsWith(imgExt)).sort();
      return { text: `Saved ${made.length} frames (one every ${+every.toFixed(2)} s) to ${dir}.`, data: { dir, files: made.map((m) => join(dir, m)) } };
    }

    // contact sheet
    const count = args.count ?? 12;
    const cols = Math.min(args.columns, count);
    const rows = Math.ceil(count / cols);
    const tw = args.width ?? 320;
    const v = info.video!;
    const th = Math.round((tw * v.displayHeight) / v.displayWidth / 2) * 2;
    const sharp = await getSharp();
    const gap = 8;
    const header = 56;
    const tiles: { input: Buffer; left: number; top: number }[] = [];
    for (let i = 0; i < count; i++) {
      const t = start + (section * (i + 0.5)) / count;
      const { stdout } = await runFfmpeg(['-ss', String(t), '-i', f, '-vf', `scale=${tw}:${th}`, '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1'], { stdout: true, maxStdout: 50 * 1024 * 1024 });
      if (!stdout.length) continue;
      const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="${th}"><rect x="${tw - 78}" y="${th - 26}" width="74" height="22" rx="4" fill="black" fill-opacity="0.6"/><text x="${tw - 41}" y="${th - 10}" font-size="13" font-family="DejaVu Sans Mono" fill="white" text-anchor="middle">${clock(t, dur < 60 ? 1 : 0)}</text></svg>`);
      const { png: lab } = await svgToPng(label.toString());
      const tile = await sharp(stdout).composite([{ input: lab, left: 0, top: 0 }]).png().toBuffer();
      tiles.push({ input: tile, left: gap + (i % cols) * (tw + gap), top: header + gap + Math.floor(i / cols) * (th + gap) });
    }
    const W = gap + cols * (tw + gap);
    const H = header + gap + rows * (th + gap);
    const meta = `${clock(dur)} · ${v.displayWidth}×${v.displayHeight} · ${codecName(v.codec)}${info.audio ? ` · ${codecName(info.audio.codec)}` : ''} · ${humanBytes(info.size)}`;
    const { png: head } = await svgToPng(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${header}"><text x="${gap}" y="24" font-size="17" font-weight="bold" font-family="DejaVu Sans" fill="#111">${xml(basename(f))}</text><text x="${gap}" y="45" font-size="13" font-family="DejaVu Sans" fill="#555">${xml(meta)}</text></svg>`,
    );
    const ext = imgExt === '.png' ? '.png' : imgExt === '.webp' ? '.webp' : '.jpg';
    const outPath = suffixed(f, args, 'contact-sheet', ext, false);
    let img = sharp({ create: { width: W, height: H, channels: 3, background: '#f4f4f5' } }).composite([{ input: head, left: 0, top: 0 }, ...tiles]);
    const buf = ext === '.png' ? await img.png().toBuffer() : ext === '.webp' ? await img.webp({ quality: 85 }).toBuffer() : await img.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    img = undefined as never;
    const { saveFile } = await import('../lib/image.js');
    saveFile(outPath, buf, args.overwrite);
    return { text: `Saved ${outPath} (${tiles.length} frames, ${cols}×${rows} grid, ${W}×${H}).`, data: { output_file: outPath } };
  },
});

export const MEDIA_VIDEO_TOOLS = [mediaInspect, videoEdit, videoExtract];
