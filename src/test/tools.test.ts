import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertCase } from '../tools/text.js';
import { encodeDecode, hash } from '../tools/dev.js';
import { allTools, enabledTools, getmcpSearch } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';

const run = (tool: unknown, args: unknown) => runTool(tool as AnyTool, args);

test('text_case converts between all styles', () => {
  const input = 'getHTTPResponse code-value';
  const expected: Record<string, string> = {
    camel: 'getHttpResponseCodeValue',
    pascal: 'GetHttpResponseCodeValue',
    snake: 'get_http_response_code_value',
    kebab: 'get-http-response-code-value',
    constant: 'GET_HTTP_RESPONSE_CODE_VALUE',
    dot: 'get.http.response.code.value',
    path: 'get/http/response/code/value',
  };
  for (const [style, out] of Object.entries(expected)) assert.equal(convertCase(input, style as never), out, style);
  assert.equal(convertCase('hello wORLD. bye now', 'sentence'), 'Hello world. Bye now');
  assert.equal(convertCase('the lord of the rings', 'title'), 'The Lord Of The Rings');
  assert.equal(convertCase('Crème Brûlée: 2 Ways!', 'slug'), 'creme-brulee-2-ways');
});

test('encode_decode round-trips every format', async () => {
  const text = 'Hello, wörld & <friends> "quoted" 😀';
  for (const format of ['base64', 'base64url', 'url', 'hex', 'html_entities'] as const) {
    const enc = await run(encodeDecode, { text, format, direction: 'encode' }) as { text: string };
    const dec = await run(encodeDecode, { text: enc.text, format, direction: 'decode' }) as { text: string };
    assert.equal(dec.text, text, format);
  }
  await assert.rejects(() => run(encodeDecode, { text: 'not*base64', format: 'base64', direction: 'decode' }), /not valid Base64/);
  assert.equal((await run(encodeDecode, { text: '&#65;&#x42;&nbsp;', format: 'html_entities', direction: 'decode' }) as { text: string }).text, 'AB ');
});

test('hash matches known vectors for text, HMAC and files', async () => {
  const r1 = await run(hash, { text: 'abc', algorithm: 'sha256', encoding: 'hex' });
  assert.equal(r1.data?.digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const r2 = await run(hash, { text: 'abc', algorithm: 'md5', encoding: 'hex' });
  assert.equal(r2.data?.digest, '900150983cd24fb0d6963f7d28e17f72');
  const r3 = await run(hash, { text: 'The quick brown fox jumps over the lazy dog', hmac_key: 'key', algorithm: 'sha256', encoding: 'hex' });
  assert.equal(r3.data?.digest, 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');

  const dir = mkdtempSync(join(tmpdir(), 'getmcp-test-'));
  const file = join(dir, 'abc.txt');
  writeFileSync(file, 'abc');
  const r4 = await run(hash, { file, algorithm: 'sha256', encoding: 'hex' });
  assert.equal(r4.data?.digest, r1.data?.digest);

  await assert.rejects(async () => run(hash, { algorithm: 'sha256', encoding: 'hex' }), /exactly one/);
  await assert.rejects(async () => run(hash, { file: join(dir, 'missing'), algorithm: 'sha256', encoding: 'hex' }), /File not found/);
});

test('GETMCP_CATEGORIES limits loaded tools but keeps meta tools', () => {
  const tools = enabledTools({ GETMCP_CATEGORIES: 'text,security' });
  assert.ok(tools.every((t) => ['meta', 'text', 'security'].includes(t.category)));
  const names = tools.map((t) => t.name);
  for (const n of ['getmcp_ping', 'getmcp_search', 'text_case', 'markdown_convert', 'password_generate']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('hash'));
  assert.equal(enabledTools({}).length, allTools().length);
});

test('getmcp_search ranks name matches first', async () => {
  const res = (await run(getmcpSearch, { query: 'hash' })) as unknown as { data: { results: Array<{ name: string }> } };
  assert.equal(res.data.results[0]?.name, 'hash');
  const none = (await run(getmcpSearch, { query: 'zzzz-nothing' })) as unknown as { data: { results: unknown[] } };
  assert.equal(none.data.results.length, 0);
});
