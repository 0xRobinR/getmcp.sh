import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { fluidClamp } from '../tools/design.js';
import { decodeBmp, getSharp } from '../lib/image.js';

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p2-'));
const dims = async (p: string) => { const m = await (await getSharp())(p).metadata(); return [m.width, m.height]; };

// ---------------------------------------------------------------- images

test('image_convert and image_resize write the right formats and sizes, never overwriting', async () => {
  const d = tmp();
  const src = join(d, 'logo.png');
  copyFileSync(sample('logo.png'), src);
  await run('image_convert', { file: src, format: 'webp' });
  assert.ok(existsSync(join(d, 'logo.webp')));
  await run('image_resize', { file: src, width: 64 });
  assert.deepEqual(await dims(join(d, 'logo-resized.png')), [64, 64]);
  await run('image_resize', { file: src, width: 32 });
  assert.deepEqual(await dims(join(d, 'logo-resized-2.png')), [32, 32], 'a second default name is numbered');
});

test('BMP and ICO round-trip through getmcp’s own encoders', async () => {
  const d = tmp();
  const src = join(d, 'logo.png');
  copyFileSync(sample('logo.png'), src);
  await run('image_convert', { file: src, format: 'bmp' });
  const bmp = decodeBmp(readFileSync(join(d, 'logo.bmp')));
  assert.equal(bmp.width, 256);
  assert.equal(bmp.height, 256);
  await run('image_convert', { file: src, format: 'ico' });
  const back = await text('image_convert', { file: join(d, 'logo.ico'), format: 'png', output_file: join(d, 'back.png') });
  assert.match(back, /256×256/);
});

test('image_metadata reads EXIF and GPS, and strips it without touching pixels', async () => {
  const d = tmp();
  const src = join(d, 'photo.jpg');
  copyFileSync(sample('photo.jpg'), src);
  const info = await text('image_metadata', { file: src });
  assert.match(info, /Sample Camera/);
  assert.match(info, /GPS/);
  await run('image_metadata', { file: src, op: 'strip' });
  const clean = join(d, 'photo-clean.jpg');
  assert.ok(existsSync(clean));
  assert.doesNotMatch(await text('image_metadata', { file: clean }), /Sample Camera|GPS/);
  const sharp = await getSharp();
  const [a, b] = await Promise.all([sharp(src).raw().toBuffer(), sharp(clean).raw().toBuffer()]);
  assert.ok(a.equals(b), 'pixels identical after a lossless strip');
});

test('image_scan reads the sample QR and a generated barcode', async () => {
  assert.match(await text('image_scan', { file: sample('qr.png') }), /https:\/\/getmcp\.sh/);
  const d = tmp();
  await run('barcode', { data: 'getmcp-2026', type: 'code128', format: 'png', output_file: join(d, 'b.png') });
  assert.match(await text('image_scan', { file: join(d, 'b.png') }), /getmcp-2026/);
});

test('image_compress hits a size target', async () => {
  const d = tmp();
  const src = join(d, 'photo.jpg');
  copyFileSync(sample('photo.jpg'), src);
  await run('image_compress', { file: src, target_kb: 8 });
  const out = join(d, 'photo-min.jpg');
  assert.ok(readFileSync(out).length <= 8 * 1024);
});

// ---------------------------------------------------------------- design

test('color: conversions and WCAG contrast are correct', async () => {
  assert.match(await text('color', { op: 'convert', color: 'tomato' }), /#ff6347[\s\S]*rgb\(255, 99, 71\)/);
  assert.match(await text('color', { op: 'contrast', color: '#777777', background: '#ffffff' }), /4\.48:1/);
  assert.match(await text('color', { op: 'contrast', color: '#000', background: '#fff' }), /21:1/);
  await assert.rejects(run('color', { op: 'convert', color: 'notacolor' }), /Cannot read the colour/);
});

test('fluidClamp and typography scale give exact values', async () => {
  assert.equal(fluidClamp(16, 24, 320, 1280, 16), 'clamp(1rem, 0.8333rem + 0.8333vw, 1.5rem)');
  assert.match(await text('typography', { op: 'scale', base: 16, ratio: 'major third', steps_up: 2, steps_down: 0 }), /25px/);
  assert.match(await text('typography', { op: 'convert', values: '24px' }), /1\.5rem/);
});

test('svg_tool optimises without losing the viewBox, and flags scripts', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><!-- x --><rect width="10" height="10" fill="#ff0000"/></svg>';
  const out = await text('svg_tool', { text: svg, op: 'optimize' });
  assert.match(out, /viewBox="0 0 10 10"/);
  assert.doesNotMatch(out, /<!--/);
  assert.match(await text('svg_tool', { text: '<svg onload="x()"><script>1</script></svg>', op: 'inspect' }), /script/);
});

test('layout_calc: aspect ratios and grids', async () => {
  assert.match(await text('layout_calc', { op: 'aspect', ratio: '16:9', width: 1280 }), /720px tall/);
  assert.match(await text('layout_calc', { op: 'aspect', width: 1920, height: 1080 }), /16:9/);
});

// ---------------------------------------------------------------- charts and code images

test('csv_chart draws every type and returns the plotted numbers', async () => {
  const d = tmp();
  const csv = join(d, 'sales.csv');
  writeFileSync(csv, 'month,web,mobile\n2026-01,10,4\n2026-02,12,6\n2026-03,9,8\n');
  for (const type of ['bar', 'horizontal', 'stacked', 'line', 'area']) {
    const r = await text('csv_chart', { file: csv, type, output_file: join(d, `${type}.png`) });
    assert.match(r, /\| 2026-02 \| 12 \| 6 \|/, type);
    assert.ok(existsSync(join(d, `${type}.png`)), type);
  }
  const svg = join(d, 'c.svg');
  await run('csv_chart', { file: csv, type: 'line', output_file: svg });
  assert.match(readFileSync(svg, 'utf8'), /<title>2026-03 · mobile: 8<\/title>/, 'SVG marks carry hover titles');
  assert.match(await text('csv_chart', { file: csv, type: 'pie', y: 'web' }), /part chart/);
  assert.ok(existsSync(join(d, 'sales-chart.png')), 'default name next to the CSV');
  await assert.rejects(run('csv_chart', { file: csv, y: 'nope' }), /No column "nope"/);
});

test('csv_chart combines repeated labels and pivots long data', async () => {
  const d = tmp();
  const r = await text('csv_chart', { text: 'date,region,sales\nJan,N,1\nJan,S,2\nJan,N,3\nFeb,N,5\n', group: 'region', y: 'sales', x: 'date', output_file: join(d, 'l.png') });
  assert.match(r, /\| Jan \| 4 \| 2 \|/);
  assert.match(r, /\| Feb \| 5 \| — \|/);
});

test('code_to_image highlights code into a PNG and an SVG', async () => {
  const d = tmp();
  const r = await text('code_to_image', { text: 'const a = 1;\nconsole.log(a);', language: 'typescript', line_numbers: true, output_file: join(d, 'c.png') });
  assert.match(r, /typescript, github-dark, 2 lines/);
  await run('code_to_image', { text: 'print("hi")', language: 'python', theme: 'github-light', output_file: join(d, 'c.svg') });
  const svg = readFileSync(join(d, 'c.svg'), 'utf8');
  assert.match(svg, /print/);
  assert.match(svg, /fill="#[0-9A-Fa-f]{6}"/);
  await assert.rejects(run('code_to_image', { text: 'x', theme: 'nope', output_file: join(d, 'x.png') }), /Unknown theme/);
});
