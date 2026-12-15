import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath, resolveInputPath } from '../lib/io.js';
import { humanBytes } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { reportProgress } from '../lib/run-context.js';
import { ffmpegUnavailable, probeFor, runFfmpeg, writeVia } from '../lib/ffmpeg.js';
import {
  STEM_MODELS, STEM_SAMPLE_RATE, type StemModel, type StemName, type StereoTrack,
  ensureStems, separateStems, stemsStatus,
} from '../lib/stem-engine.js';
import { encoderArgs } from './media-audio.js';

const MAX_MINUTES = 30;
const STEM_CHOICES = ['vocals', 'instrumental', 'drums', 'bass', 'other'] as const;
const FOUR_ONLY = new Set<StemName>(['drums', 'bass', 'other']);

/** Decode the first audio stream of any audio or video file to 44.1 kHz planar stereo Float32Arrays. */
async function decodeStereo(file: string): Promise<StereoTrack> {
  const maxBytes = MAX_MINUTES * 60 * STEM_SAMPLE_RATE * 2 * 4;
  const { stdout } = await runFfmpeg(
    ['-i', file, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', String(STEM_SAMPLE_RATE), '-f', 'f32le', '-'],
    { stdout: true, maxStdout: maxBytes },
  ).catch((e: Error) => {
    throw new Error(
      /too large/.test(e.message)
        ? `That recording is longer than ${MAX_MINUTES} minutes. Trim it into sections with audio_edit first.`
        : e.message,
    );
  });
  const buf = stdout.byteOffset % 4 ? Buffer.from(stdout) : stdout;
  const interleaved = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
  const samples = Math.floor(interleaved.length / 2);
  const left = new Float32Array(samples);
  const right = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    left[i] = interleaved[i * 2]!;
    right[i] = interleaved[i * 2 + 1]!;
  }
  return [left, right];
}

/** Encode planar stereo float32 samples into a standard 16-bit PCM WAV buffer. */
export function encodeWav16Stereo(track: StereoTrack, sampleRate = STEM_SAMPLE_RATE): Buffer {
  const [left, right] = track;
  const samples = left.length;
  const dataBytes = samples * 4; // 2 channels * 2 bytes/sample
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = PCM
  buf.writeUInt16LE(2, 22); // NumChannels = 2
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28); // ByteRate
  buf.writeUInt16LE(4, 32); // BlockAlign
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < samples; i++) {
    const l = Math.max(-1, Math.min(1, left[i]!));
    const r = Math.max(-1, Math.min(1, right[i]!));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(l * 32767))), off);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(r * 32767))), off + 2);
    off += 4;
  }
  return buf;
}

async function writeStem(track: StereoTrack, outPath: string, ext: string, bitrate: number | undefined, overwrite: boolean): Promise<number> {
  const wav = encodeWav16Stereo(track);
  if (ext === '.wav') {
    await writeVia(outPath, overwrite, async (tmp) => {
      writeFileSync(tmp, wav);
    });
    return statSync(outPath).size;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'getmcp-stem-'));
  try {
    const tmpWav = join(scratch, 'stem.wav');
    writeFileSync(tmpWav, wav);
    await writeVia(outPath, overwrite, async (tmp) => {
      await runFfmpeg(['-y', '-i', tmpWav, ...encoderArgs(ext, bitrate), tmp]);
    });
    return statSync(outPath).size;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const fmtDuration = (s: number) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

export function resolveStemPlan(args: {
  mode: '2stems' | '4stems';
  only?: StemName[];
  model: 'auto' | 'htdemucs' | 'vocals_best';
}): { targets: StemName[]; model: StemModel } {
  const defaultTargets: StemName[] = args.mode === '2stems' ? ['vocals', 'instrumental'] : ['vocals', 'drums', 'bass', 'other'];
  const targets = args.only?.length ? [...new Set(args.only)] : defaultTargets;
  const needsFour = args.mode === '4stems' || targets.some((s) => FOUR_ONLY.has(s));

  if (args.mode === '2stems' && targets.some((s) => FOUR_ONLY.has(s))) {
    throw new Error('In 2stems mode, only "vocals" and "instrumental" are available. Set mode: "4stems" for drums, bass and other.');
  }
  if (args.model === 'vocals_best' && needsFour) {
    throw new Error('The vocals_best model only separates vocals and instrumental (2stems). Use model: "htdemucs" (or "auto") for drums, bass and other.');
  }

  let model: StemModel;
  if (args.model === 'htdemucs') {
    model = STEM_MODELS.htdemucs;
  } else if (args.model === 'vocals_best') {
    model = STEM_MODELS.vocals_best;
  } else {
    const s = stemsStatus();
    model = !needsFour && s.models.vocals_best && !s.models.htdemucs ? STEM_MODELS.vocals_best : STEM_MODELS.htdemucs;
  }
  return { targets, model };
}

export const MEDIA_STEM_TOOLS = [
  defineTool({
    name: 'audio_separate',
    title: 'Separate audio stems',
    category: 'media',
    description:
      'Separate music or audio (or a video\'s audio track) into stems locally using HT-Demucs ONNX (Spleeter-style stem splitting and vocal removal, no cloud, no Python): ' +
      '2stems (default) splits into vocals (acapella) and instrumental (karaoke); 4stems splits into vocals, drums, bass and other. ' +
      'Pass `only` (e.g. ["vocals"] or ["instrumental"]) to save just the stems you want. ' +
      'model: "htdemucs" (166 MB, default — handles both 2stems and 4stems) or "vocals_best" (166 MB fine-tuned specialist for highest-quality 2-stem vocal isolation). ' +
      'Outputs WAV (default), FLAC, MP3, M4A, Ogg or Opus. Speed on a modern CPU: ~20–30 s for a 3-minute song. ' +
      'Needs a one-time download: if missing, ask the user, then pass install_engine: true (or `getmcp engine install stems`).',
    input: {
      file: z.string().describe('Path of the audio or video file to separate.'),
      mode: z.enum(['2stems', '4stems']).default('2stems').describe('2stems: vocals + instrumental. 4stems: vocals, drums, bass, other.'),
      only: z
        .array(z.enum(STEM_CHOICES))
        .min(1)
        .optional()
        .describe('Save only these stems (e.g. ["vocals"] for acapella or ["instrumental"] for karaoke).'),
      model: z
        .enum(['auto', 'htdemucs', 'vocals_best'])
        .default('auto')
        .describe('auto: htdemucs (166 MB, 2 or 4 stems). vocals_best: fine-tuned 2-stem vocal specialist (166 MB).'),
      format: z.enum(['wav', 'flac', 'mp3', 'm4a', 'ogg', 'opus']).default('wav').describe('Output audio format (default: lossless WAV).'),
      bitrate: z.number().int().min(64).max(320).optional().describe('Bitrate in kb/s for MP3, M4A, Ogg or Opus.'),
      output_dir: z.string().optional().describe('Folder to save stems into (default: next to the input file). Created if missing.'),
      prefix: z.string().optional().describe('Filename prefix for stems (default: input filename, e.g. song_vocals.wav).'),
      overwrite: z.boolean().default(false).describe('Allow replacing existing stem files.'),
      install_engine: z
        .boolean()
        .default(false)
        .describe('Download ONNX Runtime (~50 MB kept) and the HT-Demucs model (166 MB) if missing. Ask the user first.'),
    },
    unavailable: () =>
      ffmpegUnavailable() ??
      (stemsStatus().runtime && (stemsStatus().models.htdemucs || stemsStatus().models.vocals_best)
        ? undefined
        : 'the optional stem separation engine is not installed (`getmcp engine install stems`)'),
    selftest: (tmp) => ({ file: sample('audio.mp3'), mode: '2stems', output_dir: tmp }),
    example: {
      file: '~/Music/song.mp3',
      mode: '2stems',
      model: 'auto',
      format: 'wav',
      overwrite: false,
      install_engine: false,
    },
    async run(a) {
      const file = resolveInputPath(a.file);
      const { targets, model } = resolveStemPlan({ mode: a.mode, only: a.only, model: a.model });

      const info = await probeFor(file, 'any');
      if (!info.audio) throw new Error(`${basename(file)} has no audio stream to separate.`);

      const outDir = a.output_dir ? expandPath(a.output_dir) : dirname(file);
      const basePrefix = (a.prefix?.trim() || basename(file, extname(file))).replace(/[\\/]+/g, '_');
      const ext = `.${a.format}`;
      const paths = Object.fromEntries(targets.map((s) => [s, join(outDir, `${basePrefix}_${s}${ext}`)])) as Record<StemName, string>;

      if (!a.overwrite) {
        const existing = Object.values(paths).filter((p) => existsSync(p));
        if (existing.length) {
          throw new Error(`${existing[0]} already exists. Pass overwrite: true to replace existing stem files.`);
        }
      }

      const installed = await ensureStems(model, { install: a.install_engine });
      const installNote = installed.length ? `Installed ${installed.join(' and ')}.\n` : '';

      const started = Date.now();
      const mix = await decodeStereo(file);
      const seconds = mix[0].length / STEM_SAMPLE_RATE;
      if (seconds < 0.1) throw new Error(`${basename(file)} has no audio to separate.`);

      reportProgress(0, 1, `Separating ${fmtDuration(seconds)} of audio with ${model.id}`);
      const separated = await separateStems(mix, {
        model,
        progress: (done, total) => reportProgress(done, total, `Separated chunk ${done} of ${total}`),
      });

      mkdirSync(outDir, { recursive: true });
      const written: Record<string, { path: string; bytes: number }> = {};
      for (const stem of targets) {
        const track = separated[stem];
        if (!track) throw new Error(`Model "${model.id}" did not produce the "${stem}" stem.`);
        const bytes = await writeStem(track, paths[stem]!, ext, a.bitrate, a.overwrite);
        written[stem] = { path: paths[stem]!, bytes };
      }

      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      const lines = targets.map((s) => `  ${s.padEnd(12)} ${written[s]!.path} (${humanBytes(written[s]!.bytes)})`);
      return {
        text: `${installNote}Separated ${basename(file)} (${fmtDuration(seconds)}) into ${targets.length} stem${targets.length === 1 ? '' : 's'} using ${model.id} in ${elapsed} s:\n${lines.join('\n')}`,
        data: {
          model: model.id,
          mode: a.mode,
          duration_s: +seconds.toFixed(2),
          stems: Object.fromEntries(targets.map((s) => [s, written[s]!.path])),
          files: targets.map((s) => written[s]!.path),
        },
      };
    },
  }),
];
