import { basename, extname } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { humanBytes, outputPathFor, saveFile } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { svgToPng, xml } from '../lib/render.js';
import {
  AUDIO_EXTS, VIDEO_EXTS, type MediaInfo, clock, codecName, ffmpegPath, ffmpegUnavailable, ffmpegVersion, hasEncoder, hasFilter, parseTime, probe, probeFor, resolveMedia,
  runFfmpeg, writeVia,
} from '../lib/ffmpeg.js';

const out = {
  output_file: z.string().optional().describe('Where to save the result (one input). Default: next to the input, with a suffix.'),
  output_dir: z.string().optional().describe('Folder for the results. Created if missing.'),
  overwrite: z.boolean().default(false).describe('Allow replacing existing files.'),
};

const AUDIO_OUT = ['.mp3', '.m4a', '.wav', '.flac', '.ogg', '.opus', '.aiff'] as const;

export function encoderArgs(ext: string, bitrate?: number): string[] {
  const need = (e: string, label: string) => {
    if (!hasEncoder(e)) throw new Error(`This ffmpeg cannot encode ${label}. Pick another format.`);
  };
  switch (ext) {
    case '.mp3': need('libmp3lame', 'MP3'); return ['-c:a', 'libmp3lame', ...(bitrate ? ['-b:a', `${bitrate}k`] : ['-q:a', '2'])];
    case '.m4a': need('aac', 'AAC'); return ['-c:a', 'aac', '-b:a', `${bitrate ?? 192}k`, '-movflags', '+faststart'];
    case '.wav': return ['-c:a', 'pcm_s16le'];
    case '.aiff': return ['-c:a', 'pcm_s16be'];
    case '.flac': need('flac', 'FLAC'); return ['-c:a', 'flac'];
    case '.ogg': need('libvorbis', 'Ogg Vorbis'); return ['-c:a', 'libvorbis', ...(bitrate ? ['-b:a', `${bitrate}k`] : ['-q:a', '5'])];
    case '.opus': need('libopus', 'Opus'); return ['-c:a', 'libopus', '-b:a', `${bitrate ?? 128}k`];
    default: throw new Error(`Cannot write ${ext} audio. Use ${AUDIO_OUT.join(', ')}.`);
  }
}

function pickExt(input: string, args: { output_file?: string; format?: string }): string {
  if (args.output_file && extname(args.output_file)) return extname(args.output_file).toLowerCase();
  if (args.format) return `.${args.format}`;
  const e = extname(input).toLowerCase();
  if (e === '.aif') return '.aiff';
  return (AUDIO_OUT as readonly string[]).includes(e) ? e : '.mp3';
}

function tempo(speed: number): string[] {
  const f: string[] = [];
  let s = speed;
  while (s > 2) { f.push('atempo=2'); s /= 2; }
  while (s < 0.5) { f.push('atempo=0.5'); s /= 0.5; }
  f.push(`atempo=${+s.toFixed(5)}`);
  return f;
}

function volumeExpr(v: string | number): string {
  if (typeof v === 'number') return String(v);
  const s = v.trim();
  if (/^[+-]?\d+(\.\d+)?\s*dB$/i.test(s)) return s.replace(/\s+/g, '');
  if (/^\d+(\.\d+)?%$/.test(s)) return String(parseFloat(s) / 100);
  if (/^\d+(\.\d+)?$/.test(s)) return s;
  throw new Error(`volume "${v}" should be a factor (1.5), a percentage (150%) or decibels ("-3dB").`);
}

const describeOut = (i: MediaInfo) =>
  `${clock(i.duration ?? 0)}, ${codecName(i.audio?.codec ?? '?')}${i.audio?.sampleRate ? ` ${+(i.audio.sampleRate / 1000).toFixed(1)} kHz` : ''}${i.audio?.channels === 1 ? ' mono' : i.audio?.channels === 2 ? ' stereo' : ''}, ${humanBytes(i.size)}`;

// ---------------------------------------------------------------- audio_edit

const editInput = {
  file: z.string().optional().describe('Path of the audio (or video, to edit its sound into an audio file).'),
  files: z.array(z.string()).optional().describe('Several files or globs: each is edited the same way, or joined with join: true.'),
  ...out,
  join: z.boolean().default(false).describe('Join `files` into one track, in order.'),
  crossfade: z.number().min(0).max(30).default(0).describe('With join: seconds of crossfade between tracks.'),
  start: z.union([z.string(), z.number()]).optional().describe('Trim: start time (83.5, "1:23", "10%").'),
  end: z.union([z.string(), z.number()]).optional().describe('Trim: end time; negative counts from the end.'),
  duration: z.union([z.string(), z.number()]).optional().describe('Trim: length instead of end.'),
  fade_in: z.number().min(0).max(600).optional().describe('Fade in over this many seconds.'),
  fade_out: z.number().min(0).max(600).optional().describe('Fade out over this many seconds.'),
  volume: z.union([z.string(), z.number()]).optional().describe('Volume: factor (0.5), percentage ("80%") or decibels ("+3dB").'),
  normalize: z.boolean().default(false).describe('Normalize loudness (two-pass EBU R128) to target_lufs.'),
  target_lufs: z.number().min(-36).max(-6).default(-16).describe('Loudness target: -16 podcasts and voice, -14 YouTube/Spotify, -23 broadcast.'),
  speed: z.number().min(0.25).max(4).optional().describe('Tempo (1.25 = 25% faster) without changing the pitch.'),
  pitch: z.number().min(-24).max(24).optional().describe('Shift pitch by this many semitones, keeping the tempo.'),
  reverse: z.boolean().default(false),
  remove_silence: z.enum(['edges', 'all']).optional().describe('Cut silence at the start and end (edges), or also shorten every pause inside (all).'),
  silence_threshold_db: z.number().min(-90).max(-10).default(-45).describe('Quieter than this counts as silence.'),
  max_pause: z.number().min(0.1).max(10).default(0.5).describe('With remove_silence: all, longer pauses are shortened to this many seconds.'),
  denoise: z.boolean().default(false).describe('Reduce steady background noise (hiss, hum, fans) for voice recordings.'),
  highpass: z.number().min(20).max(1000).optional().describe('Cut rumble below this frequency in Hz (80 is good for voice).'),
  mono: z.boolean().default(false).describe('Mix down to mono.'),
  sample_rate: z.number().int().min(8000).max(192000).optional().describe('Resample (44100, 48000, …).'),
  bitrate: z.number().int().min(16).max(512).optional().describe('Bitrate in kb/s for MP3, AAC, Ogg and Opus. Default: high-quality VBR.'),
  format: z.enum(['mp3', 'm4a', 'wav', 'flac', 'ogg', 'opus', 'aiff']).optional().describe('Output format. Default: the output_file extension, else the input format, else MP3.'),
  tags: z
    .object({ title: z.string(), artist: z.string(), album: z.string(), album_artist: z.string(), date: z.string(), genre: z.string(), track: z.string(), comment: z.string() })
    .partial()
    .optional()
    .describe('Set metadata tags (ID3 for MP3). An empty string removes a tag.'),
  cover_image: z.string().optional().describe('Embed album art (JPEG or PNG) in an MP3 or M4A.'),
  remove_metadata: z.boolean().default(false).describe('Strip all tags and embedded pictures.'),
};
type EditArgs = z.infer<z.ZodObject<typeof editInput>>;

const audioEdit = defineTool({
  name: 'audio_edit',
  title: 'Edit audio',
  category: 'media',
  description:
    'Edit and convert audio with ffmpeg: trim, fade in/out, volume, loudness normalization (podcast or streaming targets), ' +
    'tempo without pitch change, pitch shift, reverse, remove silence at the edges or shorten pauses, reduce background ' +
    'noise, cut rumble, mono, resample, set bitrate, edit tags (title, artist, album…), embed cover art, strip metadata, ' +
    'convert between MP3, M4A/AAC, WAV, FLAC, Ogg, Opus and AIFF, extract the sound from a video, or join tracks with ' +
    'crossfades. Batches and globs work.',
  input: editInput,
  example: { file: '~/Music/interview.wav', normalize: true, remove_silence: 'edges', denoise: true, format: 'mp3' } as never,
  selftest: (dir) => ({ file: sample('audio.mp3'), output_dir: dir, start: 0.2, fade_out: 0.5, normalize: true, remove_silence: 'all', tags: { title: 'Test' }, format: 'm4a' }),
  unavailable: ffmpegUnavailable,
  async run(args) {
    const files = await resolveMedia(args, [...AUDIO_EXTS, ...VIDEO_EXTS], 'audio files', 200, args.join);
    if (args.join) return joinAudio(files, args);
    const ok: string[] = [];
    const errors: string[] = [];
    for (const f of files) {
      try {
        ok.push(await editOne(f, args, files.length > 1));
      } catch (e) {
        if (files.length === 1) throw e;
        errors.push(`✗ ${basename(f)}: ${(e as Error).message}`);
      }
    }
    if (files.length === 1) return { text: ok[0]!, data: { results: ok } };
    return { text: [`Edited ${ok.length} of ${files.length} files.`, ...ok.map((r) => `✓ ${r}`), ...errors].join('\n'), data: { ok: ok.length, failed: errors.length } };
  },
});

function tagArgs(args: EditArgs): string[] {
  const a: string[] = [];
  if (args.remove_metadata) a.push('-map_metadata', '-1');
  for (const [k, v] of Object.entries(args.tags ?? {})) if (v !== undefined) a.push('-metadata', `${k}=${v}`);
  return a;
}

async function loudnormFilter(file: string, pre: string[], chain: string[], target: number): Promise<string> {
  const base = `loudnorm=I=${target}:TP=-1.5:LRA=11`;
  const af = [...chain, `${base}:print_format=json`].join(',');
  const { stderr } = await runFfmpeg([...pre, '-i', file, '-vn', '-af', af, '-f', 'null', '-']);
  const json = stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1);
  try {
    const m = JSON.parse(json) as Record<string, string>;
    if (!Number.isFinite(Number(m.input_i))) return base;
    return `${base}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  } catch {
    return base;
  }
}

async function editOne(f: string, args: EditArgs, multi: boolean): Promise<string> {
  const info = await probeFor(f, 'audio');
  const dur = info.duration ?? 0;
  const ext = pickExt(f, args);
  const outPath = outputPathFor(f, args, { suffix: 'edited', ext, multi });
  const changes: string[] = [];
  const start = args.start !== undefined ? parseTime(args.start, dur, 'start') : 0;
  let end = args.end !== undefined ? parseTime(args.end, dur, 'end') : args.duration !== undefined ? start + parseTime(args.duration, dur, 'duration') : undefined;
  if (end !== undefined && dur) end = Math.min(end, dur);
  if (end !== undefined && end <= start) throw new Error(`The end (${clock(end)}) must be after the start (${clock(start)}).`);
  const pre = [...(start ? ['-ss', String(start)] : []), ...(end !== undefined ? ['-t', String(end - start)] : [])];
  if (start || end !== undefined) changes.push(`trimmed to ${clock(start)}–${clock(end ?? dur)}`);
  let len = (end ?? dur) - start;

  const chain: string[] = [];
  if (args.highpass) { chain.push(`highpass=f=${args.highpass}`); changes.push(`high-pass ${args.highpass} Hz`); }
  if (args.denoise) {
    if (!hasFilter('afftdn')) throw new Error('This ffmpeg has no afftdn filter for noise reduction.');
    chain.push('afftdn=nr=12:nf=-40:tn=1');
    changes.push('reduced noise');
  }
  const thr = `${args.silence_threshold_db}dB`;
  if (args.remove_silence) {
    const edge = `silenceremove=start_periods=1:start_duration=0.05:start_threshold=${thr}:detection=peak`;
    chain.push(edge, 'areverse', edge, 'areverse');
    if (args.remove_silence === 'all') {
      // ffmpeg 6.1 rewrote silenceremove: stop_duration is now the silence it keeps.
      const v = ffmpegVersion();
      const modern = !v || v[0] > 6 || (v[0] === 6 && v[1] >= 1);
      chain.push(`silenceremove=stop_periods=-1:stop_duration=${args.max_pause}:stop_threshold=${thr}${modern ? '' : `:stop_silence=${args.max_pause}`}:detection=rms`);
    }
    changes.push(args.remove_silence === 'all' ? `trimmed silence and shortened pauses to ${args.max_pause} s` : 'trimmed silence at the edges');
  }
  // Some ffmpeg builds (seen on macOS) can't pick a channel layout after aresample, so pin it explicitly.
  const channels = args.mono ? 1 : info.audio!.channels;
  const pinLayout = channels === 1 ? ',aformat=channel_layouts=mono' : channels === 2 ? ',aformat=channel_layouts=stereo' : '';
  if (args.reverse) { chain.push('areverse'); changes.push('reversed'); }
  if (args.speed && args.speed !== 1) { chain.push(...tempo(args.speed)); changes.push(`${args.speed}× tempo`); len /= args.speed; }
  if (args.pitch) {
    const ratio = 2 ** (args.pitch / 12);
    if (hasFilter('rubberband')) chain.push(`rubberband=pitch=${ratio.toFixed(6)}`);
    else {
      const sr = info.audio!.sampleRate ?? 44100;
      chain.push(`asetrate=${Math.round(sr * ratio)}`, `aresample=${sr}${pinLayout}`, ...tempo(1 / ratio));
    }
    changes.push(`pitch ${args.pitch > 0 ? '+' : ''}${args.pitch} semitones`);
  }
  if (args.volume !== undefined) { chain.push(`volume=${volumeExpr(args.volume)}`); changes.push(`volume ${args.volume}`); }
  if (args.mono) { chain.push('pan=mono|c0=0.5*c0+0.5*c1'); changes.push('mono'); }
  if (args.normalize) {
    chain.push(await loudnormFilter(f, pre, chain, args.target_lufs));
    chain.push(`aresample=${args.sample_rate ?? info.audio!.sampleRate ?? 48000}${pinLayout}`);
    changes.push(`normalized to ${args.target_lufs} LUFS`);
  } else if (args.sample_rate) chain.push(`aresample=${args.sample_rate}${pinLayout}`);
  if (args.sample_rate) changes.push(`${args.sample_rate} Hz`);
  // Fades go last so they apply to the final length.
  if (args.fade_in) { chain.push(`afade=t=in:st=0:d=${args.fade_in}`); changes.push(`fade in ${args.fade_in} s`); }
  if (args.fade_out) {
    if (args.remove_silence) chain.push('areverse', `afade=t=in:st=0:d=${args.fade_out}`, 'areverse');
    else chain.push(`afade=t=out:st=${Math.max(0, len - args.fade_out).toFixed(3)}:d=${args.fade_out}`);
    changes.push(`fade out ${args.fade_out} s`);
  }
  if (args.tags) changes.push(`tags: ${Object.keys(args.tags).join(', ')}`);
  if (args.remove_metadata) changes.push('removed metadata');

  const sameCodec = (ext === '.mp3' && info.audio!.codec === 'mp3') || (ext === '.m4a' && info.audio!.codec === 'aac') || (ext === '.flac' && info.audio!.codec === 'flac') || (ext === '.opus' && info.audio!.codec === 'opus');
  const copy = !chain.length && sameCodec && !args.bitrate && !pre.length;
  const inputs = ['-y', ...pre, '-i', f];
  const maps = ['-map', `0:${info.audio!.index}`];
  let coverArgs: string[] = [];
  if (args.cover_image) {
    if (ext !== '.mp3' && ext !== '.m4a') throw new Error('cover_image works with MP3 and M4A output.');
    inputs.push('-i', expandPath(args.cover_image));
    maps.push('-map', '1:v:0');
    coverArgs = ['-c:v', ext === '.mp3' ? 'mjpeg' : 'png', '-disposition:v:0', 'attached_pic', '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)'];
    changes.push('added cover art');
  } else if (!args.remove_metadata && (ext === '.mp3' || ext === '.m4a') && info.streams.some((s) => s.type === 'video' && s.codec.match(/mjpeg|png/))) {
    const pic = info.streams.find((s) => s.type === 'video' && s.codec.match(/mjpeg|png/))!;
    maps.push('-map', `0:${pic.index}`);
    coverArgs = ['-c:v', 'copy', '-disposition:v:0', 'attached_pic'];
  }
  const id3 = ext === '.mp3' ? ['-id3v2_version', '3'] : [];
  await writeVia(outPath, args.overwrite, (tmp) =>
    runFfmpeg([...inputs, ...maps, ...(chain.length ? ['-af', chain.join(',')] : []), ...(copy ? ['-c:a', 'copy'] : encoderArgs(ext, args.bitrate)), ...coverArgs, ...(args.remove_metadata ? [] : ['-map_metadata', '0']), ...tagArgs(args), ...id3, tmp]),
  );
  const after = await probe(outPath);
  if (!changes.length) changes.push(copy ? 'copied' : `converted to ${ext.slice(1).toUpperCase()}`);
  else if (ext !== extname(f).toLowerCase()) changes.push(`converted to ${ext.slice(1).toUpperCase()}`);
  const text = `Saved ${outPath} (${describeOut(after)}; was ${clock(dur)}, ${humanBytes(info.size)}). ${changes.join(', ').replace(/^./, (c) => c.toUpperCase())}.`;
  return text;
}

async function joinAudio(files: string[], args: EditArgs) {
  if (files.length < 2) throw new Error('join needs at least two files in `files`.');
  const infos = await Promise.all(files.map((f) => probeFor(f, 'audio')));
  const ext = pickExt(files[0]!, args);
  const outPath = outputPathFor(files[0]!, args, { suffix: 'joined', ext, multi: false });
  const sr = args.sample_rate ?? Math.max(...infos.map((i) => i.audio!.sampleRate ?? 44100));
  const layout = args.mono ? 'mono' : 'stereo';
  const inputs: string[] = ['-y'];
  const graph: string[] = [];
  files.forEach((f, i) => {
    inputs.push('-i', f);
    graph.push(`[${i}:${infos[i]!.audio!.index}]aresample=${sr},aformat=sample_fmts=fltp:channel_layouts=${layout}[a${i}]`);
  });
  const cf = args.crossfade;
  if (cf > 0) {
    const short = infos.find((i) => (i.duration ?? 0) <= cf * 2);
    if (short) throw new Error(`${basename(short.file)} is too short for a ${cf} s crossfade.`);
    let prev = '[a0]';
    for (let i = 1; i < files.length; i++) {
      const lab = i === files.length - 1 ? '[j]' : `[x${i}]`;
      graph.push(`${prev}[a${i}]acrossfade=d=${cf}:c1=tri:c2=tri${lab}`);
      prev = lab;
    }
  } else graph.push(`${files.map((_, i) => `[a${i}]`).join('')}concat=n=${files.length}:v=0:a=1[j]`);
  let last = '[j]';
  const post: string[] = [];
  if (args.normalize) post.push(`loudnorm=I=${args.target_lufs}:TP=-1.5:LRA=11`, `aresample=${sr}`);
  if (args.fade_in) post.push(`afade=t=in:st=0:d=${args.fade_in}`);
  if (post.length) { graph.push(`${last}${post.join(',')}[p]`); last = '[p]'; }
  await writeVia(outPath, args.overwrite, (tmp) => runFfmpeg([...inputs, '-filter_complex', graph.join(';'), '-map', last, ...encoderArgs(ext, args.bitrate), ...tagArgs(args), ...(ext === '.mp3' ? ['-id3v2_version', '3'] : []), tmp]));
  const after = await probe(outPath);
  return {
    text: `Joined ${files.length} tracks into ${outPath} (${describeOut(after)})${cf ? ` with ${cf} s crossfades` : ''}${args.normalize ? `, normalized to ${args.target_lufs} LUFS` : ''}.`,
    data: { output_file: outPath, duration: after.duration },
  };
}

// ---------------------------------------------------------------- audio_visualize

const audioVisualize = defineTool({
  name: 'audio_visualize',
  title: 'Audio waveform / spectrogram',
  category: 'media',
  description:
    'Draw audio as an image: a waveform (bars, line or mirrored, any colours, transparent background, PNG or SVG) or a ' +
    'spectrogram with frequency and time axes. Works with audio and video files; a section can be chosen.',
  input: {
    file: z.string().describe('Audio or video file.'),
    type: z.enum(['waveform', 'spectrogram']).default('waveform'),
    style: z.enum(['bars', 'mirror', 'line']).default('mirror').describe('Waveform style.'),
    width: z.number().int().min(100).max(8000).default(1600),
    height: z.number().int().min(40).max(4000).default(400),
    color: z.string().default('#6366f1').describe('Waveform colour (CSS colour; "a,b" for a left-to-right gradient).'),
    background: z.string().default('white').describe('Background colour, or "transparent" (PNG/SVG).'),
    start: z.union([z.string(), z.number()]).optional(),
    end: z.union([z.string(), z.number()]).optional(),
    output_file: z.string().optional().describe('Where to save (.png or .svg). Default: next to the input.'),
    overwrite: z.boolean().default(false),
  },
  example: { file: '~/Music/episode.mp3', type: 'waveform', style: 'bars', width: 1600, height: 400, color: '#0ea5e9,#6366f1', background: 'transparent', overwrite: false },
  selftest: (dir) => ({ file: sample('audio.mp3'), type: 'waveform', style: 'bars', width: 400, height: 100, color: '#0ea5e9,#6366f1', background: 'transparent', output_file: `${dir}/w.png` }),
  unavailable: ffmpegUnavailable,
  async run(args) {
    const f = (await resolveMedia({ file: args.file }, [...AUDIO_EXTS, ...VIDEO_EXTS], 'audio files'))[0]!;
    const info = await probeFor(f, 'audio');
    const dur = info.duration ?? 0;
    const start = args.start !== undefined ? parseTime(args.start, dur, 'start') : 0;
    const end = args.end !== undefined ? Math.min(parseTime(args.end, dur, 'end'), dur || Infinity) : undefined;
    const pre = [...(start ? ['-ss', String(start)] : []), ...(end !== undefined ? ['-t', String(end - start)] : [])];
    const ext = args.output_file && extname(args.output_file) ? extname(args.output_file).toLowerCase() : '.png';
    if (ext !== '.png' && ext !== '.svg') throw new Error('Save waveforms as .png or .svg.');
    const outPath = outputPathFor(f, { output_file: args.output_file, overwrite: args.overwrite }, { suffix: args.type, ext, multi: false });

    if (args.type === 'spectrogram') {
      if (ext === '.svg') throw new Error('Spectrograms are images; save as .png.');
      await writeVia(outPath, args.overwrite, (tmp) =>
        runFfmpeg(['-y', ...pre, '-i', f, '-filter_complex', `[0:${info.audio!.index}]showspectrumpic=s=${args.width}x${args.height}:legend=1:scale=log:color=intensity:mode=combined[s]`, '-map', '[s]', '-frames:v', '1', tmp]),
      );
      return { text: `Saved ${outPath} (spectrogram of ${clock((end ?? dur) - start)}, with frequency and time axes).`, data: { output_file: outPath } };
    }

    const span = (end ?? dur) - start;
    const rate = span > 4 * 3600 ? 500 : span > 3600 ? 2000 : 8000;
    const { stdout } = await runFfmpeg([...pre, '-i', f, '-map', `0:${info.audio!.index}`, '-ac', '1', '-ar', String(rate), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'], { stdout: true });
    const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2));
    if (!samples.length) throw new Error('No audio samples in that section.');
    const W = args.width;
    const H = args.height;
    const style = args.style;
    const barW = style === 'bars' ? Math.max(2, Math.round(W / 160)) : 1;
    const gap = style === 'bars' ? Math.max(1, Math.round(barW * 0.6)) : 0;
    const cols = style === 'bars' ? Math.floor((W + gap) / (barW + gap)) : W;
    const peaks: number[] = [];
    const per = samples.length / cols;
    for (let c = 0; c < cols; c++) {
      let peak = 0;
      let sum = 0;
      const a = Math.floor(c * per);
      const b = Math.max(a + 1, Math.floor((c + 1) * per));
      for (let i = a; i < b && i < samples.length; i++) {
        const v = Math.abs(samples[i]!) / 32768;
        if (v > peak) peak = v;
        sum += v * v;
      }
      peaks.push(style === 'line' ? peak : 0.7 * Math.sqrt(sum / (b - a)) * 1.6 + 0.3 * peak);
    }
    const max = Math.max(...peaks, 1e-6);
    const norm = peaks.map((p) => Math.min(1, p / max));
    const colors = args.color.split(',').map((c) => c.trim());
    const fill = colors.length > 1 ? 'url(#g)' : xml(colors[0]!);
    const defs = colors.length > 1 ? `<defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" x2="${W}" y1="0" y2="0">${colors.map((c, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${xml(c)}"/>`).join('')}</linearGradient></defs>` : '';
    let body = '';
    if (style === 'line') {
      const mid = H / 2;
      const top = norm.map((p, i) => `${i},${(mid - p * mid * 0.95).toFixed(1)}`).join(' ');
      const bottom = norm.map((p, i) => `${i},${(mid + p * mid * 0.95).toFixed(1)}`).reverse().join(' ');
      body = `<polygon points="${top} ${bottom}" fill="${fill}"/>`;
    } else {
      const mirror = style === 'mirror';
      const r = barW / 2;
      body = norm
        .map((p, i) => {
          const h = Math.max(barW, p * (mirror ? H * 0.95 : H * 0.95));
          const x = i * (barW + gap);
          const y = mirror ? (H - h) / 2 : H - h;
          return `<rect x="${x}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" rx="${style === 'bars' ? r : 0}"/>`;
        })
        .join('');
      body = `<g fill="${fill}">${body}</g>`;
    }
    const bg = args.background === 'transparent' ? '' : `<rect width="100%" height="100%" fill="${xml(args.background)}"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defs}${bg}${body}</svg>`;
    if (ext === '.svg') saveFile(outPath, svg, args.overwrite);
    else saveFile(outPath, (await svgToPng(svg)).png, args.overwrite);
    return { text: `Saved ${outPath} (${style} waveform of ${clock(span)}, ${W}×${H}).`, data: { output_file: outPath } };
  },
});

// ---------------------------------------------------------------- audio_generate

const DTMF: Record<string, [number, number]> = {
  '1': [697, 1209], '2': [697, 1336], '3': [697, 1477], A: [697, 1633], '4': [770, 1209], '5': [770, 1336], '6': [770, 1477], B: [770, 1633],
  '7': [852, 1209], '8': [852, 1336], '9': [852, 1477], C: [852, 1633], '*': [941, 1209], '0': [941, 1336], '#': [941, 1477], D: [941, 1633],
};
const NOTE = /^([A-G])([#b]?)(-?\d)$/;
function noteFreq(n: string): number {
  const m = NOTE.exec(n.trim());
  if (!m) throw new Error(`"${n}" is not a note like A4 or C#5.`);
  const semis: Record<string, number> = { C: -9, D: -7, E: -5, F: -4, G: -2, A: 0, B: 2 };
  const s = semis[m[1]!]! + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + (Number(m[3]) - 4) * 12;
  return 440 * 2 ** (s / 12);
}

function wav(channels: Float32Array[], rate: number): Buffer {
  const n = channels[0]!.length;
  const ch = channels.length;
  const buf = Buffer.alloc(44 + n * ch * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * ch * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * ch * 2, 28);
  buf.writeUInt16LE(ch * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * ch * 2, 40);
  let o = 44;
  for (let i = 0; i < n; i++)
    for (let c = 0; c < ch; c++) {
      const v = Math.max(-1, Math.min(1, channels[c]![i]!));
      buf.writeInt16LE(Math.round(v * 32767), o);
      o += 2;
    }
  return buf;
}

function osc(shape: string, phase: number): number {
  const p = phase - Math.floor(phase);
  switch (shape) {
    case 'square': return p < 0.5 ? 1 : -1;
    case 'sawtooth': return 2 * p - 1;
    case 'triangle': return 1 - 4 * Math.abs(p - 0.5);
    default: return Math.sin(2 * Math.PI * p);
  }
}

const audioGenerate = defineTool({
  name: 'audio_generate',
  title: 'Generate audio',
  category: 'media',
  description:
    'Generate test and utility audio: tones (frequency or note such as A4; sine, square, sawtooth, triangle), white, pink ' +
    'or brown noise, frequency sweeps, binaural beats, DTMF phone tones, click tracks at a BPM, or silence. Saves WAV ' +
    '(no ffmpeg needed), or MP3, FLAC, Ogg, Opus or M4A through ffmpeg.',
  input: {
    type: z.enum(['tone', 'noise', 'sweep', 'binaural', 'dtmf', 'click_track', 'silence']),
    duration: z.number().min(0.01).max(3600).default(5).describe('Seconds (DTMF works it out from the digits).'),
    frequency: z.union([z.number().min(1).max(24000), z.string()]).default(440).describe('tone: Hz, or a note such as "A4" or "C#5". binaural: the carrier frequency.'),
    waveform: z.enum(['sine', 'square', 'sawtooth', 'triangle']).default('sine'),
    noise_color: z.enum(['white', 'pink', 'brown']).default('white'),
    from_hz: z.number().min(1).max(24000).default(20).describe('sweep: start frequency.'),
    to_hz: z.number().min(1).max(24000).default(20000).describe('sweep: end frequency.'),
    sweep_scale: z.enum(['log', 'linear']).default('log'),
    beat_hz: z.number().min(0.5).max(40).default(10).describe('binaural: difference between the ears (e.g. 10 Hz alpha, 4 Hz theta).'),
    digits: z.string().optional().describe('dtmf: digits to dial, e.g. "555-0123" (0-9, *, #, A-D; other characters pause).'),
    bpm: z.number().min(20).max(400).default(120).describe('click_track: beats per minute.'),
    beats_per_bar: z.number().int().min(1).max(16).default(4).describe('click_track: the first beat of each bar is accented.'),
    volume_db: z.number().min(-60).max(0).default(-12).describe('Level in dBFS (0 is full scale; -12 is comfortable).'),
    sample_rate: z.number().int().min(8000).max(96000).default(44100),
    output_file: z.string().optional().describe('Where to save (.wav, .mp3, .flac, .ogg, .opus or .m4a). Default: ./<type>.wav'),
    overwrite: z.boolean().default(false),
  },
  example: { type: 'tone', frequency: 'A4', duration: 3 } as never,
  selftest: (dir) => ({ type: 'dtmf', digits: '123#', output_file: `${dir}/dtmf.wav` }),
  async run(args) {
    const rate = args.sample_rate;
    const amp = 10 ** (args.volume_db / 20);
    const freq = typeof args.frequency === 'string' ? (/^\d+(\.\d+)?$/.test(args.frequency) ? Number(args.frequency) : noteFreq(args.frequency)) : args.frequency;
    let L: Float32Array;
    let R: Float32Array | undefined;
    let summary: string;
    let dur = args.duration;
    if (args.type === 'dtmf') {
      if (!args.digits) throw new Error('dtmf needs `digits`.');
      const tone = 0.18;
      const gap = 0.08;
      dur = args.digits.length * (tone + gap) + 0.2;
    }
    if (dur * rate > 3600 * 48000) throw new Error('That is too long; keep it under an hour.');
    const n = Math.round(dur * rate);
    L = new Float32Array(n);
    switch (args.type) {
      case 'tone': {
        for (let i = 0; i < n; i++) L[i] = amp * osc(args.waveform, (freq * i) / rate);
        summary = `${args.waveform} tone at ${+freq.toFixed(2)} Hz`;
        break;
      }
      case 'noise': {
        let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
        const scale = args.noise_color === 'white' ? 0.5 : args.noise_color === 'pink' ? 0.11 : 3.5;
        for (let i = 0; i < n; i++) {
          const w = Math.random() * 2 - 1;
          let v = w;
          if (args.noise_color === 'pink') {
            b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856;
            b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898; v = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
          } else if (args.noise_color === 'brown') {
            last = (last + 0.02 * w) / 1.02;
            v = last;
          }
          L[i] = amp * Math.max(-1, Math.min(1, v * scale * 2));
        }
        summary = `${args.noise_color} noise`;
        break;
      }
      case 'sweep': {
        const f0 = args.from_hz;
        const f1 = Math.min(args.to_hz, rate / 2 - 1);
        let phase = 0;
        for (let i = 0; i < n; i++) {
          const t = i / n;
          const f = args.sweep_scale === 'log' ? f0 * (f1 / f0) ** t : f0 + (f1 - f0) * t;
          phase += f / rate;
          L[i] = amp * Math.sin(2 * Math.PI * phase);
        }
        summary = `${args.sweep_scale} sweep ${f0}–${Math.round(f1)} Hz`;
        break;
      }
      case 'binaural': {
        R = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          L[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
          R[i] = amp * Math.sin((2 * Math.PI * (freq + args.beat_hz) * i) / rate);
        }
        summary = `binaural beat: ${+freq.toFixed(2)} Hz left, ${+(freq + args.beat_hz).toFixed(2)} Hz right (${args.beat_hz} Hz beat; use headphones)`;
        break;
      }
      case 'dtmf': {
        const tone = Math.round(0.18 * rate);
        const gap = Math.round(0.08 * rate);
        let o = Math.round(0.1 * rate);
        const played: string[] = [];
        for (const ch of args.digits!.toUpperCase()) {
          const pair = DTMF[ch];
          if (pair) {
            for (let i = 0; i < tone && o + i < n; i++) {
              const env = Math.min(1, i / (0.005 * rate), (tone - i) / (0.005 * rate));
              L[o + i] = env * amp * 0.5 * (Math.sin((2 * Math.PI * pair[0] * i) / rate) + Math.sin((2 * Math.PI * pair[1] * i) / rate));
            }
            played.push(ch);
          }
          o += tone + gap;
        }
        if (!played.length) throw new Error('No dialable digits (0-9, *, #, A-D) in `digits`.');
        summary = `DTMF tones for ${played.join('')}`;
        break;
      }
      case 'click_track': {
        const beat = 60 / args.bpm;
        const clickLen = Math.round(0.03 * rate);
        let b = 0;
        for (let t = 0; t < dur; t += beat, b++) {
          const accent = b % args.beats_per_bar === 0;
          const f = accent ? 1500 : 1000;
          const o = Math.round(t * rate);
          for (let i = 0; i < clickLen && o + i < n; i++) L[o + i] = amp * (accent ? 1 : 0.7) * Math.exp(-i / (0.006 * rate)) * Math.sin((2 * Math.PI * f * i) / rate);
        }
        summary = `click track at ${args.bpm} BPM, ${args.beats_per_bar} beats per bar`;
        break;
      }
      default:
        summary = 'silence';
    }
    // 10 ms fades avoid clicks at the edges.
    if (args.type !== 'silence' && args.type !== 'click_track' && args.type !== 'dtmf') {
      const fade = Math.min(Math.round(0.01 * rate), Math.floor(n / 2));
      for (const ch of [L, R].filter(Boolean) as Float32Array[])
        for (let i = 0; i < fade; i++) {
          ch[i]! *= i / fade;
          ch[n - 1 - i]! *= i / fade;
        }
    }
    const data = wav(R ? [L, R] : [L], rate);
    const target = args.output_file ? expandPath(args.output_file) : expandPath(`${args.type}.wav`);
    const ext = extname(target).toLowerCase() || '.wav';
    let outPath = extname(target) ? target : `${target}.wav`;
    if (!args.output_file && !args.overwrite) {
      const { existsSync } = await import('node:fs');
      const base = outPath.slice(0, -4);
      for (let k = 2; existsSync(outPath); k++) outPath = `${base}-${k}.wav`;
    }
    if (ext === '.wav') saveFile(outPath, data, args.overwrite);
    else {
      if (!ffmpegPath()) throw new Error(`Saving ${ext} needs ffmpeg. Save as .wav, or install ffmpeg.`);
      await writeVia(outPath, args.overwrite, (tmp) => runFfmpeg(['-y', '-f', 'wav', '-i', 'pipe:0', ...encoderArgs(ext), tmp], { input: data }));
    }
    return { text: `Saved ${outPath}: ${summary}, ${clock(dur, 2)}, ${R ? 'stereo' : 'mono'} ${rate / 1000} kHz${args.type === 'silence' ? '' : `, ${args.volume_db} dBFS`}.`, data: { output_file: outPath, duration: dur } };
  },
});

export const MEDIA_AUDIO_TOOLS = [audioEdit, audioVisualize, audioGenerate];
