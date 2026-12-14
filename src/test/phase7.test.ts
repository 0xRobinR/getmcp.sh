import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { openPdfJs, pdfLib, renderPage } from '../lib/pdf.js';
import { parseTexLog } from '../tools/pdf-latex.js';
import { getSharp } from '../lib/image.js';
import { engineStatus, removeEngine } from '../lib/ai-engine.js';

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p7-'));

/** Subtypes of the annotations on each page, and whether each has an appearance stream. */
async function annots(file: string): Promise<{ subtype: string; ap: boolean }[][]> {
  const L = await pdfLib();
  const doc = await L.PDFDocument.load(readFileSync(file));
  return doc.getPages().map((p) => {
    const arr = p.node.lookupMaybe(L.PDFName.of('Annots'), L.PDFArray);
    if (!arr) return [];
    return arr.asArray().map((r) => {
      const d = doc.context.lookup(r) as import('@cantoo/pdf-lib').PDFDict;
      return { subtype: (d.lookup(L.PDFName.of('Subtype')) as import('@cantoo/pdf-lib').PDFName).decodeText(), ap: !!d.get(L.PDFName.of('AP')) };
    });
  });
}

/** Share of pixels in an mm box (from the top-left) that are yellow, rendered at 144 DPI. */
async function yellowShare(file: string, page: number, [x, y, w, h]: number[]): Promise<number> {
  const js = await openPdfJs(readFileSync(file));
  const { rgba, width } = await renderPage(js, page, 144);
  await js.loadingTask.destroy();
  const k = 144 / 25.4;
  let yes = 0, all = 0;
  for (let py = Math.ceil(y! * k); py < Math.floor((y! + h!) * k); py++) {
    for (let px = Math.ceil(x! * k); px < Math.floor((x! + w!) * k); px++) {
      const o = (py * width + px) * 4;
      all++;
      if (rgba[o]! > 200 && rgba[o + 1]! > 200 && rgba[o + 2]! < 90) yes++;
    }
  }
  return yes / all;
}

/** RGB of a pixel at a point given in mm from the top-left, rendered at 72 DPI. */
async function pixel(file: string, page: number, xmm: number, ymm: number): Promise<[number, number, number]> {
  const js = await openPdfJs(readFileSync(file));
  const { rgba, width } = await renderPage(js, page, 72);
  await js.loadingTask.destroy();
  const x = Math.round((xmm * 72) / 25.4), y = Math.round((ymm * 72) / 25.4);
  const o = (y * width + x) * 4;
  return [rgba[o]!, rgba[o + 1]!, rgba[o + 2]!];
}

// ---------------------------------------------------------------- pdf_annotate

test('pdf_annotate adds every kind of annotation with an appearance, and lists them', async () => {
  const d = tmp();
  const out = join(d, 'a.pdf');
  const t = await text('pdf_annotate', {
    file: sample('sample.pdf'), output_file: out, author: 'Tester',
    annotations: [
      { type: 'highlight', text: 'Revenue grew' },
      { type: 'underline', text: 'jane.doe@example.com' },
      { type: 'strikeout', text: 'this quarter' },
      { type: 'squiggly', regex: '\\+1 [0-9 ]+' },
      { type: 'note', page: 1, x: 170, y: 20, content: 'Check this' },
      { type: 'text_box', page: 1, x: 120, y: 60, width: 70, height: 20, content: 'Reviewed', fill: '#fef9c3' },
      { type: 'rectangle', page: 2, x: 20, y: 20, width: 50, height: 30 },
      { type: 'ellipse', page: 2, x: 100, y: 20, width: 50, height: 30, fill: '#dcfce7' },
      { type: 'arrow', page: 3, x: 20, y: 100, x2: 80, y2: 120 },
      { type: 'line', page: 3, x: 20, y: 150, x2: 180, y2: 150 },
      { type: 'ink', page: 3, strokes: [[[20, 200], [40, 210], [60, 195]]] },
      { type: 'highlight', text: 'no such words anywhere' },
    ],
  });
  assert.match(t, /Added 11 annotations/);
  assert.match(t, /Not found: "no such words anywhere"/);
  const a = await annots(out);
  assert.deepEqual(a.map((p) => p.map((x) => x.subtype).sort()), [
    ['FreeText', 'Highlight', 'Squiggly', 'StrikeOut', 'Text', 'Underline'],
    ['Circle', 'Square'],
    ['Ink', 'Line', 'Line'],
  ]);
  assert.ok(a.flat().every((x) => x.ap), 'every annotation has an appearance stream');

  const list = await run('pdf_annotate', { file: out, action: 'list' });
  assert.match(list.text, /11 comments/);
  assert.match(list.text, /note by Tester at 170, 20 mm .*"Check this"/);
  const types = (list.data as { comments: { type: string }[] }).comments.map((c) => c.type);
  assert.ok(types.includes('arrow') && types.includes('line'), 'arrows and plain lines are told apart');
});

test('pdf_annotate highlights are drawn where the text is, and flatten keeps them', async () => {
  const d = tmp();
  const out = join(d, 'h.pdf');
  await text('pdf_annotate', { file: sample('sample.pdf'), output_file: out, annotations: [{ type: 'highlight', text: 'Quarterly report', color: '#ffff00' }] });
  const list = await run('pdf_annotate', { file: out, action: 'list' });
  const box = (list.data as { comments: { rect_mm: number[] }[] }).comments[0]!.rect_mm;
  const [x, y, w, h] = box as [number, number, number, number];
  // Most of the box is yellow (the rest is the black letters); beside it stays white.
  const share = await yellowShare(out, 1, box);
  assert.ok(share > 0.5, `highlight is mostly yellow, got ${share}`);
  const outside = await pixel(out, 1, x + w + 20, y + h / 2);
  assert.deepEqual(outside, [255, 255, 255]);

  const flat = join(d, 'f.pdf');
  assert.match(await text('pdf_annotate', { file: out, action: 'flatten', output_file: flat }), /Flattened 1 comment/);
  assert.deepEqual((await annots(flat))[0], []);
  const after = await yellowShare(flat, 1, box);
  assert.ok(Math.abs(after - share) < 0.02, `flattened highlight looks the same: ${share} before, ${after} after`);
});

test('pdf_annotate removes by type and author, and leaves links alone', async () => {
  const d = tmp();
  const a = join(d, 'a.pdf'), b = join(d, 'b.pdf'), c = join(d, 'c.pdf');
  await text('pdf_annotate', { file: sample('sample.pdf'), output_file: a, author: 'Ann', annotations: [{ type: 'note', page: 1, x: 10, y: 10, content: 'one' }, { type: 'rectangle', page: 1, x: 20, y: 20, width: 10, height: 10 }] });
  await text('pdf_annotate', { file: a, output_file: b, author: 'Bob', annotations: [{ type: 'note', page: 1, x: 30, y: 10, content: 'two' }] });
  assert.match(await text('pdf_annotate', { file: b, action: 'remove', author: 'Ann', types: ['note'], output_file: c }), /Removed 1 comment/);
  const left = (await run('pdf_annotate', { file: c, action: 'list' })).data as { comments: { type: string; author: string }[] };
  assert.deepEqual(left.comments.map((x) => `${x.type}:${x.author}`).sort(), ['note:Bob', 'rectangle:Ann']);
  assert.match(await text('pdf_annotate', { file: c, action: 'remove', author: 'Nobody' }), /Nothing to remove/);
});

test('pdf_annotate places marks on rotated pages as displayed', async () => {
  const d = tmp();
  const rot = join(d, 'rot.pdf'), out = join(d, 'rot-a.pdf');
  await text('pdf_pages', { file: sample('sample.pdf'), op: 'rotate', angle: 90, pages: '1', output_file: rot });
  await text('pdf_annotate', { file: rot, output_file: out, annotations: [{ type: 'rectangle', page: 1, x: 20, y: 20, width: 40, height: 30, fill: '#ff0000', color: '#ff0000' }] });
  const list = (await run('pdf_annotate', { file: out, action: 'list' })).data as { comments: { rect_mm: number[] }[] };
  assert.deepEqual(list.comments[0]!.rect_mm, [20, 20, 40, 30]);
  const px = await pixel(out, 1, 40, 35);
  assert.ok(px[0] > 200 && px[1] < 60 && px[2] < 60, `red box drawn where asked on the turned page, got ${px}`);
});

test('pdf_annotate explains what is missing', async () => {
  await assert.rejects(run('pdf_annotate', { file: sample('sample.pdf'), annotations: [{ type: 'rectangle', page: 1, x: 1 }] }), /needs x, y, width and height/);
  await assert.rejects(run('pdf_annotate', { file: sample('sample.pdf'), annotations: [{ type: 'note', x: 1, y: 1, content: 'x' }] }), /needs page/);
  await assert.rejects(run('pdf_annotate', { file: sample('sample.pdf'), annotations: [{ type: 'arrow', page: 9, x: 1, y: 1, x2: 2, y2: 2 }] }), /page 9 does not exist/);
  await assert.rejects(run('pdf_annotate', { file: sample('sample.pdf'), annotations: [{ type: 'text_box', page: 1, x: 1, y: 1, width: 20, height: 5, content: 'far too much text for such a small box to hold' }] }), /fits/);
  await assert.rejects(run('pdf_annotate', { file: sample('sample.pdf') }), /Give `annotations`/);
});

// ---------------------------------------------------------------- latex_compile

const tex = { skip: [process.env.PATH ?? '', '/Library/TeX/texbin'].join(delimiter).split(delimiter).some((d) => d && existsSync(join(d, process.platform === 'win32' ? 'pdflatex.exe' : 'pdflatex'))) ? false : 'no TeX installed' };

test('parseTexLog finds errors with lines, missing packages and warnings', () => {
  const log = [
    './main.tex:12: Undefined control sequence.',
    'l.12 Hello \\foo',
    '              {} world',
    '! LaTeX Error: File `tikz-cd.sty\' not found.',
    'l.3 \\begin',
    'LaTeX Warning: Reference `fig:a\' on page 1 undefined on input line 9.',
    'Overfull \\hbox (12.0pt too wide) in paragraph at lines 4--5',
  ].join('\n');
  const r = parseTexLog(log);
  assert.equal(r.errors[0]!.file, 'main.tex');
  assert.equal(r.errors[0]!.line, 12);
  assert.match(r.errors[0]!.message, /Undefined control sequence\. \(near: Hello \\foo/);
  assert.equal(r.errors[1]!.line, 3);
  assert.deepEqual(r.missing, ['tikz-cd.sty']);
  assert.deepEqual(r.warnings, { overfull: 1, underfull: 0, undefinedRefs: 1, undefinedCites: 0 });
});

test('latex_compile builds a document with \\input, cross-references and maths', tex, async () => {
  const d = tmp();
  writeFileSync(join(d, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\section{Intro}\\label{s}\nSee Section~\\ref{s}.\n\\input{part}\n\\end{document}\n');
  writeFileSync(join(d, 'part.tex'), 'Included text $a^2+b^2=c^2$.\n');
  const r = await run('latex_compile', { file: join(d, 'main.tex') });
  assert.match(r.text, /Compiled main\.tex with .* → .*main\.pdf \(1 page/);
  assert.doesNotMatch(r.text, /undefined reference/, 'references are resolved by re-running');
  const t = await text('pdf_to', { file: join(d, 'main.pdf'), to: 'text' });
  assert.match(t, /See Section 1\./);
  assert.match(t, /Included text/);
  // Compiling again replaces its own PDF.
  assert.match(await text('latex_compile', { file: join(d, 'main.tex') }), /Compiled/);
});

test('latex_compile compiles inline source and reports errors with line numbers', tex, async () => {
  const d = tmp();
  assert.match(await text('latex_compile', { source: '\\documentclass{article}\\begin{document}Inline\\end{document}', output_file: join(d, 'x.pdf') }), /1 page/);
  await assert.rejects(run('latex_compile', { source: '\\documentclass{article}\n\\begin{document}\nHi \\nosuchmacro\n\\end{document}\n', output_file: join(d, 'y.pdf') }), /document\.tex:3: Undefined control sequence/);
  await assert.rejects(run('latex_compile', { source: '\\documentclass{article}\n\\usepackage{nosuchpkg}\n\\begin{document}x\\end{document}\n', output_file: join(d, 'z.pdf') }), /Missing package: nosuchpkg\.sty.*tlmgr install nosuchpkg/s);
  await assert.rejects(run('latex_compile', { source: 'just a fragment', output_file: join(d, 'w.pdf') }), /looks like a fragment/);
  await assert.rejects(run('latex_compile', { source: '\\documentclass{article}\\begin{document}x\\end{document}' }), /give output_file/);
});

test('latex_compile keeps TeX inside the document folder and off the shell', tex, async () => {
  const d = tmp();
  const proj = join(d, 'proj');
  mkdirSync(proj);
  const outside = join(d, 'secret.tex');
  writeFileSync(outside, 'TOPSECRET');
  writeFileSync(join(proj, 'read.tex'), `\\documentclass{article}\n\\begin{document}\n\\input{${outside.replace(/\\/g, '/')}}\n\\end{document}\n`);
  await assert.rejects(run('latex_compile', { file: join(proj, 'read.tex') }), /Not found: .*secret\.tex.*allow_outside_files/s);
  // Allowed on request.
  await text('latex_compile', { file: join(proj, 'read.tex'), allow_outside_files: true });
  assert.match(await text('pdf_to', { file: join(proj, 'read.pdf'), to: 'text' }), /TOPSECRET/);

  const marker = join(d, 'shell-ran').replace(/\\/g, '/');
  writeFileSync(join(proj, 'shell.tex'), `\\documentclass{article}\n\\begin{document}\n\\immediate\\write18{touch ${marker}}x\n\\end{document}\n`);
  await text('latex_compile', { file: join(proj, 'shell.tex') });
  assert.equal(existsSync(marker), false, 'shell escape is off');

  const escaped = join(d, 'escaped.txt').replace(/\\/g, '/');
  writeFileSync(join(proj, 'write.tex'), `\\documentclass{article}\n\\begin{document}\n\\newwrite\\f\\immediate\\openout\\f=${escaped}\\immediate\\write\\f{hi}\\immediate\\closeout\\f x\n\\end{document}\n`);
  await assert.rejects(run('latex_compile', { file: join(proj, 'write.tex') }), /can't write/);
  assert.equal(existsSync(escaped), false, 'no writes outside the folder');
});

// ---------------------------------------------------------------- image_background method ai

/** An orange ball on a striped, noisy, multi-colour background: no single edge colour to key out. */
async function busyImage(path: string) {
  const W = 480, H = 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b8e23"/><stop offset="0.5" stop-color="#a0522d"/><stop offset="1" stop-color="#4682b4"/></linearGradient>
    <pattern id="st" width="30" height="30" patternUnits="userSpaceOnUse" patternTransform="rotate(30)"><rect width="15" height="30" fill="#000" opacity="0.18"/></pattern>
    <radialGradient id="ball" cx="0.35" cy="0.3" r="0.75"><stop offset="0" stop-color="#fff4d6"/><stop offset="0.35" stop-color="#ff7a1a"/><stop offset="1" stop-color="#7a2300"/></radialGradient>
    <filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2"/><feColorMatrix values="0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0.35 0"/></filter></defs>
    <rect width="100%" height="100%" fill="url(#bg)"/><rect width="100%" height="100%" fill="url(#st)"/>
    <circle cx="240" cy="180" r="110" fill="url(#ball)"/><rect width="100%" height="100%" filter="url(#n)"/></svg>`;
  const sharp = await getSharp();
  await sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toFile(path);
}

async function withGetmcpHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const before = process.env.GETMCP_HOME;
  process.env.GETMCP_HOME = home;
  try { return await fn(); } finally { if (before === undefined) delete process.env.GETMCP_HOME; else process.env.GETMCP_HOME = before; }
}

test('image_background method ai asks before downloading anything', async () => {
  const d = tmp();
  await busyImage(join(d, 'busy.jpg'));
  await withGetmcpHome(join(d, 'home'), async () => {
    assert.equal(engineStatus().runtime, false);
    await assert.rejects(run('image_background', { file: join(d, 'busy.jpg'), method: 'ai', output_dir: d }), (e: Error) => {
      if (/has no build for/.test(e.message)) return true; // unsupported platform: also a clear refusal
      assert.match(e.message, /one-time download: ONNX Runtime .* and the IS-Net general use model \(170 MB\)/);
      assert.match(e.message, /Ask the user.*install_engine: true/);
      return true;
    });
    assert.equal(existsSync(join(d, 'home', 'engines')), false, 'nothing downloaded without install_engine');
  });
});

test('image_background method ai cuts a subject out of a busy background', { skip: process.env.GETMCP_TEST_AI ? false : 'set GETMCP_TEST_AI=1 to download the AI engine (~300 MB) and test it' }, async () => {
  const d = tmp();
  const img = join(d, 'busy.jpg');
  await busyImage(img);
  await withGetmcpHome(join(d, 'home'), async () => {
    const t = await text('image_background', { file: img, method: 'ai', model: 'fast', install_engine: true, output_dir: join(d, 'out') });
    assert.match(t, /Installed the AI engine \(ONNX Runtime [\d.]+, u2netp\.onnx\)/);
    assert.match(t, /AI fast model, \d+% removed/);
    assert.deepEqual(engineStatus().models, { quality: false, fast: true });
    const sharp = await getSharp();
    const { data, info } = await sharp(join(d, 'out', 'busy.png')).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 4);
    const alpha = (x: number, y: number) => data[(y * info.width + x) * 4 + 3]!;
    for (const [x, y] of [[10, 10], [470, 10], [10, 350], [470, 350], [60, 180], [420, 180]] as const) assert.ok(alpha(x, y) < 30, `background at ${x},${y} is clear (alpha ${alpha(x, y)})`);
    for (const [x, y] of [[240, 180], [200, 140], [280, 230]] as const) assert.ok(alpha(x, y) > 225, `ball at ${x},${y} is kept (alpha ${alpha(x, y)})`);
    // Second run reuses the engine.
    assert.doesNotMatch(await text('image_background', { file: img, method: 'ai', model: 'fast', output_dir: join(d, 'out2') }), /Installed/);
    assert.equal(removeEngine(), true);
    assert.equal(engineStatus().runtime, false);
  });
});
