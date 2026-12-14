import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { expandPath, resolveInputPath } from '../lib/io.js';
import { humanBytes, outputPathFor } from '../lib/image.js';
import { pdfLib } from '../lib/pdf.js';
import { which } from './pdf-convert.js';

const MAX_SOURCE = 10 * 1024 * 1024;
const ENGINES = ['pdflatex', 'xelatex', 'lualatex'] as const;
type Engine = (typeof ENGINES)[number];

/** Where TeX installs put their programs when GUI apps (and so the agent) do not have them on PATH. */
function texDirs(): string[] {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  return [
    process.env.GETMCP_TEX_DIR ?? '',
    '/Library/TeX/texbin', '/usr/local/texlive/bin', '/opt/homebrew/bin', '/usr/local/bin',
    join(local, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64'), 'C:\\Program Files\\MiKTeX\\miktex\\bin\\x64',
    join(homedir(), '.cargo', 'bin'),
  ].filter(Boolean);
}
async function find(name: string): Promise<string | undefined> {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return which([name], texDirs().map((d) => join(d, exe)));
}

/** Synchronous check for doctor: is any TeX engine on PATH or in a usual place? */
export function texInstalled(): boolean {
  const exe = (n: string) => (process.platform === 'win32' ? `${n}.exe` : n);
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...texDirs()].filter(Boolean);
  return ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'tectonic'].some((n) => dirs.some((d) => existsSync(join(d, exe(n)))));
}

export const INSTALL_HINT =
  'Install a TeX distribution: on macOS `brew install --cask mactex-no-gui` (or `brew install tectonic` for a small one that fetches packages as needed); on Debian/Ubuntu `sudo apt install texlive-latex-recommended latexmk`; on Windows MiKTeX from https://miktex.org. If it is installed somewhere unusual, set GETMCP_TEX_DIR to the folder holding pdflatex.';

interface Run { code: number; out: string; timedOut: boolean }
function exec(cmd: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }): Promise<Run> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: o.cwd, env: o.env, timeout: o.timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const e = err as (Error & { code?: number | string; killed?: boolean; signal?: string }) | null;
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${stdout}\n${stderr}`, timedOut: !!(e?.killed || e?.signal === 'SIGKILL') });
    });
  });
}

/** The engine a document needs: fontspec, unicode-math and polyglossia only work with XeLaTeX or LuaLaTeX. */
function engineFor(src: string): Engine {
  if (/\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{[^}]*\b(?:fontspec|unicode-math|polyglossia)\b/.test(src)) return /\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{[^}]*\bluacode|\\directlua/.test(src) ? 'lualatex' : 'xelatex';
  if (/\\directlua|\\(?:usepackage|RequirePackage)(?:\[[^\]]*\])?\{[^}]*\bluacode\b/.test(src)) return 'lualatex';
  return 'pdflatex';
}

export interface TexProblem { file?: string; line?: number; message: string }

/** Errors from a TeX log: "file:line: message" (with -file-line-error) or "! message … l.N". */
export function parseTexLog(log: string): { errors: TexProblem[]; missing: string[]; warnings: { overfull: number; underfull: number; undefinedRefs: number; undefinedCites: number } } {
  const lines = log.split(/\r?\n/);
  const errors: TexProblem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    const fl = /^(.*?\.(?:tex|sty|cls|ltx|bbl|aux)):(\d+): (.+)$/.exec(ln);
    const bang = /^! (.+)$/.exec(ln);
    if (!fl && !bang) continue;
    let message = (fl ? fl[3] : bang![1])!.trim();
    // TeX wraps log lines at 79 characters; join a continuation.
    if (ln.length >= 79 && lines[i + 1] && !/^(l\.\d+|!|\S+:\d+:)/.test(lines[i + 1]!)) message += lines[i + 1]!.trim();
    let line = fl ? Number(fl[2]) : undefined;
    let context: string | undefined;
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      const m = /^l\.(\d+) ?(.*)$/.exec(lines[j]!);
      if (m) { line ??= Number(m[1]); context = (m[2] ?? '').trim() + (lines[j + 1]?.trim() ? ` ${lines[j + 1]!.trim()}` : ''); break; }
    }
    if (/^(Emergency stop|==> Fatal error occurred|\s*$)/.test(message)) continue;
    const e = { file: fl ? basename(fl[1]!) : undefined, line, message: context ? `${message} (near: ${context.replace(/\^\^M/g, '').trim().slice(0, 80)})` : message };
    if (!errors.some((x) => x.line === e.line && x.message === e.message)) errors.push(e);
    if (errors.length >= 10) break;
  }
  const missing = [...new Set([...log.matchAll(/File `([^']+)' not found/g)].map((m) => m[1]!))];
  const count = (re: RegExp) => (log.match(re) ?? []).length;
  return {
    errors,
    missing,
    warnings: {
      overfull: count(/^Overfull \\[hv]box/gm),
      underfull: count(/^Underfull \\[hv]box/gm),
      undefinedRefs: count(/LaTeX Warning: Reference `[^']*' on page/g),
      undefinedCites: count(/(?:LaTeX|Package natbib) Warning: Citation `[^']*' on page/g),
    },
  };
}

export const latexCompile = defineTool({
  name: 'latex_compile',
  title: 'Compile LaTeX to PDF',
  category: 'pdf',
  description:
    'Compile a LaTeX document (a .tex file, or LaTeX source given inline) to PDF with the TeX installed on this computer: latexmk when present (re-runs, bibliographies and indexes handled), otherwise Tectonic or pdflatex/xelatex/lualatex directly. Picks XeLaTeX for fontspec/unicode-math documents. Shell escape is off and TeX may only read and write inside the document\'s folder. On failure, returns the errors with line numbers and names any missing packages.',
  input: {
    file: z.string().optional().describe('Path of the main .tex file. Images, .bib and \\input files are found relative to it.'),
    source: z.string().max(MAX_SOURCE).optional().describe('LaTeX source to compile instead of a file (needs output_file).'),
    engine: z.enum(['auto', ...ENGINES, 'tectonic']).default('auto').describe('auto picks from the document and what is installed.'),
    allow_outside_files: z.boolean().default(false).describe('Let TeX read files outside the document\'s folder (e.g. \\input{../shared/macros}). Off by default.'),
    timeout_seconds: z.number().int().min(10).max(900).default(180).describe('Stop the compile after this long.'),
    output_file: z.string().optional().describe('Where to save the PDF. Default: next to the .tex file, same name.'),
    overwrite: z.boolean().default(false).describe('Allow replacing an existing PDF. Recompiling a .tex file replaces its own PDF without this.'),
  },
  example: { file: '~/Documents/paper/main.tex', engine: 'auto', allow_outside_files: false, timeout_seconds: 180, overwrite: false },
  unavailable: () => (texInstalled() ? undefined : 'no TeX installed (optional)'),
  selftest: (tmp) => ({ source: '\\documentclass{article}\\begin{document}getmcp self-test\\end{document}', output_file: `${tmp}/selftest.pdf` }),
  async run(a) {
    if (!a.file === !a.source) throw new Error('Give `file` (a .tex file) or `source` (LaTeX text), not both.');
    let srcDir: string, main: string, src: string, tmpSrc: string | undefined;
    if (a.file) {
      const p = resolveInputPath(a.file);
      if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`${p} does not exist.`);
      if (statSync(p).size > MAX_SOURCE) throw new Error(`${basename(p)} is over ${humanBytes(MAX_SOURCE)}; is it really a .tex file?`);
      src = readFileSync(p, 'utf8');
      srcDir = dirname(p);
      main = basename(p);
    } else {
      if (!a.output_file) throw new Error('With `source`, give output_file: where to save the PDF.');
      tmpSrc = mkdtempSync(join(tmpdir(), 'getmcp-tex-src-'));
      srcDir = tmpSrc;
      main = 'document.tex';
      src = a.source!;
      writeFileSync(join(srcDir, main), src);
    }
    if (!/\\documentclass|\\begin\{document\}|\\starttext|\\bye\b/.test(src)) throw new Error(`${main} has no \\documentclass or \\begin{document}; it looks like a fragment. Compile the main file that \\input's it.`);
    const stem = basename(main, extname(main));

    // Choose the tools.
    const want = a.engine === 'auto' ? engineFor(src) : a.engine;
    const latexmk = want !== 'tectonic' ? await find('latexmk') : undefined;
    const tectonic = want === 'tectonic' || a.engine === 'auto' ? await find('tectonic') : undefined;
    let engine: Engine | 'tectonic' | undefined;
    let enginePath: string | undefined;
    if (want === 'tectonic') {
      if (!tectonic) throw new Error(`Tectonic was not found. ${INSTALL_HINT}`);
      engine = 'tectonic'; enginePath = tectonic;
    } else {
      // The wanted engine, then the other Unicode engine for fontspec documents, then Tectonic.
      const order: Engine[] = want === 'pdflatex' ? ['pdflatex'] : want === 'xelatex' ? ['xelatex', 'lualatex'] : ['lualatex', 'xelatex'];
      for (const e of order) { const p = await find(e); if (p) { engine = e; enginePath = p; break; } }
      if (!engine && a.engine === 'auto' && tectonic) { engine = 'tectonic'; enginePath = tectonic; }
      if (!engine) {
        const other = want === 'pdflatex' ? undefined : await find('pdflatex');
        throw new Error(`${want} was not found${other ? ' (pdflatex is installed, but this document uses fontspec or unicode-math, which need XeLaTeX or LuaLaTeX)' : ''}. ${INSTALL_HINT}`);
      }
    }

    const out = mkdtempSync(join(tmpdir(), 'getmcp-tex-'));
    // kpathsea settings from the environment override texmf.cnf: no shell escape, and in
    // paranoid mode TeX can only open files below the current folder or TEXMFOUTPUT.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      shell_escape: 'f',
      openout_any: 'p',
      openin_any: a.allow_outside_files ? 'a' : 'p',
      TEXMFOUTPUT: out,
      BIBINPUTS: `${srcDir}${process.platform === 'win32' ? ';' : ':'}`,
      max_print_line: '1000',
    };
    const timeout = a.timeout_seconds * 1000;
    const started = Date.now();
    const left = () => Math.max(1000, timeout - (Date.now() - started));
    const runs: Run[] = [];
    let tool: string;
    try {
      const common = ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error'];
      if (engine === 'tectonic') {
        tool = 'Tectonic';
        runs.push(await exec(enginePath!, ['--untrusted', '--keep-logs', '--outdir', out, main], { cwd: srcDir, env, timeout: left() }));
      } else if (latexmk) {
        tool = `latexmk (${engine})`;
        const flag = engine === 'pdflatex' ? '-pdf' : engine === 'xelatex' ? '-xelatex' : '-lualatex';
        // -norc: a latexmkrc in a downloaded project is Perl and could run anything.
        runs.push(await exec(latexmk, ['-norc', flag, ...common, `-outdir=${out}`, main], { cwd: srcDir, env, timeout: left() }));
      } else {
        tool = engine!;
        const args = [...common, '-no-shell-escape', `-output-directory=${out}`, main];
        for (let i = 0; i < 4; i++) {
          const r = await exec(enginePath!, args, { cwd: srcDir, env, timeout: left() });
          runs.push(r);
          if (r.code !== 0 || r.timedOut) break;
          const log = existsSync(join(out, `${stem}.log`)) ? readFileSync(join(out, `${stem}.log`), 'latin1') : '';
          // Bibliography with BibTeX after the first pass, when the document asks for one.
          if (i === 0 && existsSync(join(out, `${stem}.aux`)) && /\\bibdata\{/.test(readFileSync(join(out, `${stem}.aux`), 'latin1'))) {
            const bibtex = await find('bibtex');
            if (bibtex) runs.push(await exec(bibtex, [stem], { cwd: out, env, timeout: left() }));
            continue;
          }
          if (!/Rerun to get|Label\(s\) may have changed|Rerun LaTeX/.test(log)) break;
        }
      }
      const last = runs[runs.length - 1]!;
      const logFile = join(out, `${stem}.log`);
      const log = existsSync(logFile) ? readFileSync(logFile, 'latin1') : '';
      // Errors from the log and the console (Tectonic only reports there); warnings from the final log alone.
      const info = { ...parseTexLog(`${log}\n${last.out}`), warnings: parseTexLog(log || last.out).warnings };
      const pdf = join(out, `${stem}.pdf`);
      if (last.timedOut) throw new Error(`${tool} did not finish within ${a.timeout_seconds} s and was stopped. A loop in a macro, or a large document: raise timeout_seconds.`);
      if (last.code !== 0 || !existsSync(pdf)) {
        const parts = [`LaTeX failed (${tool}).`];
        if (info.errors.length) parts.push(info.errors.map((e) => `  ${e.file ?? main}${e.line ? `:${e.line}` : ''}: ${e.message}`).join('\n'));
        const pkgs = info.missing.filter((m) => /^[\w-]+\.(?:sty|cls)$/.test(m));
        const files = info.missing.filter((m) => !pkgs.includes(m));
        if (pkgs.length) parts.push(`Missing package${pkgs.length === 1 ? '' : 's'}: ${pkgs.join(', ')}. ${engine === 'tectonic' ? 'Tectonic fetches packages from the internet; check the connection.' : `Install ${pkgs.length === 1 ? 'it' : 'them'} with your TeX's package manager (TeX Live: \`tlmgr install ${pkgs.map((m) => m.replace(/\.(sty|cls)$/, '')).join(' ')}\`; MiKTeX installs on demand; Debian/Ubuntu: \`sudo apt install texlive-latex-extra\`).`}`);
        if (files.length) parts.push(`Not found: ${files.join(', ')}. Check the path${a.allow_outside_files ? '' : '; files outside the document\'s folder are blocked unless allow_outside_files is set'}.`);
        if (!info.errors.length && !info.missing.length) parts.push(last.out.trim().split(/\r?\n/).slice(-15).join('\n'));
        if (!a.allow_outside_files && !files.length && /not writable|I can't (?:find|open|write)|openin_any|openout_any/i.test(`${log}${last.out}`)) parts.push('TeX may only open files inside the document\'s folder; set allow_outside_files if it needs ../ or absolute paths.');
        throw new Error(parts.join('\n'));
      }
      const target = a.file ? outputPathFor(resolveInputPath(a.file), { output_file: a.output_file, overwrite: true }, { suffix: '', ext: '.pdf', multi: false }) : expandPath(a.output_file!);
      if (existsSync(target) && !a.overwrite && !(a.file && !a.output_file)) throw new Error(`${target} already exists. Pass overwrite: true to replace it.`);
      copyFileSync(pdf, target);
      const L = await pdfLib();
      const pages = (await L.PDFDocument.load(readFileSync(target), { ignoreEncryption: true, updateMetadata: false })).getPageCount();
      const w = info.warnings;
      const notes = [
        w.undefinedRefs ? `${w.undefinedRefs} undefined reference${w.undefinedRefs === 1 ? '' : 's'}` : '',
        w.undefinedCites ? `${w.undefinedCites} undefined citation${w.undefinedCites === 1 ? '' : 's'}${!latexmk && engine !== 'tectonic' ? ' (install latexmk to run Biber/BibTeX automatically)' : ''}` : '',
        w.overfull ? `${w.overfull} overfull box${w.overfull === 1 ? '' : 'es'} (text running into the margin)` : '',
      ].filter(Boolean);
      return {
        text: `Compiled ${main} with ${tool} → ${target} (${pages} page${pages === 1 ? '' : 's'}, ${humanBytes(statSync(target).size)}, ${((Date.now() - started) / 1000).toFixed(1)} s)${notes.length ? `\nWarnings: ${notes.join('; ')}.` : ''}`,
        data: { output_file: target, pages, engine: tool, warnings: w },
      };
    } finally {
      rmSync(out, { recursive: true, force: true });
      if (tmpSrc) rmSync(tmpSrc, { recursive: true, force: true });
    }
  },
});

export const PDF_LATEX_TOOLS = [latexCompile];
