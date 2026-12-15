// Optional audio stem separation engine for audio_separate: ONNX Runtime plus HT-Demucs ONNX
// models (MIT-licensed), downloaded into ~/.getmcp/engines/stems only when the user agrees
// (install_engine: true, or `getmcp engine install stems`). Everything runs locally on CPU.
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getmcpHome } from './paths.js';
import { ORT_VERSION, downloadVerified, npmCli, pruneOrtBinaries, run } from './ai-engine.js';

export const STEM_SAMPLE_RATE = 44_100;
/** HT-Demucs ONNX graphs take fixed 7.8 s stereo segments at 44.1 kHz (343,980 samples). */
export const SEGMENT_SAMPLES = Math.round(7.8 * STEM_SAMPLE_RATE); // 343,980
export const OVERLAP_SAMPLES = Math.floor(SEGMENT_SAMPLES / 4); // 85,995
export const STRIDE_SAMPLES = SEGMENT_SAMPLES - OVERLAP_SAMPLES; // 257,985

export const FOUR_STEMS = ['drums', 'bass', 'other', 'vocals'] as const;
export type FourStem = (typeof FOUR_STEMS)[number];
export type StemName = FourStem | 'instrumental';

export interface StemModel {
  id: 'htdemucs' | 'vocals_best';
  file: string;
  repo: string;
  /** Pinned Hugging Face commit SHA; every download is verified against its SHA-256. */
  revision: string;
  sha256: string;
  bytes: number;
  stems: '4stems' | '2stems';
  about: string;
}

// Both models are MIT-licensed ONNX exports of Meta's Hybrid Transformer Demucs v4 (fp16 weights,
// computed in fp32 at runtime — half the download with ~6e-5 max abs diff vs fp32 weights).
export const STEM_MODELS: Record<StemModel['id'], StemModel> = {
  htdemucs: {
    id: 'htdemucs',
    file: 'htdemucs_fp16weights.onnx',
    repo: 'StemSplitio/htdemucs-onnx',
    revision: 'd54ed9eb60e258ea82131c6ee14578628816456a',
    sha256: 'd05c269d0178d2a72ad484b10b11dd370193fc923201c3b27a99f848745db70a',
    bytes: 165_612_636,
    stems: '4stems',
    about: 'HT-Demucs v4 (166 MB): 4 stems (vocals, drums, bass, other) and 2-stem karaoke/acapella',
  },
  vocals_best: {
    id: 'vocals_best',
    file: 'htdemucs_ft_vocals_fp16weights.onnx',
    repo: 'StemSplitio/htdemucs-ft-vocals-onnx',
    revision: '2ef0d757d3e226d0da85fb8c71514f464fcabdd0',
    sha256: '0cbe651f535415c9d26a7bb614f7d322dd5a080fa0298f2e50f478030a994dce',
    bytes: 165_612_636,
    stems: '2stems',
    about: 'HT-Demucs FT vocals specialist (166 MB): highest-quality 2-stem vocals + instrumental',
  },
};

export const stemsDir = () => join(getmcpHome(), 'engines', 'stems');
const modelPath = (m: StemModel) => join(stemsDir(), 'models', m.file);
const runtimeDir = () => join(stemsDir(), 'node_modules', 'onnxruntime-node');

/** Platforms the bundled ONNX Runtime binaries cover. */
export function stemsUnsupported(): string | undefined {
  const ok = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'];
  const me = `${process.platform}-${process.arch}`;
  return ok.includes(me)
    ? undefined
    : `The stem separation engine (ONNX Runtime ${ORT_VERSION}) has no build for ${me}${me === 'darwin-x64' ? ' (Intel Macs)' : ''}.`;
}

export interface StemsStatus {
  runtime: boolean;
  models: Record<StemModel['id'], boolean>;
  dir: string;
  unsupported?: string;
}

export function stemsStatus(): StemsStatus {
  const has = (m: StemModel) => existsSync(modelPath(m)) && statSync(modelPath(m)).size === m.bytes;
  return {
    runtime: existsSync(join(runtimeDir(), 'package.json')),
    models: {
      htdemucs: has(STEM_MODELS.htdemucs),
      vocals_best: has(STEM_MODELS.vocals_best),
    },
    dir: stemsDir(),
    unsupported: stemsUnsupported(),
  };
}

const MB = (n: number) => `${Math.round(n / 1_000_000)} MB`;

export function stemsInstallPlan(model: StemModel): string {
  const s = stemsStatus();
  const parts: string[] = [];
  if (!s.runtime) parts.push('ONNX Runtime (about 300 MB to download; about 50 MB kept for this computer)');
  if (!s.models[model.id]) parts.push(`the ${model.about.split(' (')[0]} model (${MB(model.bytes)})`);
  return parts.join(' and ');
}

async function installRuntime(log: (s: string) => void): Promise<void> {
  const dir = stemsDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'getmcp-engine-stems',
        private: true,
        description: 'Optional audio stem separation engine for getmcp. Safe to delete; getmcp downloads it again when needed.',
      },
      null,
      2,
    ),
  );
  const npm = npmCli();
  if (!npm) throw new Error('Could not find npm next to Node.js, which is needed to install ONNX Runtime. Reinstall Node.js with npm, then try again.');
  log(`Installing ONNX Runtime ${ORT_VERSION}…`);
  // --ignore-scripts: its install script only fetches optional CUDA files; the CPU build is in the package.
  await run(
    npm[0]!,
    [npm[1]!, 'install', `onnxruntime-node@${ORT_VERSION}`, '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--no-package-lock'],
    dir,
    15 * 60_000,
  );
  pruneOrtBinaries(runtimeDir());
}

async function downloadModel(m: StemModel, log: (s: string) => void): Promise<void> {
  log(`Downloading ${m.file} (${MB(m.bytes)})…`);
  const url = `https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`;
  await downloadVerified(url, modelPath(m), m.sha256, m.file);
}

/** Make sure the runtime and model are present, installing them when allowed. */
export async function ensureStems(model: StemModel, o: { install: boolean; log?: (s: string) => void }): Promise<string[]> {
  const unsupported = stemsUnsupported();
  if (unsupported) throw new Error(`${unsupported} Local stem separation cannot run on this computer.`);
  const s = stemsStatus();
  if (s.runtime && s.models[model.id]) return [];
  if (!o.install) {
    const flag = model.id === 'htdemucs' ? '' : ` --model ${model.id}`;
    throw new Error(
      `Audio stem separation needs a one-time download: ${stemsInstallPlan(model)}, into ${stemsDir()}. Everything then runs locally on this computer. ` +
        `Ask the user whether to download it. If they agree, call again with install_engine: true (or they can run \`getmcp engine install stems${flag}\`).`,
    );
  }
  const done: string[] = [];
  const log = o.log ?? (() => {});
  if (!s.runtime) {
    await installRuntime(log);
    done.push(`ONNX Runtime ${ORT_VERSION}`);
  }
  if (!s.models[model.id]) {
    await downloadModel(model, log);
    done.push(`${model.about.split(' (')[0]} (${MB(model.bytes)})`);
  }
  return done;
}

export function removeStems(model?: StemModel): boolean {
  closeStems();
  if (model) {
    const file = modelPath(model);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }
  const dir = stemsDir();
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- chunking & overlap-add

export interface ChunkSpan {
  start: number;
  end: number;
  fadeIn: boolean;
  fadeOut: boolean;
}

/**
 * Plan overlapping fixed-length segments covering [0, totalSamples).
 * Adjacent chunks overlap by `overlap` samples; the first chunk has no fade-in and the last
 * has no fade-out so every sample's weights sum to exactly 1.0 with zero boundary artifacts.
 */
export function chunkPlan(totalSamples: number, segLen = SEGMENT_SAMPLES, overlap = OVERLAP_SAMPLES): ChunkSpan[] {
  if (totalSamples <= 0) return [];
  if (totalSamples <= segLen) return [{ start: 0, end: totalSamples, fadeIn: false, fadeOut: false }];
  const stride = segLen - overlap;
  const nChunks = 1 + Math.ceil((totalSamples - segLen) / stride);
  const spans: ChunkSpan[] = [];
  for (let i = 0; i < nChunks; i++) {
    const start = i * stride;
    const end = Math.min(start + segLen, totalSamples);
    spans.push({ start, end, fadeIn: i > 0, fadeOut: i < nChunks - 1 });
  }
  return spans;
}

/** Crossfade weights for a chunk span. Linear fades sum to 1.0 across every overlap. */
export function chunkWeights(span: ChunkSpan, overlap = OVERLAP_SAMPLES): Float32Array {
  const len = span.end - span.start;
  const w = new Float32Array(len).fill(1);
  if (span.fadeIn) {
    const n = Math.min(overlap, len);
    for (let i = 0; i < n; i++) w[i] = (i + 0.5) / overlap;
  }
  if (span.fadeOut) {
    const n = Math.min(overlap, len);
    for (let i = 0; i < n; i++) w[len - n + i] *= 1 - (i + 0.5) / overlap;
  }
  return w;
}

// ---------------------------------------------------------------- ONNX runtime & inference

interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>>;
  release?: () => Promise<void>;
}
interface Ort {
  InferenceSession: { create(path: string, opts?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}

let ort: Ort | undefined;
function loadOrt(): Ort {
  if (!ort) {
    try {
      ort = createRequire(join(stemsDir(), 'package.json'))('onnxruntime-node') as Ort;
    } catch (e) {
      throw new Error(
        `ONNX Runtime in ${stemsDir()} could not load (${(e as Error).message.split('\n')[0]}). Run \`getmcp engine remove stems\`, then install it again.`,
      );
    }
  }
  return ort;
}

// One loaded model at a time, kept for two minutes after its last use (the MCP server is long-lived).
let loaded: { id: string; session: Promise<OrtSession>; timer?: NodeJS.Timeout } | undefined;
async function sessionFor(m: StemModel): Promise<OrtSession> {
  if (loaded && loaded.id !== m.id) closeStems();
  if (!loaded) {
    const lib = loadOrt();
    const session = lib.InferenceSession.create(modelPath(m), {
      graphOptimizationLevel: 'all',
      executionProviders: ['cpu'],
      logSeverityLevel: 3,
    });
    loaded = { id: m.id, session };
    session.catch(() => {
      loaded = undefined;
    });
  }
  if (loaded.timer) clearTimeout(loaded.timer);
  loaded.timer = setTimeout(closeStems, 120_000);
  loaded.timer.unref();
  return loaded.session;
}

/** Free the loaded model now (tests and the CLI call this so the process can exit). */
export function closeStems(): void {
  if (!loaded) return;
  if (loaded.timer) clearTimeout(loaded.timer);
  void loaded.session.then((s) => s.release?.()).catch(() => {});
  loaded = undefined;
}

export type StereoTrack = [Float32Array, Float32Array];

/**
 * Separate a 44.1 kHz stereo track into stems using HT-Demucs ONNX.
 * - `htdemucs` returns `drums`, `bass`, `other`, `vocals`, and `instrumental` (= drums + bass + other).
 * - `vocals_best` returns `vocals` and `instrumental` (= mix - vocals).
 */
export async function separateStems(
  mix: StereoTrack,
  o: { model: StemModel; progress?: (doneChunks: number, totalChunks: number) => void },
): Promise<Partial<Record<StemName, StereoTrack>>> {
  const total = mix[0].length;
  if (total === 0 || mix[1].length !== total) throw new Error('Input audio channels are empty or mismatched.');

  const lib = loadOrt();
  const session = await sessionFor(o.model);
  const inputName = session.inputNames[0] ?? 'mix';
  const outputName = session.outputNames[0] ?? 'stems';
  const spans = chunkPlan(total);
  const wantRows = o.model.id === 'vocals_best' ? [3] : [0, 1, 2, 3];

  const accum = new Map<number, StereoTrack>();
  for (const row of wantRows) accum.set(row, [new Float32Array(total), new Float32Array(total)]);
  const weight = new Float32Array(total);
  const chunkBuf = new Float32Array(2 * SEGMENT_SAMPLES);

  for (let idx = 0; idx < spans.length; idx++) {
    const span = spans[idx]!;
    const clen = span.end - span.start;
    chunkBuf.fill(0);
    chunkBuf.subarray(0, clen).set(mix[0].subarray(span.start, span.end));
    chunkBuf.subarray(SEGMENT_SAMPLES, SEGMENT_SAMPLES + clen).set(mix[1].subarray(span.start, span.end));

    const res = await session.run({ [inputName]: new lib.Tensor('float32', chunkBuf, [1, 2, SEGMENT_SAMPLES]) });
    const out = res[outputName]!.data as Float32Array; // (1, 4, 2, SEGMENT_SAMPLES) flat
    const w = chunkWeights(span);

    for (const row of wantRows) {
      const dst = accum.get(row)!;
      const baseL = row * 2 * SEGMENT_SAMPLES;
      const baseR = baseL + SEGMENT_SAMPLES;
      const dstL = dst[0];
      const dstR = dst[1];
      for (let s = 0; s < clen; s++) {
        const ws = w[s]!;
        dstL[span.start + s] = dstL[span.start + s]! + out[baseL + s]! * ws;
        dstR[span.start + s] = dstR[span.start + s]! + out[baseR + s]! * ws;
      }
    }
    for (let s = 0; s < clen; s++) weight[span.start + s] = weight[span.start + s]! + w[s]!;
    o.progress?.(idx + 1, spans.length);
  }

  for (const [, [L, R]] of accum) {
    for (let s = 0; s < total; s++) {
      const inv = 1 / Math.max(weight[s]!, 1e-8);
      L[s] = L[s]! * inv;
      R[s] = R[s]! * inv;
    }
  }

  if (o.model.id === 'vocals_best') {
    const vocals = accum.get(3)!;
    const instL = new Float32Array(total);
    const instR = new Float32Array(total);
    for (let s = 0; s < total; s++) {
      instL[s] = mix[0][s]! - vocals[0][s]!;
      instR[s] = mix[1][s]! - vocals[1][s]!;
    }
    return { vocals, instrumental: [instL, instR] };
  }

  const drums = accum.get(0)!;
  const bass = accum.get(1)!;
  const other = accum.get(2)!;
  const vocals = accum.get(3)!;
  const instL = new Float32Array(total);
  const instR = new Float32Array(total);
  for (let s = 0; s < total; s++) {
    instL[s] = drums[0][s]! + bass[0][s]! + other[0][s]!;
    instR[s] = drums[1][s]! + bass[1][s]! + other[1][s]!;
  }
  return { drums, bass, other, vocals, instrumental: [instL, instR] };
}
