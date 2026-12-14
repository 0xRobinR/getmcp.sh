import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { parsePages, pdfLib } from '../lib/pdf.js';
import { getSharp } from '../lib/image.js';

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p3-'));
const pdfText = async (file: string, extra: Record<string, unknown> = {}) => text('pdf_to', { file, to: 'text', ...extra });
const pageCount = async (file: string, password?: string) => {
  const { PDFDocument } = await pdfLib();
  return (await PDFDocument.load(readFileSync(file), { ...(password ? { password } : {}), ignoreEncryption: !password })).getPageCount();
};
function copySample(dir: string, name: string): string {
  const p = join(dir, name);
  copyFileSync(sample(name), p);
  return p;
}

// ---------------------------------------------------------------- pages

test('parsePages understands ranges, last, odd/even and reversed ranges', () => {
  assert.deepEqual(parsePages('1-3,5', 6), [0, 1, 2, 4]);
  assert.deepEqual(parsePages('last', 6), [5]);
  assert.deepEqual(parsePages('last-1', 6), [4]);
  assert.deepEqual(parsePages('4-2', 6), [3, 2, 1]);
  assert.deepEqual(parsePages('5-', 6), [4, 5]);
  assert.deepEqual(parsePages('odd', 5), [0, 2, 4]);
  assert.deepEqual(parsePages(2, 5), [1]);
  assert.throws(() => parsePages('9', 3), /Page 9 does not exist \(the PDF has 3 pages\)/);
});

test('pdf_pages merges, deletes, extracts, reorders and splits', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const f = copySample(d, 'form.pdf');
  await run('pdf_pages', { op: 'merge', files: [s, f], output_file: join(d, 'm.pdf') });
  assert.equal(await pageCount(join(d, 'm.pdf')), 4);
  await run('pdf_pages', { op: 'delete', file: s, pages: '2', output_file: join(d, 'del.pdf') });
  assert.equal(await pageCount(join(d, 'del.pdf')), 2);
  assert.doesNotMatch(await pdfText(join(d, 'del.pdf')), /Details/);
  await run('pdf_pages', { op: 'reorder', file: s, pages: '3,1,2', output_file: join(d, 'r.pdf') });
  assert.match(await pdfText(join(d, 'r.pdf')), /^[^]*Summary[^]*Quarterly report[^]*Details/);
  await run('pdf_pages', { op: 'split', file: s });
  const dir = join(d, 'sample-split');
  assert.equal(readdirSync(dir).filter((x) => x.endsWith('.pdf')).length, 3);
  await assert.rejects(run('pdf_pages', { op: 'delete', file: s, pages: '1-3' }), /every page/);
});

// ---------------------------------------------------------------- security, forms, inspect

test('pdf_security protects with AES-256, refuses the wrong password and unlocks cleanly', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const locked = join(d, 'locked.pdf');
  await run('pdf_security', { op: 'protect', file: s, user_password: 'open sesame', output_file: locked });
  await assert.rejects(pdfText(locked), /password/i);
  await assert.rejects(run('pdf_security', { op: 'unlock', file: locked, password: 'nope' }), /Wrong password/);
  assert.match(await text('pdf_inspect', { file: locked }), /AES-256|encrypt/i);
  const open = join(d, 'open.pdf');
  await run('pdf_security', { op: 'unlock', file: locked, password: 'open sesame', output_file: open });
  assert.ok(!readFileSync(open).includes('/Encrypt'), 'no stale /Encrypt left behind');
  assert.match(await pdfText(open), /Quarterly report/);
});

test('pdf_forms lists, fills (Unicode too), flattens and suggests near-miss field names', async () => {
  const d = tmp();
  const f = copySample(d, 'form.pdf');
  const list = await text('pdf_forms', { op: 'list', file: f });
  for (const name of ['name', 'email', 'country', 'plan', 'agree']) assert.match(list, new RegExp(name));
  const filled = join(d, 'filled.pdf');
  await run('pdf_forms', { op: 'fill', file: f, values: { name: 'Zoë Ångström', email: 'z@example.com', country: 'germany', plan: 'pro', agree: true }, flatten: true, output_file: filled });
  const t = await pdfText(filled);
  assert.match(t, /Zoë Ångström/);
  assert.match(await text('pdf_forms', { op: 'list', file: filled }), /no fillable form fields/);
  await assert.rejects(run('pdf_forms', { op: 'fill', file: f, values: { nmae: 'x' } }), /Did you mean "name"/);
});

test('pdf_inspect reports metadata and strips it', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const info = await text('pdf_inspect', { file: s });
  assert.match(info, /getmcp sample report/);
  assert.match(info, /3 × A4/);
  await run('pdf_inspect', { op: 'strip_metadata', file: s, output_file: join(d, 'clean.pdf') });
  assert.doesNotMatch(await text('pdf_inspect', { file: join(d, 'clean.pdf') }), /getmcp sample report/);
});

// ---------------------------------------------------------------- stamp, sign, redact

test('pdf_stamp adds page numbers, Bates numbers and watermarks', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  await run('pdf_stamp', { op: 'page_numbers', file: s, output_file: join(d, 'pn.pdf') });
  assert.match(await pdfText(join(d, 'pn.pdf')), /Page 2 of 3/);
  await run('pdf_stamp', { op: 'bates', file: s, prefix: 'ACME', output_file: join(d, 'b.pdf') });
  assert.match(await pdfText(join(d, 'b.pdf')), /ACME000003/);
  await run('pdf_stamp', { op: 'watermark', file: s, text: 'DRAFT', behind: true, output_file: join(d, 'w.pdf') });
  const t = await pdfText(join(d, 'w.pdf'));
  assert.match(t, /DRAFT/);
  assert.match(t, /Quarterly report/);
});

test('pdf_sign places a typed signature with name and date', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const out = join(d, 'signed.pdf');
  const r = await text('pdf_sign', { file: s, typed: 'Jane Doe', name: 'Jane Doe', date: true, output_file: out });
  assert.match(r, /page 3/);
  assert.match(await pdfText(out, { pages: 'last' }), /Jane Doe/);
});

test('pdf_redact removes matches for real and verifies the output', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const preview = await text('pdf_redact', { file: s, types: ['emails'], preview: true });
  assert.match(preview, /jane\.doe@example\.com/);
  assert.equal(readdirSync(d).length, 1, 'preview writes nothing');
  const out = join(d, 'red.pdf');
  const r = await text('pdf_redact', { file: s, types: ['emails', 'credit_cards'], terms: ['Quarterly'], output_file: out });
  assert.match(r, /Verified/);
  const t = await pdfText(out);
  assert.doesNotMatch(t, /jane\.doe|4111|Quarterly/);
  assert.match(t, /Summary/, 'pages without matches keep their text');
});

// ---------------------------------------------------------------- compress

test('pdf_compress shrinks image-heavy PDFs and leaves compact ones alone', async () => {
  const d = tmp();
  const { PDFDocument } = await pdfLib();
  const sharp = await getSharp();
  const W = 1800, H = 1200, raw = Buffer.alloc(W * H * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7 + ((i / 3) | 0) % 251) & 255;
  const jpg = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 98 }).toBuffer();
  const doc = await PDFDocument.create();
  for (let i = 0; i < 3; i++) doc.addPage([595, 842]).drawImage(await doc.embedJpg(jpg), { x: 40, y: 400, width: 515, height: 343 });
  const big = join(d, 'big.pdf');
  writeFileSync(big, await doc.save());
  const r = await text('pdf_compress', { file: big, preset: 'high' });
  assert.match(r, /merged 2 duplicate/);
  const out = join(d, 'big-compressed.pdf');
  assert.ok(statSync(out).size < statSync(big).size / 5);
  assert.equal(await pageCount(out), 3);
  const again = await text('pdf_compress', { file: out, preset: 'low' });
  assert.match(again, /already compact/);
  assert.ok(!existsSync(join(d, 'big-compressed-compressed.pdf')));
});

// ---------------------------------------------------------------- convert, compare

test('pdf_to gives Markdown, page images and the original embedded images', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  const md = await text('pdf_to', { file: s, to: 'markdown' });
  assert.match(md, /^# Quarterly report$/m);
  await run('pdf_to', { file: s, to: 'images', format: 'png', dpi: 50, output_dir: join(d, 'pages') });
  assert.equal(readdirSync(join(d, 'pages')).length, 3);
  await run('pdf_to', { file: s, to: 'extract_images', output_dir: join(d, 'imgs') });
  const [img] = readdirSync(join(d, 'imgs'));
  assert.ok(readFileSync(join(d, 'imgs', img!)).equals(readFileSync(sample('photo.jpg'))), 'the embedded JPEG comes out byte-identical');
});

test('pdf_from typesets Markdown, builds PDFs from images and explains missing glyphs', async () => {
  const d = tmp();
  const out = join(d, 'doc.pdf');
  const r = await text('pdf_from', { text: '# Hello Ελλάδα\n\n- one ✅\n- two\n\n```\ncode  block\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |', output_file: out });
  assert.match(r, /1-page PDF/);
  const t = await pdfText(out);
  assert.match(t, /Hello Ελλάδα/);
  assert.match(t, /✔/, 'emoji are swapped for symbols the font has');
  await run('pdf_from', { files: [sample('photo.jpg'), sample('logo.png')], page_size: 'fit', output_file: join(d, 'imgs.pdf') });
  assert.equal(await pageCount(join(d, 'imgs.pdf')), 2);
  await assert.rejects(run('pdf_from', { text: '東京は日本の首都です。', output_file: join(d, 'cjk.pdf') }), /font_file/);
});

test('pdf_compare finds text and visual changes, and none between identical files', async () => {
  const d = tmp();
  const s = copySample(d, 'sample.pdf');
  assert.match(await text('pdf_compare', { file_a: s, file_b: s }), /look the same/);
  const changed = join(d, 'v2.pdf');
  await run('pdf_stamp', { op: 'text', file: s, text: 'Approved', x: 20, y: 120, pages: '2', output_file: changed });
  const r = await text('pdf_compare', { file_a: s, file_b: changed, output_dir: join(d, 'diff') });
  assert.match(r, /1 page differ/);
  assert.match(r, /\+ "Approved"/);
  assert.ok(existsSync(join(d, 'diff', 'diff-page-2.png')));
});
