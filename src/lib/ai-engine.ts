// Optional AI engine for image_background method "ai": ONNX Runtime plus a segmentation model,
// downloaded into ~/.getmcp/engines/ai only when the user agrees (install_engine: true, or
// `getmcp engine install ai`). Nothing here runs at install time and getmcp works without it.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, createReadStream } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { getmcpHome } from './paths.js';
import { getSharp } from './image.js';

/** ONNX Runtime version getmcp installs. Its npm package carries prebuilt CPU binaries for every platform. */
export const ORT_VERSION = '1.31.1';

export interface AiModel {
  id: 'quality' | 'fast';
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  size: number; // square input in pixels
  mean: [number, number, number];
  std: [number, number, number];
  about: string;
}

// Both models are Apache-2.0 (U²-Net and DIS/IS-Net by Xuebin Qin et al.); the ONNX exports are
// the ones published with rembg (MIT). Pinned by SHA-256.
export const AI_MODELS: Record<AiModel['id'], AiModel> = {
  quality: {
    id: 'quality', file: 'isnet-general-use.onnx',
    url: 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx',
    sha256: '60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a', bytes: 178_648_008,
    size: 1024, mean: [0.5, 0.5, 0.5], std: [1, 1, 1],
    about: 'IS-Net general use (170 MB): clean edges on people, products, animals and objects',
  },
  fast: {
    id: 'fast', file: 'u2netp.onnx',
    url: 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx',
    sha256: '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8', bytes: 4_574_861,
    size: 320, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225],
    about: 'U²-Net small (4.4 MB): quick, softer edges',
  },
};

export const engineDir = () => join(getmcpHome(), 'engines', 'ai');
const modelPath = (m: AiModel) => join(engineDir(), 'models', m.file);
const runtimeDir = () => join(engineDir(), 'node_modules', 'onnxruntime-node');

/** Platforms the bundled ONNX Runtime binaries cover. */
function platformSupported(): string | undefined {
  const ok = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'];
  const me = `${process.platform}-${process.arch}`;
  return ok.includes(me) ? undefined : `ONNX Runtime ${ORT_VERSION} has no build for ${me}${me === 'darwin-x64' ? ' (Intel Macs)' : ''}.`;
}

export interface EngineStatus { runtime: boolean; models: Record<string, boolean>; dir: string; unsupported?: string }
export function engineStatus(): EngineStatus {
  return {
    runtime: existsSync(join(runtimeDir(), 'package.json')),
    models: Object.fromEntries(Object.values(AI_MODELS).map((m) => [m.id, existsSync(modelPath(m)) && statSync(modelPath(m)).size === m.bytes])),
    dir: engineDir(),
    unsupported: platformSupported(),
  };
}

const MB = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

/** What a first use would download, for the message that asks the user. */
export function installPlan(model: AiModel): string {
  const s = engineStatus();
  const parts: string[] = [];
  if (!s.runtime) parts.push('ONNX Runtime (about 300 MB to download; about 50 MB kept for this computer)');
  if (!s.models[model.id]) parts.push(`the ${model.about.split(' (')[0]} model (${MB(model.bytes)})`);
  return parts.join(' and ');
}

export function npmCli(): string[] | undefined {
  const node = dirname(process.execPath);
  const candidates = [
    join(node, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows layout
    join(node, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Unix layout
    process.env.npm_execpath ?? '',
  ];
  const cli = candidates.find((p) => p && p.endsWith('.js') && existsSync(p));
  return cli ? [process.execPath, cli] : undefined;
}

export function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, npm_config_update_notifier: 'false' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${(stderr || stdout || err.message).trim().split(/\r?\n/).slice(-6).join('\n')}`));
      else resolve(stdout);
    });
  });
}

async function installRuntime(log: (s: string) => void): Promise<void> {
  const dir = engineDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'getmcp-engine-ai', private: true, description: 'Optional AI engine for getmcp. Safe to delete; getmcp downloads it again when needed.' }, null, 2));
  const npm = npmCli();
  if (!npm) throw new Error('Could not find npm next to Node.js, which is needed to install ONNX Runtime. Reinstall Node.js with npm, then try again.');
  log(`Installing ONNX Runtime ${ORT_VERSION}…`);
  // --ignore-scripts: its install script only fetches optional CUDA files; the CPU build is in the package.
  await run(npm[0]!, [npm[1]!, 'install', `onnxruntime-node@${ORT_VERSION}`, '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--no-package-lock'], dir, 15 * 60_000);
  pruneOrtBinaries(runtimeDir());
}

/** Delete onnxruntime-node's binaries for other systems (they are most of its size). */
export function pruneOrtBinaries(ortDir: string): void {
  const bin = join(ortDir, 'bin');
  if (!existsSync(bin)) return;
  for (const napi of readdirSync(bin)) {
    for (const os of readdirSync(join(bin, napi))) {
      const osDir = join(bin, napi, os);
      if (os !== process.platform) { rmSync(osDir, { recursive: true, force: true }); continue; }
      for (const arch of readdirSync(osDir)) if (arch !== process.arch) rmSync(join(osDir, arch), { recursive: true, force: true });
    }
  }
}

export async function sha256(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** Download a file, check its SHA-256, then move it into place (nothing is left behind on failure). */
export async function downloadVerified(url: string, dest: string, expected: string, label: string): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000) });
  } catch (e) {
    throw new Error(`Could not download ${label}: ${(e as Error).message}. Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.`);
  }
  if (!res.ok || !res.body) throw new Error(`Could not download ${label}: HTTP ${res.status}.`);
  try {
    await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), createWriteStream(part));
    const got = await sha256(part);
    if (got !== expected) throw new Error(`${label} failed its checksum (got ${got.slice(0, 12)}…, expected ${expected.slice(0, 12)}…). Nothing was installed.`);
    renameSync(part, dest);
  } finally {
    rmSync(part, { force: true });
  }
}

async function downloadModel(m: AiModel, log: (s: string) => void): Promise<void> {
  log(`Downloading ${m.file} (${MB(m.bytes)})…`);
  await downloadVerified(m.url, modelPath(m), m.sha256, m.file);
}

/** Make sure the runtime and model are present, installing them when allowed. */
export async function ensureEngine(model: AiModel, o: { install: boolean; log?: (s: string) => void }): Promise<string[]> {
  const unsupported = platformSupported();
  if (unsupported) throw new Error(`${unsupported} Use method "auto" or "color" for plain backgrounds instead.`);
  const s = engineStatus();
  if (s.runtime && s.models[model.id]) return [];
  if (!o.install) {
    throw new Error(
      `AI background removal needs a one-time download: ${installPlan(model)}, into ${engineDir()}. ` +
      'Ask the user whether to download it. If they agree, call again with install_engine: true (or they can run `getmcp engine install ai`). ' +
      'For plain or single-colour backgrounds, method "auto" works without it.',
    );
  }
  const done: string[] = [];
  const log = o.log ?? (() => {});
  if (!s.runtime) { await installRuntime(log); done.push(`ONNX Runtime ${ORT_VERSION}`); }
  if (!s.models[model.id]) { await downloadModel(model, log); done.push(model.file); }
  return done;
}

// The parts of onnxruntime-node getmcp uses (the package lives in the engine folder, not in getmcp's dependencies).
interface OrtSession { inputNames: readonly string[]; outputNames: readonly string[]; run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown }>> }
interface Ort {
  InferenceSession: { create(path: string, opts?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}
let ort: Ort | undefined;
const sessions = new Map<string, Promise<OrtSession>>();

function loadOrt(): Ort {
  if (!ort) {
    try {
      ort = createRequire(join(engineDir(), 'package.json'))('onnxruntime-node') as Ort;
    } catch (e) {
      throw new Error(`ONNX Runtime in ${engineDir()} could not load (${(e as Error).message.split('\n')[0]}). Run \`getmcp engine remove ai\`, then install it again.`);
    }
  }
  return ort;
}

/**
 * Foreground mask (0–255, one byte per pixel) for an RGB image, the size of the image.
 * Preprocessing matches the models' training: resize to a square, scale by the image's
 * maximum, normalise per channel; the output is min–max scaled.
 */
export async function foregroundMask(rgb: Buffer, width: number, height: number, model: AiModel): Promise<Buffer> {
  const sharp = await getSharp();
  const lib = loadOrt();
  const key = model.file;
  if (!sessions.has(key)) sessions.set(key, lib.InferenceSession.create(modelPath(model), { graphOptimizationLevel: 'all' }));
  const session = await sessions.get(key)!;
  const S = model.size;
  const small = await sharp(rgb, { raw: { width, height, channels: 3 } }).resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
  if (small.info.channels !== 3) throw new Error(`Expected 3 channels, got ${small.info.channels}.`);
  let max = 1;
  for (const v of small.data) if (v > max) max = v;
  const plane = S * S;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) input[c * plane + i] = (small.data[i * 3 + c]! / max - model.mean[c]!) / model.std[c]!;
  const out = await session.run({ [session.inputNames[0]!]: new lib.Tensor('float32', input, [1, 3, S, S]) });
  const pred = out[session.outputNames[0]!]!.data as Float32Array;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < plane; i++) { const v = pred[i]!; if (v < lo) lo = v; if (v > hi) hi = v; }
  const span = hi - lo || 1;
  const m = Buffer.alloc(plane);
  for (let i = 0; i < plane; i++) m[i] = Math.round(((pred[i]! - lo) / span) * 255);
  const full = await sharp(m, { raw: { width: S, height: S, channels: 1 } }).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  if (full.info.channels !== 1 || full.data.length !== width * height) throw new Error('Mask has the wrong shape.');
  return full.data;
}

export function removeEngine(): boolean {
  const dir = engineDir();
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  sessions.clear();
  ort = undefined;
  return true;
}
