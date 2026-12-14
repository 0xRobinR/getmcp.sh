import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { getSharp } from '../lib/image.js';
import { smsInfo, xLength } from '../tools/social.js';

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p4-'));

// ---------------------------------------------------------------- business_calc

test('business_calc pricing, break-even, tiered commission, freelance rate and LTV', async () => {
  const p = (await run('business_calc', { op: 'pricing', cost: 40, margin: 35 })).data as { price: number; markup_percent: number };
  assert.ok(Math.abs(p.price - 61.5385) < 1e-3);
  assert.ok(Math.abs(p.markup_percent - 53.846) < 1e-2);
  assert.equal(((await run('business_calc', { op: 'break_even', fixed_costs: 12000, price: 50, variable_cost: 20 })).data as { units: number }).units, 400);
  await assert.rejects(run('business_calc', { op: 'break_even', fixed_costs: 1, price: 10, variable_cost: 12 }), /no break-even/);
  const c = (await run('business_calc', { op: 'commission', sales: 120000, tiers: [{ up_to: 50000, rate: 5 }, { up_to: 100000, rate: 8 }, { up_to: null, rate: 12 }] })).data as { commission: number };
  assert.equal(c.commission, 8900);
  const f = (await run('business_calc', { op: 'freelance_rate', target_income: 75000, expenses: 5000, tax_rate: 25, weeks_off: 2, billable_hours_per_week: 20 })).data as { yearly_billing: number; hourly: number };
  assert.equal(f.yearly_billing, 105000);
  assert.equal(f.hourly, 105);
  const l = (await run('business_calc', { op: 'ltv', arpu: 50, margin: 80, churn: 4, cac: 500 })).data as { ltv: number; ltv_to_cac: number };
  assert.equal(l.ltv, 1000);
  assert.equal(l.ltv_to_cac, 2);
  assert.match(await text('business_calc', { op: 'ad_metrics', impressions: 10000, clicks: 200, spend: 100 }), /CTR: 2%[^]*CPC: 0\.50[^]*CPM: 10\.00/);
});

// ---------------------------------------------------------------- business_document

test('business_document computes GST invoices exactly and writes the amount in words', async () => {
  const d = tmp();
  const out = join(d, 'inv.pdf');
  const r = await run('business_document', {
    number: 'GST-1', currency: 'INR', date: '2026-12-10', due_days: 15,
    from: { name: 'Sharma Traders', tax_id: '27ABCDE1234F1Z5', tax_id_label: 'GSTIN' }, to: { name: 'Mehta & Co' },
    items: [{ description: 'Shirts', quantity: 10, unit_price: 799, hsn: '6205' }, { description: 'Jeans', quantity: 5, unit_price: 1499, discount: 10 }],
    taxes: [{ name: 'CGST', rate: 6 }, { name: 'SGST', rate: 6 }], shipping: 250, payment: { upi_id: 'sharma@okicici' }, output_file: out,
  });
  const data = r.data as { subtotal: number; total: number; taxes: { amount: number }[] };
  assert.equal(data.subtotal, 14735.5);
  assert.deepEqual(data.taxes.map((t) => t.amount), [884.13, 884.13]);
  assert.equal(data.total, 16753.76);
  assert.match(r.text, /Due 25 Dec 2026/);
  const t = await text('pdf_to', { file: out, to: 'text' });
  assert.match(t, /Sixteen thousand seven hundred and fifty-three rupees and seventy-six paise only/);
  assert.match(t, /₹16,753\.76/);
  assert.match(t, /GSTIN: 27ABCDE1234F1Z5/);
});

test('business_document handles tax-inclusive receipts, discounts, payments and pagination', async () => {
  const d = tmp();
  const eu = (await run('business_document', { type: 'receipt', currency: 'EUR', locale: 'de-DE', from: { name: 'Café Müller' }, items: [{ description: 'Cappuccino', quantity: 2, unit_price: 3.8 }, { description: 'Croissant', unit_price: 2.5, tax_rate: 7 }], tax_rate: 19, tax_inclusive: true, output_file: join(d, 'r.pdf') })).data as { total: number; paid: number; taxes: { amount: number }[] };
  assert.equal(eu.total, 10.1);
  assert.equal(eu.paid, 10.1);
  assert.deepEqual(eu.taxes.map((t) => t.amount), [1.21, 0.16]);
  const items = Array.from({ length: 70 }, (_, i) => ({ description: `Line ${i + 1}`, quantity: 1, unit_price: 10 }));
  const big = await run('business_document', { number: 'B-1', from: { name: 'A' }, to: { name: 'B' }, items, discount_percent: 10, tax_rate: 10, paid: 100, output_file: join(d, 'big.pdf') });
  const bd = big.data as { total: number; due: number };
  assert.equal(bd.total, 693);
  assert.equal(bd.due, 593);
  assert.match(big.text, /[23] pages/);
  await assert.rejects(run('business_document', { from: { name: 'A' }, items: [{ description: 'x' }], date: '2026-02-30', output_file: join(d, 'x.pdf') }), /date like/);
  await assert.rejects(run('business_document', { from: { name: 'A' }, items: [{ description: 'x', unit_price: 5 }], discount: 50, output_file: join(d, 'y.pdf') }), /larger than the subtotal/);
});

// ---------------------------------------------------------------- social

test('social_text counts like each platform, splits threads and builds hashtags', async () => {
  assert.equal(xLength('hello https://example.com/a/very/long/path/indeed/yes'), 6 + 23);
  assert.equal(xLength('東京'), 4);
  assert.equal(xLength('ok 👍🏽'), 5);
  const sentences = Array.from({ length: 12 }, (_, i) => `Sentence ${i + 1} says something useful about local tools and privacy.`).join(' ');
  const posts = ((await run('social_text', { op: 'thread', text: sentences })).data as { posts: string[] }).posts;
  assert.ok(posts.length >= 3);
  for (const [i, p] of posts.entries()) {
    assert.ok(xLength(p) <= 280, `post ${i + 1} fits`);
    assert.ok(p.endsWith(`${i + 1}/${posts.length}`));
  }
  assert.equal(posts.join(' ').replace(/ \d+\/\d+/g, ''), sentences);
  const tags = ((await run('social_text', { op: 'hashtags', tags: ['machine learning', 'AI', 'ai', 'open source'] })).data as { hashtags: string[] }).hashtags;
  assert.deepEqual(tags, ['#MachineLearning', '#AI', '#OpenSource']);
  assert.match(await text('social_text', { op: 'count', text: 'x'.repeat(290), platform: 'x' }), /✗ X post: 290 \/ 280.*10 over/);
  assert.equal(smsInfo('Plain text').segments, 1);
  assert.equal(smsInfo('Curly ’ quote').encoding, 'UCS-2 (Unicode)');
  assert.equal(smsInfo('a'.repeat(161)).segments, 2);
});

test('social_image renders presets at the right size and crops profile pictures round', async () => {
  const d = tmp();
  const sharp = await getSharp();
  const og = join(d, 'og.png');
  await run('social_image', { preset: 'og_image', headline: 'Hello world', subheadline: 'Sub', cta: 'Go', output_file: og });
  assert.deepEqual([(await sharp(og).metadata()).width, (await sharp(og).metadata()).height], [1200, 630]);
  const story = join(d, 'story.jpg');
  const r = await text('social_image', { preset: 'instagram_story', headline: 'Big news 🎉', image_file: sample('photo.jpg'), output_file: story });
  assert.match(r, /1080×1920/);
  assert.match(r, /Left out characters the font cannot draw: 🎉/);
  const pfp = join(d, 'pfp.png');
  await run('social_image', { preset: 'profile_picture', photo_file: sample('photo.jpg'), output_file: pfp });
  const { data, info } = await sharp(pfp).raw().toBuffer({ resolveWithObject: true });
  assert.equal(data[3], 0, 'corner is transparent');
  assert.equal(data[((info.height / 2) * info.width + info.width / 2) * 4 + 3], 255, 'centre is opaque');
  await assert.rejects(run('social_image', { preset: 'x_post', headline: '東京の夜景' }), /cannot draw/);
});
