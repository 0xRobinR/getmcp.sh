import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allTools, findTool } from '../tools/index.js';
import { type AnyTool, runTool, selfTestArgs } from '../registry.js';
import { hotp } from '../tools/security.js';
import { intToWords } from '../tools/utilities.js';

/** Run a tool by name with its defaults applied. */
async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p1-'));

test('every tool has a unique name, a category, and a self-test that runs', async () => {
  const tools = allTools();
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const t of tools) {
    assert.match(t.name, /^[a-z][a-z0-9_]*$/, t.name);
    assert.ok(t.description.length > 30, `${t.name} has a description`);
    if (t.network || t.unavailable?.()) continue;
    const r = await runTool(t, selfTestArgs(t, tmp()));
    assert.ok(r.text.trim().length > 0, `${t.name} example returns text`);
  }
});

// ---------------------------------------------------------------- text

test('text tools: find/replace, extract, stats, markdown', async () => {
  assert.match(await text('text_find_replace', { text: 'cat concat cat', find: 'cat', replace: 'dog', whole_word: true }), /dog concat dog/);
  assert.match(await text('text_find_replace', { text: 'a1 b22', find: '(\\w)(\\d+)', replace: '$2$1', regex: true }), /1a 22b/);
  const ext = await text('text_extract', { text: 'Mail a@b.io or visit https://getmcp.sh today, 2026-12-09.', types: ['emails', 'urls'] });
  assert.match(ext, /a@b\.io/);
  assert.match(ext, /https:\/\/getmcp\.sh/);
  assert.match(await text('markdown_convert', { text: '# Hi\n\n**bold**', op: 'md_to_html' }), /<h1[^>]*>Hi<\/h1>[\s\S]*<strong>bold<\/strong>/);
  // Catastrophic backtracking is stopped by the regex sandbox instead of hanging the server.
  await assert.rejects(() => run('text_find_replace', { text: 'a'.repeat(40) + '!', find: '(a+)+$', regex: true, replace: 'x' }), /longer than 2s and was stopped/);
});

// ---------------------------------------------------------------- dev

test('dev tools: data conversion, JSON, JWT, network, semver', async () => {
  const conv = await run('convert_data_format', { text: 'name: getmcp\ntools: [a, b]', from: 'yaml', to: 'json' });
  const json = JSON.parse(String(conv.data?.result));
  assert.deepEqual(json, { name: 'getmcp', tools: ['a', 'b'] });
  await assert.rejects(() => run('json_tool', { text: '{"a":1,}', op: 'validate' }), /line 1, column 8/);
  const ts = await text('json_tool', { text: '[{"id":1,"tag":"x"},{"id":2}]', op: 'to_typescript' });
  assert.match(ts, /id: number/);
  assert.match(ts, /tag\?: string/);

  const signed = await run('jwt', { op: 'sign', payload: { sub: '42' }, secret: 's3cret', algorithm: 'HS256' });
  const token = String(signed.data?.token ?? signed.text.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/)?.[0]);
  assert.match(await text('jwt', { op: 'verify', token, secret: 's3cret' }), /Signature: (valid|VALID|OK)/);
  assert.match(await text('jwt', { op: 'verify', token, secret: 'wrong' }), /Signature: INVALID/);

  const subnet = await text('network_calc', { op: 'subnet', cidr: '192.168.10.37/26' });
  assert.match(subnet, /192\.168\.10\.0/);
  assert.match(subnet, /192\.168\.10\.63/);
  assert.match(subnet, /62/);
  assert.match(await text('semver_tool', { op: 'satisfies', version: '1.4.2', range: '^1.2.0' }), /yes|satisf/i);
  assert.match(await text('chmod_calc', { mode: '755' }), /rwxr-xr-x/);
});

// ---------------------------------------------------------------- data

test('data tools: statistics and CSV', async () => {
  const s = await run('statistics', { values: [2, 4, 4, 4, 5, 5, 7, 9] });
  assert.match(s.text, /mean\D+5\b/i);
  assert.match(s.text, /median\D+4\.5/i);
  const csv = await text('csv_tool', { text: 'name,age\nAnn,31\nBo,\nAnn,31\n', op: 'dedupe' });
  assert.equal(csv.match(/Ann,31/g)?.length, 1);
});

// ---------------------------------------------------------------- security

test('TOTP matches RFC 6238 test vectors', () => {
  const key = Buffer.from('12345678901234567890');
  assert.equal(hotp(key, 1, 8, 'sha1'), '94287082');
  assert.equal(hotp(key, Math.floor(1111111109 / 30), 8, 'sha1'), '07081804');
  assert.equal(hotp(key, Math.floor(1234567890 / 30), 8, 'sha1'), '89005924');
});

test('encrypt and decrypt round-trip, and a wrong passphrase fails', async () => {
  const enc = await run('encrypt', { text: 'top secret ✓', passphrase: 'pw-long-enough' });
  const blob = String(enc.data?.result ?? enc.text.split('\n').pop());
  assert.equal(await text('decrypt', { text: blob, passphrase: 'pw-long-enough' }), 'top secret ✓');
  await assert.rejects(() => run('decrypt', { text: blob, passphrase: 'wrong-passphrase' }), /passphrase|corrupt|decrypt/i);
});

test('password_generate honours length and character sets', async () => {
  const r = await text('password_generate', { length: 24, symbols: false, count: 3 });
  const pws = r.match(/^[A-Za-z0-9]{24}$/gm);
  assert.equal(pws?.length, 3, r);
});

test('keypair_generate writes private keys with mode 600', async () => {
  const dir = tmp();
  await run('keypair_generate', { type: 'ed25519', output_dir: dir });
  const files = ['id_ed25519', 'getmcp_ed25519', 'private.pem'].map((f) => join(dir, f));
  const priv = files.find((f) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  });
  if (priv && process.platform !== 'win32') assert.equal(statSync(priv).mode & 0o777, 0o600);
});

test('text_redact labels the most specific kind and leaves invalid cards alone', async () => {
  const out = await text('text_redact', {
    text: 'Card 4111 1111 1111 1111, not 4111 1111 1111 1112. SSN 123-45-6789. Call +1 (415) 555-0132. IP 10.2.3.4. Date 2026-12-09.',
  });
  assert.match(out, /Card \[CARD\]/);
  assert.match(out, /not 4111 1111 1111 1112/);
  assert.match(out, /SSN \[SSN\]/);
  assert.match(out, /Call \[PHONE\]/);
  assert.match(out, /IP \[IP\]/);
  assert.match(out, /Date 2026-12-09/);
});

// ---------------------------------------------------------------- utilities

test('unit_convert handles temperature, data sizes, aliases and mismatches', async () => {
  assert.match(await text('unit_convert', { value: 100, from: 'celsius', to: 'fahrenheit' }), /= 212 degF/);
  assert.match(await text('unit_convert', { value: 1, from: 'KiB', to: 'B' }), /= 1,024 B/);
  assert.match(await text('unit_convert', { value: 1, from: 'tbsp', to: 'tsp' }), /= 3 tsp/);
  await assert.rejects(() => run('unit_convert', { value: 1, from: 'kg', to: 'm' }), /different things/);
});

test('calculate evaluates math and blocks code paths', async () => {
  assert.equal(await text('calculate', { expression: '2^10 + sqrt(16)' }), '1028');
  assert.equal(await text('calculate', { expression: '0.1 + 0.2' }), '0.3');
  assert.match(await text('calculate', { expression: '15% of 80' }), /^12$/);
  for (const bad of ['import({x: 1})', 'evaluate("1")', 'config({number: "BigNumber"})', 'f(x) = x^2', 'cos.constructor("return 1")']) {
    await assert.rejects(() => run('calculate', { expression: bad }), Error, bad);
  }
  // A blocked call must not have changed shared state.
  assert.equal(await text('calculate', { expression: '1/3' }), '0.33333333333333');
});

test('finance_calc matches standard formulas', async () => {
  const loan = await run('finance_calc', { op: 'loan', amount: 240000, rate: 6.5, years: 30 });
  assert.ok(Math.abs((loan.data?.monthly_payment as number) - 1516.96) < 0.01);
  const ci = await run('finance_calc', { op: 'compound_interest', amount: 10000, rate: 5, years: 10, compounds_per_year: 1 });
  assert.ok(Math.abs((ci.data?.future_value as number) - 16288.95) < 0.01);
  const cagr = await run('finance_calc', { op: 'cagr', amount: 100, target: 200, years: 5 });
  assert.ok(Math.abs((cagr.data?.cagr_percent as number) - 14.8698) < 0.001);
  assert.match(await text('finance_calc', { op: 'discount', amount: 100, rate: 20, rate2: 10 }), /Final price: 72/);
  await assert.rejects(() => run('finance_calc', { op: 'loan', amount: 1 }), /needs: rate, years/);
});

test('date_calc: differences, month ends, working days, ISO weeks, time zones', async () => {
  assert.match(await text('date_calc', { op: 'difference', from: '2024-02-29', to: '2025-02-28' }), /365 days/);
  assert.match(await text('date_calc', { op: 'add', date: '2026-01-31', duration: '1 month' }), /2026-02-28/);
  assert.match(await text('date_calc', { op: 'working_days', from: '2026-12-01', to: '2026-12-31', holidays: ['2026-12-25'] }), /^22 working days/);
  assert.match(await text('date_calc', { op: 'add_working_days', date: '2026-12-24', amount: 3, holidays: ['2026-12-25'] }), /2026-12-30/);
  assert.match(await text('date_calc', { op: 'info', date: '2027-01-01' }), /ISO week 53 of 2026/);
  const tz = await text('date_calc', { op: 'timezone', date: '2026-07-01 09:00', from_tz: 'America/New_York', to_tz: ['Europe/Berlin'] });
  assert.match(tz, /Europe\/Berlin\s+.*15:00/);
  await assert.rejects(() => run('date_calc', { op: 'timezone', from_tz: 'Mars/Base' }), /Unknown time zone/);
});

test('qr_code and barcode write real images', async () => {
  const dir = tmp();
  const png = join(dir, 'q.png');
  await run('qr_code', { type: 'wifi', ssid: 'Home;Net', password: 'p:w', format: 'png', output_file: png });
  assert.deepEqual([...readFileSync(png).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  const wifi = await run('qr_code', { type: 'wifi', ssid: 'Home;Net', password: 'p:w', format: 'terminal' });
  assert.equal(wifi.data?.payload, 'WIFI:T:WPA;S:Home\\;Net;P:p\\:w;;');
  for (const margin of [0, 1, 3]) assert.match(await text('qr_code', { content: 'odd margins', format: 'terminal', margin }), /█/);
  await assert.rejects(() => run('qr_code', { content: 'x', format: 'png' }), /output_file/);

  const svg = await text('barcode', { type: 'ean13', data: '590123412345' });
  assert.match(svg, /^<svg/);
  await assert.rejects(() => run('barcode', { type: 'ean13', data: '12' }), /12 or 13 digits/);
});

test('random stays in range and respects uniqueness', async () => {
  for (let i = 0; i < 20; i++) {
    const vals = (await run('random', { op: 'number', min: 1, max: 10, count: 10, unique: true })).data?.values as number[];
    assert.deepEqual([...vals].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const total = (await run('random', { op: 'dice', notation: '3d6+2' })).data?.total as number;
    assert.ok(total >= 5 && total <= 20);
  }
  await assert.rejects(() => run('random', { op: 'number', min: 1, max: 3, count: 4, unique: true }), /unique/);
});

test('number_words: words, Indian system, cheques, ordinals, roman, bases', async () => {
  assert.equal(intToWords('1000005'), 'one million and five');
  assert.equal(intToWords('12345678', 'indian'), 'one crore twenty-three lakh forty-five thousand six hundred and seventy-eight');
  assert.equal(await text('number_words', { op: 'amount', value: '1250.50', currency: 'INR' }), 'One thousand two hundred and fifty rupees and fifty paise only');
  assert.equal(await text('number_words', { op: 'amount', value: '1.999', currency: 'USD' }), 'Two dollars only');
  assert.match(await text('number_words', { op: 'ordinal', value: '112' }), /112th · one hundred and twelfth/);
  assert.equal(await text('number_words', { op: 'roman', value: '1994' }), '1994 = MCMXCIV');
  assert.equal(await text('number_words', { op: 'roman', value: 'mmxxvi' }), 'MMXXVI = 2026');
  await assert.rejects(() => run('number_words', { op: 'roman', value: 'IIII' }), /not a valid/);
  assert.equal(await text('number_words', { op: 'base', value: 'ff', from_base: 16, to_base: 2 }), '11111111');
  assert.equal(await text('number_words', { op: 'base', value: '18446744073709551616', to_base: 16 }), '10000000000000000');
});

test('health_calc formulas', async () => {
  const bmi = await run('health_calc', { op: 'bmi', weight_kg: 70, height_cm: 175 });
  assert.ok(Math.abs((bmi.data?.bmi as number) - 22.857) < 0.01);
  const cal = await run('health_calc', { op: 'calories', sex: 'female', age: 30, weight_kg: 60, height_cm: 165 });
  assert.equal(Math.round(cal.data?.bmr as number), 1320);
  assert.match(await text('health_calc', { op: 'pace', distance_km: 10, time: '50:00' }), /Pace 5:00\/km/);
});
