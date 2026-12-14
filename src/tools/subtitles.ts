import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { resolveInputPath, writeOutputFile } from '../lib/io.js';
import { humanBytes, outputPathFor } from '../lib/image.js';
import { clock, ffmpegUnavailable, filterValue, hasFilter, probeFor, runFfmpeg, writeVia } from '../lib/ffmpeg.js';
import { renderCaptionTrack } from '../lib/caption-burn.js';
import { reportProgress } from '../lib/run-context.js';
import { sample } from '../lib/paths.js';
import { type Cue, buildCues, parseCues, toSrt, toText, toVtt } from '../lib/captions.js';
import {
  SAMPLE_RATE, WHISPER_MODELS, type WhisperModel, ensureCaptionFonts, ensureSubtitles, fontsFor, languageName, subtitlesStatus, transcribe, whisperLanguage,
} from '../lib/subtitle-engine.js';
import { videoCodecArgs } from './media-video.js';

const MAX_HOURS = 3;
const FONT_SCALE = { small: 0.045, medium: 0.055, large: 0.07 } as const;
const BURN_EXTS = ['.mp4', '.mov', '.m4v', '.mkv', '.webm'];

/** 16 kHz mono float samples of the first audio stream. */
async function decodeAudio(file: string): Promise<Float32Array> {
  const { stdout } = await runFfmpeg(['-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'], {
    stdout: true, maxStdout: MAX_HOURS * 3600 * SAMPLE_RATE * 4,
  }).catch((e: Error) => {
    throw new Error(/too large/.test(e.message) ? `That recording is longer than ${MAX_HOURS} hours. Cut it into parts first (video_edit or audio_edit with start/end).` : e.message);
  });
  // Float32Array needs 4-byte alignment; copy when the buffer is not aligned.
  const buf = stdout.byteOffset % 4 ? Buffer.from(stdout) : stdout;
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

const fmtDuration = (s: number) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

export const SUBTITLE_TOOLS = [
  defineTool({
    name: 'subtitles',
    title: 'Generate subtitles',
    category: 'media',
    description:
      'Subtitles from speech, generated on this computer with OpenAI Whisper: from a video or audio file to an .srt (default), .vtt, plain-text transcript or JSON with timestamps. ' +
      'translate: English subtitles for speech in another language. burn_in: also make a copy of the video with the subtitles drawn into the picture (to burn in a subtitle file you already have or have corrected, pass subtitles_file instead). ' +
      'language: "auto" detects it, but pass it when known (hi, ta, mr, en, …): detection is unreliable between related languages (Hindi/Urdu, Marathi). ' +
      'model: balanced (Whisper small, ~250 MB) by default; best (Whisper large-v3-turbo, ~1.1 GB, slower) is more accurate and is used for Marathi, which small cannot transcribe. ' +
      'Speed on a 4-core laptop: balanced takes about half the recording\'s length (a 10-minute talk ≈ 5 minutes), best about twice its length. Progress is reported while it runs; if your MCP client still times out on long recordings, run `getmcp run subtitles --args \'{...}\'` in a terminal instead. ' +
      'Needs a one-time download: if missing, ask the user, then pass install_engine: true.',
    input: {
      file: z.string().describe('Video or audio file to subtitle (or to burn subtitles_file into).'),
      format: z.enum(['srt', 'vtt', 'txt', 'json']).default('srt').describe('srt and vtt are subtitle files; txt is a plain transcript in paragraphs; json has every segment with start/end seconds.'),
      language: z.string().default('auto').describe('Spoken language: a code or name (en, hi, ta, mr, bn, te, …), or "auto".'),
      translate: z.boolean().default(false).describe('English subtitles for non-English speech (uses the balanced model).'),
      model: z.enum(['auto', 'balanced', 'best']).default('auto').describe('auto: balanced, or best for Marathi.'),
      burn_in: z.boolean().default(false).describe('Also save a copy of the video with the subtitles drawn into the picture (re-encodes the video).'),
      subtitles_file: z.string().optional().describe('An existing .srt, .vtt or .ass file to burn into the video instead of generating subtitles.'),
      max_chars_per_line: z.number().int().min(16).max(80).default(42),
      max_lines: z.number().int().min(1).max(3).default(2),
      font_size: z.enum(['small', 'medium', 'large']).default('medium').describe('Burned-in text size, relative to the video height.'),
      position: z.enum(['bottom', 'top']).default('bottom'),
      box: z.boolean().default(false).describe('Burned-in text on a dark box instead of with an outline.'),
      output_file: z.string().optional().describe('Where to save the subtitle file (default: next to the input, same name).'),
      output_dir: z.string().optional(),
      overwrite: z.boolean().default(false),
      install_engine: z.boolean().default(false).describe('Download the speech engine and model if missing (about 100 MB, plus ~250 MB balanced or ~1.1 GB best). Ask the user first.'),
    },
    unavailable: () => ffmpegUnavailable() ?? (subtitlesStatus().runtime && subtitlesStatus().models.balanced ? undefined : 'the optional speech engine is not installed (`getmcp engine install subtitles`)'),
    selftest: (tmp) => ({ file: sample('speech.mp3'), output_dir: tmp, language: 'en' }),
    example: {
      file: '~/Videos/webinar.mp4', format: 'srt', language: 'hi', translate: false, model: 'auto', burn_in: true,
      max_chars_per_line: 42, max_lines: 2, font_size: 'medium', position: 'bottom', box: false, overwrite: false, install_engine: false,
    },
    async run(a) {
      const file = resolveInputPath(a.file);
      const started = Date.now();
      const lines: string[] = [];
      const data: Record<string, unknown> = {};
      let cues: Cue[];
      let info = await probeFor(file, 'any');

      if (a.subtitles_file) {
        // Burn in a file the user already has (e.g. one they corrected).
        const sub = resolveInputPath(a.subtitles_file);
        const ext = extname(sub).toLowerCase();
        if (!['.srt', '.vtt', '.ass', '.ssa'].includes(ext)) throw new Error('subtitles_file must be an .srt, .vtt or .ass file.');
        cues = ext === '.ass' || ext === '.ssa' ? [] : parseCues(readFileSync(sub, 'utf8'));
        info = await probeFor(file, 'video');
        const out = await burn(file, info, cues, a, ext === '.ass' || ext === '.ssa' ? sub : undefined);
        return {
          text: `${out.installed.length ? `Installed ${out.installed.join(', ')}.\n` : ''}Burned ${basename(sub)} into the video: ${out.path} (${humanBytes(out.size)}${cues.length ? `, ${cues.length} captions` : ''}).${out.note ? `\n${out.note}` : ''}`,
          data: { video: out.path, captions: cues.length },
        };
      }

      if (!info.audio) throw new Error(`${basename(file)} has no audio, so there is no speech to subtitle.`);
      if (a.burn_in && (!info.video || info.video.isImage)) throw new Error(`${basename(file)} is audio only, so there is no picture to burn subtitles into. Leave out burn_in.`);

      const language = a.language.trim().toLowerCase() === 'auto' ? undefined : whisperLanguage(a.language);
      let model: WhisperModel = WHISPER_MODELS[a.model === 'auto' ? (language === 'mr' ? 'best' : 'balanced') : a.model];
      if (a.translate && !model.translates) {
        lines.push(`Whisper large-v3-turbo cannot translate, so the balanced model (Whisper small) was used.`);
        model = WHISPER_MODELS.balanced;
      }
      const installed = await ensureSubtitles([model], { install: a.install_engine });
      const installNote = installed.length ? `Installed ${installed.join(' and ')}.` : undefined;

      const pcm = await decodeAudio(file);
      const seconds = pcm.length / SAMPLE_RATE;
      if (seconds < 0.3) throw new Error(`${basename(file)} has no audio to transcribe.`);
      reportProgress(0, seconds, `Transcribing ${fmtDuration(seconds)} of audio`);
      const t = await transcribe(pcm, {
        model, language, task: a.translate ? 'translate' : 'transcribe',
        progress: (done, total) => reportProgress(done, total, `Transcribed ${clock(done, 0)} of ${clock(total, 0)}`),
      });

      // Auto-detected languages the model cannot do well, and close calls, are worth a second try.
      if (!language && t.detected) {
        const d = t.detected;
        const pct = (p: number) => `${Math.round(p * 100)}%`;
        lines.push(`Detected language: ${languageName(d.code)} (${pct(d.probability)} sure).`);
        if (d.probability < 0.7) {
          const alt = d.others[0];
          lines.push(`That was a close call${alt ? ` (${languageName(alt.code)}: ${pct(alt.probability)})` : ''}. If the speech is in another language, call again with language set (e.g. language: "${alt?.code ?? 'hi'}").`);
        }
        if (d.code === 'mr' && model.id === 'balanced') lines.push('The balanced model cannot transcribe Marathi reliably: call again with language: "mr" (which uses the best model).');
      }
      if (a.translate && t.language === 'mr') lines.push('Translating Marathi is unreliable with Whisper small; check the English carefully.');

      cues = buildCues(t.segments, { maxChars: a.max_chars_per_line, maxLines: a.max_lines });
      const outLang = a.translate ? 'en' : t.language;
      const ext = `.${a.format}`;
      const subPath = outputPathFor(file, a, { suffix: a.translate ? 'en' : '', ext, multi: false });
      const body = a.format === 'srt' ? toSrt(cues)
        : a.format === 'vtt' ? toVtt(cues)
        : a.format === 'txt' ? toText(t.segments)
        : JSON.stringify({ language: outLang, source_language: t.language, model: model.about, duration: Math.round(seconds * 100) / 100, segments: t.segments.map((s) => ({ start: round(s.start), end: round(s.end), text: s.text })), captions: cues.map((c) => ({ start: round(c.start), end: round(c.end), text: c.lines.join('\n') })) }, null, 2) + '\n';
      writeOutputFile(subPath, body, a.overwrite);
      const took = (Date.now() - started) / 1000;

      if (!t.segments.length) {
        lines.unshift(`No speech found in ${basename(file)} (${fmtDuration(seconds)}). Wrote an empty ${a.format.toUpperCase()} file: ${subPath}.`);
      } else {
        lines.unshift(
          `${a.translate ? `English subtitles (translated from ${languageName(t.language)})` : `${languageName(t.language)} subtitles`}: ${subPath}`,
          `${cues.length} captions from ${fmtDuration(seconds)} of audio, made in ${fmtDuration(took)} with ${model.about}.`,
        );
        const preview = cues.slice(0, 3).map((c) => `  ${clock(c.start, 0)}  ${c.lines.join(' / ')}`);
        lines.push('First captions:', ...preview);
      }
      if (t.skippedSilence >= 30) lines.push(`Skipped ${fmtDuration(t.skippedSilence)} of silence.`);
      lines.push(...t.warnings);

      if (a.burn_in && cues.length) {
        const out = await burn(file, info, cues, a).catch((e: Error) => {
          // Fonts not downloaded yet: keep the subtitles made so far, and say how to finish.
          if (!/^Burning in /.test(e.message)) throw e;
          lines.push(e.message.replace('call again with install_engine: true',
            `call subtitles again with file, subtitles_file: "${subPath}" and install_engine: true to burn in the subtitles already saved (no need to transcribe again)`));
          return undefined;
        });
        if (out) {
        if (out.installed.length) lines.push(`Installed ${out.installed.join(', ')}.`);
        lines.push(`Video with burned-in subtitles: ${out.path} (${humanBytes(out.size)}).`);
        if (out.note) lines.push(out.note);
        data.video = out.path;
        }
      } else if (a.burn_in) lines.push('Nothing to burn in, so no video was made.');

      if (t.segments.length && !a.translate && ['hi', 'ta', 'mr', 'bn', 'te', 'kn', 'ml', 'gu', 'pa', 'ur'].includes(t.language)) {
        lines.push('Spelling in Indian languages is mostly phonetic: check names and important words before publishing. After correcting the file, burn it in with subtitles_file.');
      }
      if (installNote) lines.unshift(installNote);
      Object.assign(data, { file: subPath, format: a.format, language: outLang, source_language: t.language, detected: t.detected, captions: cues.length, seconds: round(seconds), model: model.id, warnings: t.warnings });
      return { text: lines.join('\n'), data };
    },
  }),
];

const round = (n: number) => Math.round(n * 100) / 100;

/** Re-encode the video with the captions drawn in. */
async function burn(
  file: string,
  info: Awaited<ReturnType<typeof probeFor>>,
  cues: Cue[],
  a: { font_size: keyof typeof FONT_SCALE; position: 'bottom' | 'top'; box: boolean; output_dir?: string; overwrite: boolean; install_engine: boolean },
  assFile?: string,
): Promise<{ path: string; size: number; note?: string; installed: string[] }> {
  const v = info.video!;
  const W = v.displayWidth || v.width;
  const H = v.displayHeight || v.height;
  const inExt = extname(file).toLowerCase();
  const ext = BURN_EXTS.includes(inExt) ? inExt : '.mp4';
  let installed: string[] = [];
  if (!assFile) installed = await ensureCaptionFonts(fontsFor(cues.map((c) => c.lines.join(' ')).join(' ')), { install: a.install_engine });
  else if (!hasFilter('subtitles')) throw new Error('This ffmpeg was built without libass, so it cannot draw .ass subtitles. Convert them to .srt, or install a full ffmpeg.');
  const out = outputPathFor(file, { output_dir: a.output_dir, overwrite: a.overwrite }, { suffix: 'subtitled', ext, multi: false });
  const tmp = mkdtempSync(join(tmpdir(), 'getmcp-subs-'));
  try {
    const codec = videoCodecArgs(ext, { crf: 20, copyAudio: ext !== '.webm' && !!info.audio, noAudio: !info.audio });
    const audio = info.audio ? ['-map', '0:a:0'] : [];
    let args: string[];
    if (assFile) {
      // An .ass file keeps its own styling, drawn by libass.
      args = ['-y', '-i', file, '-map', '0:v:0', ...audio, '-vf', `subtitles='${filterValue(assFile)}'`];
    } else {
      // Size from the shorter side, so portrait (phone) videos get readable text too.
      const fontSize = Math.max(14, Math.round(Math.min(W, H) * FONT_SCALE[a.font_size] * (H >= W ? 1.15 : 1)));
      const { list, y } = await renderCaptionTrack(cues, tmp, { width: W, height: H, fontSize, position: a.position, box: a.box });
      args = ['-y', '-i', file, '-f', 'concat', '-safe', '0', '-i', list,
        '-filter_complex', `[1:v]format=rgba[s];[0:v][s]overlay=0:${y}:eof_action=pass:format=auto[v]`, '-map', '[v]', ...audio];
    }
    await writeVia(out, a.overwrite, (t) => runFfmpeg([...args, ...codec.args, t]));
    return { path: out, size: statSync(out).size, note: codec.note, installed };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
