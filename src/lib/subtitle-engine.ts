// Optional speech-to-text engine for the subtitles tool: transformers.js (ONNX Runtime) running
// OpenAI's Whisper models, installed into ~/.getmcp/engines/subtitles only when the user agrees
// (install_engine: true, or `getmcp engine install subtitles`). Everything runs on this computer.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { getmcpHome } from './paths.js';
import { downloadVerified, npmCli, pruneOrtBinaries, run } from './ai-engine.js';

export const TRANSFORMERS_VERSION = '4.3.2';

interface ModelFile { path: string; bytes: number; sha256: string }
export interface WhisperModel {
  id: 'balanced' | 'best';
  repo: string;
  /** Pinned commit of the Hugging Face repository; every file is checked against its SHA-256. */
  revision: string;
  about: string;
  /** Whisper large-v3-turbo was not trained to translate. */
  translates: boolean;
  files: ModelFile[];
}

// Both are OpenAI's Whisper (MIT), as ONNX exports from onnx-community, 8-bit quantised.
export const WHISPER_MODELS: Record<WhisperModel['id'], WhisperModel> = {
  balanced: {
    id: 'balanced', repo: 'onnx-community/whisper-small', revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
    about: 'Whisper small', translates: true,
    files: [
      { path: 'config.json', bytes: 2227, sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18' },
      { path: 'generation_config.json', bytes: 3893, sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0' },
      { path: 'preprocessor_config.json', bytes: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
      { path: 'tokenizer.json', bytes: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
      { path: 'tokenizer_config.json', bytes: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
      { path: 'onnx/encoder_model_quantized.onnx', bytes: 92326160, sha256: 'a43a83f3c5361cd591cfa7c36f14b43cf7cb22f47a415cc14a8d557be800fa92' },
      { path: 'onnx/decoder_model_merged_quantized.onnx', bytes: 156750845, sha256: 'ec07c3cbb64172c39791e26ee870a65ac22b458c36722bfe2776b3dbf741e0c9' },
    ],
  },
  best: {
    id: 'best', repo: 'onnx-community/whisper-large-v3-turbo', revision: '360ebcde2559d60bb474678be3c1de9ef347d01a',
    about: 'Whisper large-v3-turbo', translates: false,
    files: [
      { path: 'config.json', bytes: 1332, sha256: '35cd83669f75bc2867f3b3a4461850392d5e308cd6ea951c3700539883c28df1' },
      { path: 'generation_config.json', bytes: 3897, sha256: '16f95291d2f47c944d3c2b19390bba7965666555c1ea2a0bdc850d1fab45612f' },
      { path: 'preprocessor_config.json', bytes: 340, sha256: '7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711' },
      { path: 'tokenizer.json', bytes: 2480617, sha256: '6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca' },
      { path: 'tokenizer_config.json', bytes: 282843, sha256: '844b642c73a91359722f47b35705f7174686df33d252695d8572cf9ac03a6389' },
      { path: 'onnx/encoder_model_quantized.onnx', bytes: 644822195, sha256: 'd2f853dc3254fdc0079f55dd4433ea716ac98ec5574d3b475f288f2a77cebba9' },
      { path: 'onnx/decoder_model_merged_quantized.onnx', bytes: 439936716, sha256: '61481bd3be3a445d5a4b9070e8f8b2c6cc4fbbbbdc9f0e7ed048a132b8b84e0d' },
    ],
  },
};

export const modelBytes = (m: WhisperModel) => m.files.reduce((s, f) => s + f.bytes, 0);
const MB = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

/** Whisper's languages (ISO 639-1 codes, as the model uses them). */
export const WHISPER_LANGUAGES: Record<string, string> = Object.fromEntries(
  ('en:English,hi:Hindi,ta:Tamil,mr:Marathi,bn:Bengali,te:Telugu,kn:Kannada,ml:Malayalam,gu:Gujarati,pa:Punjabi,ur:Urdu,' +
    'ne:Nepali,sa:Sanskrit,as:Assamese,si:Sinhala,sd:Sindhi,zh:Chinese,yue:Cantonese,de:German,es:Spanish,ru:Russian,ko:Korean,' +
    'fr:French,ja:Japanese,pt:Portuguese,tr:Turkish,pl:Polish,ca:Catalan,nl:Dutch,ar:Arabic,sv:Swedish,it:Italian,id:Indonesian,' +
    'fi:Finnish,vi:Vietnamese,he:Hebrew,uk:Ukrainian,el:Greek,ms:Malay,cs:Czech,ro:Romanian,da:Danish,hu:Hungarian,no:Norwegian,' +
    'th:Thai,hr:Croatian,bg:Bulgarian,lt:Lithuanian,la:Latin,mi:Maori,cy:Welsh,sk:Slovak,fa:Persian,lv:Latvian,sr:Serbian,' +
    'az:Azerbaijani,sl:Slovenian,et:Estonian,mk:Macedonian,br:Breton,eu:Basque,is:Icelandic,hy:Armenian,mn:Mongolian,bs:Bosnian,' +
    'kk:Kazakh,sq:Albanian,sw:Swahili,gl:Galician,km:Khmer,sn:Shona,yo:Yoruba,so:Somali,af:Afrikaans,oc:Occitan,ka:Georgian,' +
    'be:Belarusian,tg:Tajik,am:Amharic,yi:Yiddish,lo:Lao,uz:Uzbek,fo:Faroese,ht:Haitian Creole,ps:Pashto,tk:Turkmen,nn:Nynorsk,' +
    'mt:Maltese,lb:Luxembourgish,my:Myanmar,bo:Tibetan,tl:Tagalog,mg:Malagasy,tt:Tatar,haw:Hawaiian,ln:Lingala,ha:Hausa,' +
    'ba:Bashkir,jw:Javanese,su:Sundanese')
    .split(',').map((p) => p.split(':') as [string, string]),
);
// Three-letter codes (as the ocr tool uses) for the common ones.
const ALIASES: Record<string, string> = {
  eng: 'en', hin: 'hi', tam: 'ta', mar: 'mr', ben: 'bn', tel: 'te', kan: 'kn', mal: 'ml', guj: 'gu', pan: 'pa', urd: 'ur',
  nep: 'ne', san: 'sa', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', spa: 'es', por: 'pt', ita: 'it', nld: 'nl', rus: 'ru',
  ara: 'ar', jpn: 'ja', kor: 'ko', zho: 'zh', chi: 'zh', 'chi_sim': 'zh', 'chi_tra': 'zh', iw: 'he', jv: 'jw',
};

/** A language code or English name → Whisper's code. */
export function whisperLanguage(v: string): string {
  const s = v.trim().toLowerCase();
  if (WHISPER_LANGUAGES[s]) return s;
  if (ALIASES[s]) return ALIASES[s]!;
  const byName = Object.entries(WHISPER_LANGUAGES).find(([, n]) => n.toLowerCase() === s);
  if (byName) return byName[0];
  throw new Error(`Whisper does not know the language "${v}". Use a code such as en, hi, ta, mr, or leave language as "auto".`);
}
export const languageName = (code: string) => WHISPER_LANGUAGES[code] ?? code;

// ---------------------------------------------------------------- installing

export const subtitlesDir = () => join(getmcpHome(), 'engines', 'subtitles');
const modelsDir = () => join(subtitlesDir(), 'models');
const runtimePkg = () => join(subtitlesDir(), 'node_modules', '@huggingface', 'transformers', 'package.json');
const filePath = (m: WhisperModel, f: ModelFile) => join(modelsDir(), ...m.repo.split('/'), ...f.path.split('/'));

/** onnxruntime-node (which transformers.js uses) has builds for these systems only. */
export function subtitlesUnsupported(): string | undefined {
  const me = `${process.platform}-${process.arch}`;
  return ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'].includes(me)
    ? undefined
    : `The speech engine (ONNX Runtime) has no build for ${me}${me === 'darwin-x64' ? ' (Intel Macs)' : ''}.`;
}

export interface SubtitlesStatus { runtime: boolean; models: Record<string, boolean>; dir: string; unsupported?: string }
export function subtitlesStatus(): SubtitlesStatus {
  const has = (m: WhisperModel) => m.files.every((f) => existsSync(filePath(m, f)) && statSync(filePath(m, f)).size === f.bytes);
  return {
    runtime: existsSync(runtimePkg()),
    models: Object.fromEntries(Object.values(WHISPER_MODELS).map((m) => [m.id, has(m)])),
    dir: subtitlesDir(),
    unsupported: subtitlesUnsupported(),
  };
}

function plan(models: WhisperModel[]): string {
  const s = subtitlesStatus();
  const parts: string[] = [];
  if (!s.runtime) parts.push('the speech engine (transformers.js and ONNX Runtime, about 100 MB, with fonts for burning in Indian scripts)');
  for (const m of models) if (!s.models[m.id]) parts.push(`the ${m.about} model (${MB(modelBytes(m))})`);
  return parts.join(' and ');
}

async function installRuntime(log: (s: string) => void): Promise<void> {
  const dir = subtitlesDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'getmcp-engine-subtitles', private: true, description: 'Optional speech-to-text engine for getmcp. Safe to delete; getmcp downloads it again when needed.' }, null, 2));
  const npm = npmCli();
  if (!npm) throw new Error('Could not find npm next to Node.js, which is needed to install the speech engine. Reinstall Node.js with npm, then try again.');
  log(`Installing transformers.js ${TRANSFORMERS_VERSION}…`);
  // --ignore-scripts: onnxruntime-node's script only fetches optional CUDA files; the CPU build is in the package.
  await run(npm[0]!, [npm[1]!, 'install', `@huggingface/transformers@${TRANSFORMERS_VERSION}`, '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--no-package-lock'], dir, 20 * 60_000);
  // Most of the download is code getmcp never runs here: other systems' ONNX Runtime builds, and the
  // browser (WebAssembly) runtime, which transformers.js does not load under Node.
  const nm = join(dir, 'node_modules');
  pruneOrtBinaries(join(nm, 'onnxruntime-node'));
  rmSync(join(nm, 'onnxruntime-web', 'dist'), { recursive: true, force: true });
  for (const d of ['@types', join('@img', 'sharp-wasm32')]) rmSync(join(nm, d), { recursive: true, force: true });
}

async function installModel(m: WhisperModel, log: (s: string) => void): Promise<void> {
  log(`Downloading the ${m.about} model (${MB(modelBytes(m))})…`);
  for (const f of m.files) {
    const dest = filePath(m, f);
    if (existsSync(dest) && statSync(dest).size === f.bytes) continue;
    await downloadVerified(`https://huggingface.co/${m.repo}/resolve/${m.revision}/${f.path}`, dest, f.sha256, `${m.about} ${f.path}`);
  }
}

// ---------------------------------------------------------------- caption fonts

/**
 * Fonts for burning in captions in scripts the bundled DejaVu lacks: Google's Noto (SIL Open
 * Font License), from a pinned commit of notofonts.github.io, each checked against its SHA-256.
 */
const NOTO_COMMIT = 'a8831931a4448acfd28a3a2f21b128146e83a3a4';
export interface CaptionFont { script: string; family: string; file: string; bytes: number; sha256: string; test: RegExp }
export const CAPTION_FONTS: CaptionFont[] = ([
  ['Devanagari', 'Noto Sans Devanagari', 'NotoSansDevanagari', 250176, '6a09c8d797cfc803d32cdc731e809424d74cbaff59f503de34ade421a08e5bc2', /\p{Script=Devanagari}/u],
  ['Tamil', 'Noto Sans Tamil', 'NotoSansTamil', 77176, '683682d585698b8b44da066d4903762d8aaa471bdffb919ac869753689ba3950', /\p{Script=Tamil}/u],
  ['Bengali', 'Noto Sans Bengali', 'NotoSansBengali', 144828, '923c6a4c2eb618a57ed83f4bca855b4f5287b87906a4d9df40a2ffa8ebd8c2e8', /\p{Script=Bengali}/u],
  ['Telugu', 'Noto Sans Telugu', 'NotoSansTelugu', 243412, 'ec98c4f82abfe52ebe00be298d39c469deb86cf027929987759ba1eab361fbb4', /\p{Script=Telugu}/u],
  ['Kannada', 'Noto Sans Kannada', 'NotoSansKannada', 187208, '3db1507b3f856185fc7c00dc0addfd4797a8ea6955b86d1d21fa659cc9d5e849', /\p{Script=Kannada}/u],
  ['Malayalam', 'Noto Sans Malayalam', 'NotoSansMalayalam', 118480, 'd5c52d4fdf019feb21cdb748573308fa5fdd94a81d5bc71c603c076207039590', /\p{Script=Malayalam}/u],
  ['Gujarati', 'Noto Sans Gujarati', 'NotoSansGujarati', 201032, '7c1da9cad53f83804a330bad413b015987f4b6520da54263b0e39b7b8736525b', /\p{Script=Gujarati}/u],
  ['Gurmukhi', 'Noto Sans Gurmukhi', 'NotoSansGurmukhi', 55088, '4f1bb4b1a05a0ebe1520678132a9448fce8f1741552c5292d7df7a7786d2c956', /\p{Script=Gurmukhi}/u],
  ['Odia', 'Noto Sans Oriya', 'NotoSansOriya', 130104, '1c575e8aba40d6baf200e8abac534e9517f431d38cc8131715643037eec149da', /\p{Script=Oriya}/u],
  ['Sinhala', 'Noto Sans Sinhala', 'NotoSansSinhala', 192976, 'e1f8867effb18940b02173a120641e526e5aaa8efc176870e62b2d49b1e6fd3f', /\p{Script=Sinhala}/u],
  ['Arabic', 'Noto Naskh Arabic', 'NotoNaskhArabic', 279468, '04017b0ccdd1156dcde3bc386734c1b03165261762f16a025c8afc9088ae76e9', /\p{Script=Arabic}/u],
] as const).map(([script, family, stem, bytes, sha256, test]) => ({ script, family, file: `${stem}-Bold.ttf`, bytes, sha256, test }));

const fontsDir = () => join(subtitlesDir(), 'fonts');
export const captionFontPath = (f: CaptionFont) => join(fontsDir(), f.file);
const hasFont = (f: CaptionFont) => existsSync(captionFontPath(f)) && statSync(captionFontPath(f)).size === f.bytes;

/** The fonts some text needs, by script. */
export const fontsFor = (text: string) => CAPTION_FONTS.filter((f) => f.test.test(text));

/** Make sure these caption fonts are present (they are small; downloaded with consent like the engine). */
export async function ensureCaptionFonts(fonts: CaptionFont[], o: { install: boolean; log?: (s: string) => void }): Promise<string[]> {
  const missing = fonts.filter((f) => !hasFont(f));
  if (!missing.length) return [];
  const kb = Math.round(missing.reduce((t, f) => t + f.bytes, 0) / 1000);
  if (!o.install) {
    throw new Error(
      `Burning in ${missing.map((f) => f.script).join(', ')} text needs a font download: ${missing.map((f) => f.family).join(', ')} (${kb} KB, from Google's Noto project), into ${fontsDir()}. ` +
      'Ask the user whether to download it. If they agree, call again with install_engine: true.',
    );
  }
  o.log?.(`Downloading fonts: ${missing.map((f) => f.family).join(', ')} (${kb} KB)…`);
  for (const f of missing) {
    await downloadVerified(`https://raw.githubusercontent.com/notofonts/notofonts.github.io/${NOTO_COMMIT}/fonts/${f.file.replace('-Bold.ttf', '')}/hinted/ttf/${f.file}`, captionFontPath(f), f.sha256, f.file);
  }
  return missing.map((f) => f.family);
}

/** Make sure the engine and these models are present, installing them when allowed. Returns what was installed. */
export async function ensureSubtitles(models: WhisperModel[], o: { install: boolean; log?: (s: string) => void }): Promise<string[]> {
  const unsupported = subtitlesUnsupported();
  if (unsupported) throw new Error(`${unsupported} Subtitles cannot be generated on this computer.`);
  const s = subtitlesStatus();
  const missing = models.filter((m) => !s.models[m.id]);
  if (s.runtime && !missing.length) return [];
  if (!o.install) {
    const best = missing.some((m) => m.id === 'best');
    throw new Error(
      `Generating subtitles needs a one-time download: ${plan(models)}, into ${subtitlesDir()}. Everything then runs on this computer. ` +
      `Ask the user whether to download it. If they agree, call again with install_engine: true (or they can run \`getmcp engine install subtitles${best ? ' --model best' : ''}\`).`,
    );
  }
  const log = o.log ?? (() => {});
  const done: string[] = [];
  if (!s.runtime) { await installRuntime(log); done.push(`transformers.js ${TRANSFORMERS_VERSION}`); }
  for (const m of missing) { await installModel(m, log); done.push(`${m.about} (${MB(modelBytes(m))})`); }
  // Fonts for burning in Indian scripts and Urdu (about 2 MB), so burn_in works offline later.
  const fonts = await ensureCaptionFonts(CAPTION_FONTS, { install: true, log });
  if (fonts.length) done.push('caption fonts');
  return done;
}

export function removeSubtitles(model?: WhisperModel): boolean {
  closeSubtitles();
  if (model) {
    const dir = join(modelsDir(), ...model.repo.split('/'));
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
  if (!existsSync(subtitlesDir())) return false;
  rmSync(subtitlesDir(), { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- running

/* eslint-disable @typescript-eslint/no-explicit-any */
type Asr = ((audio: Float32Array, o: Record<string, unknown>) => Promise<{ text: string; chunks?: { timestamp: [number, number | null]; text: string }[] }>) & {
  model: any; processor: any; dispose(): Promise<void>;
};
interface Lib { pipeline(task: string, model: string, o: Record<string, unknown>): Promise<Asr>; env: any; Tensor: any }

let lib: Promise<Lib> | undefined;
async function load(): Promise<Lib> {
  lib ??= (async () => {
    try {
      const entry = createRequire(join(subtitlesDir(), 'package.json')).resolve('@huggingface/transformers');
      const T = (await import(pathToFileURL(entry).href)) as Partial<Lib> & { default?: Lib };
      const L = (T.pipeline ? T : T.default!) as Lib;
      L.env.allowRemoteModels = false; // models come only from the checked files above
      L.env.localModelPath = modelsDir() + '/';
      L.env.cacheDir = join(subtitlesDir(), '.cache');
      L.env.useFSCache = false;
      L.env.useBrowserCache = false;
      return L;
    } catch (e) {
      lib = undefined;
      throw new Error(`The speech engine in ${subtitlesDir()} could not load (${(e as Error).message.split('\n')[0]}). Run \`getmcp engine remove subtitles\`, then install it again.`);
    }
  })();
  return lib;
}

// One loaded model at a time, kept for two minutes after its last use (the MCP server is long-lived).
let loaded: { id: string; asr: Promise<Asr>; timer?: NodeJS.Timeout } | undefined;
async function asrFor(m: WhisperModel): Promise<Asr> {
  if (loaded && loaded.id !== m.id) closeSubtitles();
  if (!loaded) {
    const L = await load();
    const asr = L.pipeline('automatic-speech-recognition', m.repo, {
      dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' }, device: 'cpu', session_options: { logSeverityLevel: 3 },
    });
    loaded = { id: m.id, asr };
    asr.catch(() => { loaded = undefined; });
  }
  if (loaded.timer) clearTimeout(loaded.timer);
  loaded.timer = setTimeout(closeSubtitles, 120_000);
  loaded.timer.unref();
  return loaded.asr;
}

/** Free the loaded model now (tests and the CLI call this so the process can exit). */
export function closeSubtitles(): void {
  if (!loaded) return;
  if (loaded.timer) clearTimeout(loaded.timer);
  void loaded.asr.then((a) => a.dispose()).catch(() => {});
  loaded = undefined;
}

export const SAMPLE_RATE = 16_000;
const WINDOW = 30 * SAMPLE_RATE;

export interface Segment { start: number; end: number; text: string }
export interface Detected { code: string; probability: number; others: { code: string; probability: number }[] }
export interface Transcript { segments: Segment[]; language: string; detected?: Detected; warnings: string[]; skippedSilence: number }

/**
 * Loudness of the recording in 20 ms frames, and a speech threshold well above its noise floor
 * (its quietest tenth). Relative, so quiet recordings are not mistaken for silence.
 */
interface Energy { rms: Float32Array; threshold: number }
const FPS = 50;
function energy(pcm: Float32Array): Energy {
  const F = SAMPLE_RATE / FPS;
  const n = Math.max(1, Math.floor(pcm.length / F));
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const end = Math.min(pcm.length, (i + 1) * F);
    for (let j = i * F; j < end; j++) sum += pcm[j]! * pcm[j]!;
    rms[i] = Math.sqrt(sum / Math.max(1, end - i * F));
  }
  const floor = Float32Array.from(rms).sort()[Math.floor(n / 10)]!;
  return { rms, threshold: Math.max(0.0003, floor * 4) };
}
/** When sound next starts (some 0.1 s with most frames above the threshold), or undefined. */
function nextSound(e: Energy, from: number, to = Infinity): number | undefined {
  const a = Math.max(0, Math.floor(from * FPS));
  const b = Math.min(e.rms.length, Math.ceil(to * FPS));
  for (let i = a; i + 5 <= b; i++) {
    let loud = 0;
    for (let j = i; j < i + 5; j++) if (e.rms[j]! >= e.threshold) loud++;
    if (loud >= 3) return i / FPS;
  }
  return undefined;
}

/**
 * Whisper's segment times are coarse (often whole seconds). Move each start to where speech
 * actually begins and each end to where it stops, looking at most a second and a half inside the
 * segment, so captions do not appear early or linger.
 */
function tighten(segments: Segment[], e: Energy): void {
  const { rms, threshold: thr } = e;
  const n = rms.length;
  if (n < 10) return;
  const frame = (t: number) => Math.max(0, Math.min(n - 1, Math.round(t * FPS)));
  // A segment over silence is made up: drop it.
  for (let k = segments.length - 1; k >= 0; k--) {
    const a = frame(segments[k]!.start);
    const b = frame(segments[k]!.end);
    let loud = 0;
    for (let i = a; i <= b; i++) if (rms[i]! >= thr) loud++;
    if (loud < 5) segments.splice(k, 1);
  }
  for (const s of segments) {
    const a = frame(s.start);
    const b = frame(s.end);
    const limit = Math.min(75, Math.floor((b - a) / 2));
    let i = a;
    while (i < a + limit && rms[i]! < thr) i++;
    let j = b;
    while (j > b - limit && rms[j]! < thr) j--;
    if (i < a + limit) s.start = Math.max(s.start, i / FPS - 0.1);
    if (j > b - limit) s.end = Math.min(s.end, j / FPS + 0.25);
  }
}

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
/** `next` without the words at its start that repeat the end of `prev` (three or more, or all of it). */
export function dropOverlap(prev: string, next: string): string {
  const p = prev.split(/\s+/).map(norm).filter(Boolean);
  const words = next.split(/\s+/).filter(Boolean);
  const n = words.map(norm);
  // All of it already said just before (worded the same).
  const tail = p.slice(-(n.length + 6));
  for (let i = 0; i + n.length <= tail.length; i++) if (n.length && n.every((w, j) => w === tail[i + j])) return '';
  for (let k = Math.min(p.length, n.length); k >= 1; k--) {
    const same = n.slice(0, k).every((w, i) => w === p[p.length - k + i]);
    if (same && (k >= 3 || k === n.length)) return words.slice(k).join(' ');
  }
  return next;
}

/** How repetitive text is (OpenAI's Whisper treats above 2.4 as a decoding loop). */
export const compressionRatio = (s: string) => (s.length < 24 ? 1 : Buffer.byteLength(s) / gzipSync(s).length);

/**
 * One decoder step on a window: how likely each language is, and how likely it is that there is
 * no speech at all (Whisper's <|nospeech|> token, just before <|notimestamps|>).
 */
async function probeWindow(asr: Asr, L: Lib, window: Float32Array): Promise<{ detected: Detected; noSpeech: number }> {
  const { input_features } = await asr.processor(window);
  const gc = asr.model.generation_config as { decoder_start_token_id: number; no_timestamps_token_id: number; lang_to_id: Record<string, number> };
  const out = await asr.model({ input_features, decoder_input_ids: new L.Tensor('int64', [BigInt(gc.decoder_start_token_id)], [1, 1]) });
  const V = out.logits.dims.at(-1) as number;
  const data = out.logits.data as Float32Array;
  const row = data.subarray(data.length - V);
  let max = -Infinity;
  for (const v of row) if (v > max) max = v;
  let z = 0;
  for (const v of row) z += Math.exp(v - max);
  const noSpeech = Math.exp(row[gc.no_timestamps_token_id - 1]! - max) / z;
  const scores = Object.entries(gc.lang_to_id).map(([tok, id]) => ({ code: tok.slice(2, -2), logit: row[id]! }));
  const lmax = Math.max(...scores.map((s) => s.logit));
  const lz = scores.reduce((t, s) => t + Math.exp(s.logit - lmax), 0);
  const ranked = scores.map((s) => ({ code: s.code, probability: Math.exp(s.logit - lmax) / lz })).sort((a, b) => b.probability - a.probability);
  return { detected: { code: ranked[0]!.code, probability: ranked[0]!.probability, others: ranked.slice(1, 3) }, noSpeech };
}

/**
 * Transcribe (or translate into English) 16 kHz mono audio. Works through it 30 s at a time the
 * way OpenAI's Whisper does: each window starts where the last complete sentence ended, windows
 * that loop are decoded again with sampling, and silent windows are skipped.
 */
export async function transcribe(
  pcm: Float32Array,
  o: { model: WhisperModel; language?: string; task: 'transcribe' | 'translate'; progress?: (doneSec: number, totalSec: number) => void },
): Promise<Transcript> {
  const L = await load();
  const asr = await asrFor(o.model);
  // MCP progress must only go up.
  let reported = -1;
  const progress = (done: number, all: number) => { if (done > reported) { reported = done; o.progress?.(done, all); } };
  const total = pcm.length;
  const warnings: string[] = [];
  const segments: Segment[] = [];
  let language = o.language;
  let detected: Detected | undefined;
  let skipped = 0;
  const e = energy(pcm);
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  for (let seek = 0; seek < total;) {
    // Start each window where sound starts: Whisper garbles speech that follows a long silence,
    // and invents text in silence.
    const sound = nextSound(e, seek / SAMPLE_RATE);
    if (sound === undefined) { skipped += (total - seek) / SAMPLE_RATE; break; }
    const startAt = Math.round(Math.max(0, sound - 0.3) * SAMPLE_RATE);
    if (startAt > seek) { skipped += (startAt - seek) / SAMPLE_RATE; seek = startAt; }
    const window = pcm.subarray(seek, Math.min(total, seek + WINDOW));
    const offset = seek / SAMPLE_RATE;
    const last = seek + WINDOW >= total;
    if (window.length < SAMPLE_RATE / 5) break;
    // Whisper's own "is anyone speaking?" score: above 0.6 the window is music, noise or silence,
    // and anything decoded from it is made up (OpenAI's Whisper uses the same threshold).
    const NO_SPEECH = 0.6;
    if (!language) {
      const probe = await probeWindow(asr, L, window);
      if (probe.noSpeech > NO_SPEECH) {
        skipped += window.length / SAMPLE_RATE;
        seek += window.length;
        progress(Math.min(total, seek) / SAMPLE_RATE, total / SAMPLE_RATE);
        continue;
      }
      detected = probe.detected;
      language = detected.code;
    }
    // Greedy first; if the text loops, sample at rising temperatures (as OpenAI's Whisper does).
    let r: Awaited<ReturnType<Asr>> | undefined;
    for (const temperature of [0, 0.4, 0.8]) {
      const opts: Record<string, unknown> = { return_timestamps: true, language, task: o.task, max_new_tokens: 400 };
      if (temperature) Object.assign(opts, { do_sample: true, temperature, top_k: 0 });
      const attempt = await asr(window, opts);
      if (compressionRatio(attempt.text) <= 2.4) { r = attempt; break; }
    }
    if (!r) {
      warnings.push(`Could not transcribe ${clock(offset)}–${clock(offset + window.length / SAMPLE_RATE)} reliably (the model kept repeating itself), so it has no subtitles.`);
      seek += WINDOW;
      progress(Math.min(total, seek) / SAMPLE_RATE, total / SAMPLE_RATE);
      continue;
    }
    let chunks = (r.chunks ?? []).filter((c) => c.text.trim());
    const winLen = window.length / SAMPLE_RATE;
    // Little text from a whole window is how made-up phrases ("you", "Thank you.") look: check.
    if (chunks.length && r.text.trim().split(/\s+/).length <= 8 && (await probeWindow(asr, L, window)).noSpeech > NO_SPEECH) chunks = [];
    // A sentence cut off by the window's end is decoded again at the start of the next window.
    let keep = chunks;
    if (!last && chunks.length > 1) {
      const tail = chunks[chunks.length - 1]!;
      if (tail.timestamp[1] === null || tail.timestamp[1] >= winLen - 0.5) keep = chunks.slice(0, -1);
    }
    for (const c of keep) {
      const start = offset + c.timestamp[0];
      const end = offset + Math.min(winLen, c.timestamp[1] ?? winLen);
      // A vowel sign or other mark repeated (the model stuttering) is never valid text.
      let text = c.text.trim().replace(/(\p{M})\1+/gu, '$1');
      // A window that resumed a little early repeats the end of the previous segment: drop that.
      const prev = segments[segments.length - 1];
      if (prev && start - prev.end < 2) text = dropOverlap(prev.text, text);
      if (text) segments.push({ start, end: Math.max(end, start + 0.2), text });
    }
    // Where the next window starts. Whisper often stops before speech that the window's end cuts
    // through, so unless the text ran to the end, carry on from the end of the last segment
    // (OpenAI's Whisper does the same). At least a second on, so it always moves forward.
    // In the last window, only when there is still sound after the last segment.
    let next = winLen;
    const tailStart = keep.length < chunks.length ? chunks[chunks.length - 1]!.timestamp[0] : undefined;
    const lastEnd = keep.length ? keep[keep.length - 1]!.timestamp[1] : null;
    if (tailStart !== undefined && tailStart > 1) next = tailStart;
    else if (lastEnd && lastEnd > 1 && lastEnd < winLen - 1 && (!last || nextSound(e, offset + lastEnd + 0.3, offset + winLen) !== undefined)) next = lastEnd;
    seek += Math.round(next * SAMPLE_RATE);
    progress(Math.min(total, seek) / SAMPLE_RATE, total / SAMPLE_RATE);
  }
  progress(total / SAMPLE_RATE, total / SAMPLE_RATE);
  tighten(segments, e);
  return { segments, language: language ?? o.language ?? 'en', detected, warnings, skippedSilence: skipped };
}
