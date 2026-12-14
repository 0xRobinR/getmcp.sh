// Optional OCR engine for the ocr tool: tesseract.js (Tesseract compiled to WebAssembly) and
// trained language data, installed into ~/.getmcp/engines/ocr only when the user agrees
// (install_engine: true, or `getmcp engine install ocr`). Nothing here runs at install time.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getmcpHome } from './paths.js';
import { npmCli, run } from './ai-engine.js';

export const TESSERACT_VERSION = '7.0.0';
/** Version of the @tesseract.js-data packages (Tesseract 4 "best_int" LSTM models). */
export const LANG_DATA_VERSION = '1.0.0';

/** Languages offered by name. Any other Tesseract code (e.g. chi_sim) works the same way. */
export const OCR_LANGUAGES: Record<string, string> = {
  eng: 'English', hin: 'Hindi', mar: 'Marathi', tam: 'Tamil', ben: 'Bengali', tel: 'Telugu', kan: 'Kannada',
  mal: 'Malayalam', guj: 'Gujarati', pan: 'Punjabi', urd: 'Urdu', ori: 'Odia', san: 'Sanskrit', nep: 'Nepali',
  fra: 'French', deu: 'German', spa: 'Spanish', por: 'Portuguese', ita: 'Italian', nld: 'Dutch', rus: 'Russian',
  ara: 'Arabic', chi_sim: 'Chinese (simplified)', chi_tra: 'Chinese (traditional)', jpn: 'Japanese', kor: 'Korean',
};
/** What `getmcp engine install ocr` installs without --lang. */
export const DEFAULT_LANGS = ['eng', 'hin', 'mar', 'tam'];

export const ocrDir = () => join(getmcpHome(), 'engines', 'ocr');
const dataDir = () => join(ocrDir(), 'tessdata');
const runtimePkg = () => join(ocrDir(), 'node_modules', 'tesseract.js', 'package.json');
const langFile = (l: string) => join(dataDir(), `${l}.traineddata.gz`);

export function checkLang(l: string): string {
  if (!/^[a-z]{3}(_[a-z]{3,4})?$/.test(l)) throw new Error(`"${l}" is not a Tesseract language code. Use codes such as eng, hin, mar, tam.`);
  return l;
}
export const langName = (l: string) => OCR_LANGUAGES[l] ?? l;

export interface OcrStatus { runtime: boolean; languages: string[]; dir: string }
export function ocrStatus(): OcrStatus {
  const langs = existsSync(dataDir()) ? readdirSync(dataDir()).filter((f) => f.endsWith('.traineddata.gz')).map((f) => f.replace('.traineddata.gz', '')).sort() : [];
  return { runtime: existsSync(runtimePkg()), languages: langs, dir: ocrDir() };
}

function plan(langs: string[]): string {
  const s = ocrStatus();
  const parts: string[] = [];
  if (!s.runtime) parts.push('the Tesseract OCR engine (about 45 MB)');
  const missing = langs.filter((l) => !s.languages.includes(l));
  if (missing.length) parts.push(`${missing.map(langName).join(', ')} language data (about 3–15 MB each)`);
  return parts.join(' and ');
}

function needNpm(): string[] {
  const npm = npmCli();
  if (!npm) throw new Error('Could not find npm next to Node.js, which is needed to install the OCR engine. Reinstall Node.js with npm, then try again.');
  return npm;
}
const npmFlags = ['--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--no-package-lock'];

async function installRuntime(log: (s: string) => void): Promise<void> {
  const dir = ocrDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'getmcp-engine-ocr', private: true, description: 'Optional OCR engine for getmcp. Safe to delete; getmcp downloads it again when needed.' }, null, 2));
  const npm = needNpm();
  log(`Installing tesseract.js ${TESSERACT_VERSION}…`);
  // --ignore-scripts: its only install script asks for donations.
  await run(npm[0]!, [npm[1]!, 'install', `tesseract.js@${TESSERACT_VERSION}`, ...npmFlags], dir, 15 * 60_000);
}

/** Language data comes from npm (checked against the registry's integrity hash), then is copied into one folder. */
async function installLangs(langs: string[], log: (s: string) => void): Promise<void> {
  const npm = needNpm();
  mkdirSync(dataDir(), { recursive: true });
  const tmp = mkdtempSync(join(ocrDir(), '.lang-'));
  try {
    writeFileSync(join(tmp, 'package.json'), '{"name":"getmcp-ocr-langs","private":true}');
    log(`Downloading language data: ${langs.map(langName).join(', ')}…`);
    await run(npm[0]!, [npm[1]!, 'install', ...langs.map((l) => `@tesseract.js-data/${l}@${LANG_DATA_VERSION}`), ...npmFlags], tmp, 15 * 60_000).catch((e: Error) => {
      throw new Error(`Could not download language data for ${langs.join(', ')}: ${e.message.split('\n').slice(-2).join(' ')}`);
    });
    for (const l of langs) {
      const src = join(tmp, 'node_modules', '@tesseract.js-data', l, '4.0.0_best_int', `${l}.traineddata.gz`);
      if (!existsSync(src)) throw new Error(`The ${langName(l)} language package has no 4.0.0_best_int data.`);
      copyFileSync(src, langFile(l));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Make sure the engine and languages are present, installing them when allowed. Returns what was installed. */
export async function ensureOcr(langs: string[], o: { install: boolean; log?: (s: string) => void }): Promise<string[]> {
  langs.forEach(checkLang);
  const s = ocrStatus();
  const missing = langs.filter((l) => !s.languages.includes(l));
  if (s.runtime && !missing.length) return [];
  if (!o.install) {
    throw new Error(
      `OCR needs a one-time download: ${plan(langs)}, into ${ocrDir()}. Everything then runs on this computer. ` +
      `Ask the user whether to download it. If they agree, call again with install_engine: true (or they can run \`getmcp engine install ocr\`${missing.length && missing.some((l) => !DEFAULT_LANGS.includes(l)) ? ` --lang ${missing.join(',')}` : ''}).`,
    );
  }
  const log = o.log ?? (() => {});
  const done: string[] = [];
  if (!s.runtime) { await installRuntime(log); done.push(`tesseract.js ${TESSERACT_VERSION}`); }
  if (missing.length) { await installLangs(missing, log); done.push(...missing.map(langName)); }
  forgetWorkers();
  return done;
}

export function removeOcr(langs?: string[]): boolean {
  forgetWorkers();
  if (langs?.length) {
    let any = false;
    for (const l of langs) if (existsSync(langFile(checkLang(l)))) { rmSync(langFile(l)); any = true; }
    return any;
  }
  if (!existsSync(ocrDir())) return false;
  rmSync(ocrDir(), { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- running

export interface OcrWord { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }
export interface OcrResult { text: string; confidence: number; words: OcrWord[]; pdf?: Uint8Array }

interface TWorker {
  recognize(image: Buffer, opts?: Record<string, unknown>, output?: Record<string, boolean>): Promise<{ data: { text: string; confidence: number; pdf: number[] | null; blocks: { paragraphs: { lines: { words: OcrWord[] }[] }[] }[] | null } }>;
  setParameters(p: Record<string, string>): Promise<unknown>;
  terminate(): Promise<unknown>;
}
interface Tess { createWorker(langs: string[], oem: number, opts: Record<string, unknown>, config?: Record<string, string>): Promise<TWorker> }

const workers = new Map<string, { w: Promise<TWorker>; timer?: NodeJS.Timeout }>();
function forgetWorkers(): void {
  for (const { w, timer } of workers.values()) { if (timer) clearTimeout(timer); void w.then((x) => x.terminate()).catch(() => {}); }
  workers.clear();
}

function load(): Tess {
  try {
    return createRequire(join(ocrDir(), 'package.json'))('tesseract.js') as Tess;
  } catch (e) {
    throw new Error(`The OCR engine in ${ocrDir()} could not load (${(e as Error).message.split('\n')[0]}). Run \`getmcp engine remove ocr\`, then install it again.`);
  }
}

/** A worker for these languages, kept for a minute after its last use (the MCP server is long-lived). */
async function worker(langs: string[]): Promise<TWorker> {
  const key = langs.join('+');
  let e = workers.get(key);
  if (!e) {
    const lib = load();
    // OEM 1 = LSTM only, which is all the best_int data contains.
    // debug_file: Tesseract prints warnings with tprintf; inside WebAssembly they would reach this
    // process's stdout, which is the MCP channel. /dev/null is in Emscripten's own file system.
    e = { w: lib.createWorker(langs, 1, { langPath: dataDir(), cacheMethod: 'none', gzip: true, logger: () => {}, errorHandler: () => {} }, { debug_file: '/dev/null' }) };
    workers.set(key, e);
    e.w.catch(() => workers.delete(key));
  }
  if (e.timer) clearTimeout(e.timer);
  e.timer = setTimeout(() => forgetWorkers(), 60_000);
  e.timer.unref();
  return e.w;
}

/** Recognise one image (PNG/JPEG bytes). With pdf: true, also a one-page text-only PDF layer for the image. */
export async function recognize(image: Buffer, langs: string[], o: { pdf?: boolean; psm?: number; dpi?: number } = {}): Promise<OcrResult> {
  const w = await worker(langs);
  await w.setParameters({ tessedit_pageseg_mode: String(o.psm ?? 3), preserve_interword_spaces: '1', user_defined_dpi: String(Math.round(o.dpi ?? 300)) });
  const r = await w.recognize(image, { pdfTitle: 'getmcp OCR', pdfTextOnly: true }, { text: true, blocks: true, pdf: !!o.pdf });
  const words = (r.data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap((l) => l.words)))
    .map((x) => ({ text: x.text, confidence: Math.round(x.confidence), bbox: x.bbox }));
  return { text: r.data.text, confidence: Math.round(r.data.confidence), words, pdf: r.data.pdf ? new Uint8Array(r.data.pdf) : undefined };
}

/** Stop idle workers now (tests and the CLI call this so the process can exit). */
export const closeOcr = () => forgetWorkers();
