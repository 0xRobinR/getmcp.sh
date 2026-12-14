import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';

// Editing a protected PDF keeps it protected, and restricted-only PDFs open without a password.

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const check = (file: string, password?: string) => text('pdf_security', { file, op: 'check', ...(password ? { password } : {}) });

const dir = mkdtempSync(join(tmpdir(), 'getmcp-prot-'));
const locked = join(dir, 'locked.pdf');
const restricted = join(dir, 'restricted.pdf');

test('setup: a password-protected and a restricted-only PDF', async () => {
  await run('pdf_security', { file: sample('sample.pdf'), op: 'protect', user_password: 'open123', allow_copy: false, output_file: locked });
  await run('pdf_security', { file: sample('sample.pdf'), op: 'restrict', allow_print: 'none', output_file: restricted });
  assert.match(await check(locked), /Open password: required/);
  assert.match(await check(restricted), /restrictions only/);
});

test('editing a password-protected PDF keeps the open password and the limits', async () => {
  const out = join(dir, 'annotated.pdf');
  const t = await text('pdf_annotate', { file: locked, password: 'open123', annotations: [{ type: 'highlight', text: 'Revenue' }], output_file: out });
  assert.match(t, /Protection kept: locked\.pdf/);
  assert.match(t, /same open password, same limits \(no copying\)/);
  assert.match(t, /New owner password \(save it to change the limits later\): \S{20,}\./);
  await assert.rejects(text('pdf_to', { file: out, to: 'text' }), /password-protected/);
  assert.match(await text('pdf_to', { file: out, to: 'text', password: 'open123' }), /Quarterly report/);
  const c = await check(out, 'open123');
  assert.match(c, /Open password: required/);
  assert.match(c, /Not allowed: copy text and images/);
});

test('a restricted-only PDF is edited without a password and keeps its limits', async () => {
  const out = join(dir, 'stamped.pdf');
  const t = await text('pdf_stamp', { file: restricted, op: 'page_numbers', output_file: out });
  assert.match(t, /no open password, as before, same limits \(no printing\)/);
  const c = await check(out);
  assert.match(c, /restrictions only/);
  assert.match(c, /Not allowed: print/);
});

test('merge and split outputs stay protected, with one owner password per run', async () => {
  const merged = join(dir, 'merged.pdf');
  await run('pdf_pages', { op: 'merge', files: [locked, sample('form.pdf')], password: 'open123', output_file: merged });
  assert.match(await check(merged, 'open123'), /Open password: required/);
  const parts = join(dir, 'split');
  const t = await text('pdf_pages', { op: 'split', file: locked, password: 'open123', output_dir: parts });
  assert.equal(t.match(/New owner password/g)?.length, 1);
  const files = readdirSync(parts).filter((f) => f.endsWith('.pdf'));
  assert.equal(files.length, 3);
  for (const f of files) assert.match(await check(join(parts, f), 'open123'), /Open password: required/);
});

test('keep_protection: false and pdf_security unlock give unprotected copies', async () => {
  const plain = join(dir, 'compressed.pdf');
  const t = await text('pdf_compress', { file: locked, password: 'open123', keep_protection: false, output_file: plain });
  assert.doesNotMatch(t, /Protection kept/);
  assert.match(await check(plain), /not protected/);
  const unlocked = join(dir, 'unlocked.pdf');
  assert.doesNotMatch(await text('pdf_security', { file: locked, op: 'unlock', password: 'open123', output_file: unlocked }), /Protection kept/);
  assert.match(await check(unlocked), /not protected/);
});

test('pdf_security change_password uses the new password, not the carried one', async () => {
  const out = join(dir, 'changed.pdf');
  const t = await text('pdf_security', { file: locked, op: 'change_password', password: 'open123', user_password: 'new456', output_file: out });
  assert.doesNotMatch(t, /Protection kept/);
  assert.match(await check(out), /Open password: required/);
  assert.match(await text('pdf_to', { file: out, to: 'text', password: 'new456' }), /Quarterly report/);
  await assert.rejects(text('pdf_to', { file: out, to: 'text', password: 'open123' }), /password/i);
});

test('unprotected inputs get no protection note', async () => {
  const t = await text('pdf_stamp', { file: sample('sample.pdf'), op: 'page_numbers', output_file: join(dir, 'plain.pdf') });
  assert.doesNotMatch(t, /Protection kept/);
});
