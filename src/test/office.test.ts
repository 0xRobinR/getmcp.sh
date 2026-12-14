import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { getSharp } from '../lib/image.js';
import { fillXml } from '../tools/office-word.js';
import { closeOcr, ensureOcr, ocrStatus, removeOcr } from '../lib/ocr-engine.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-office-'));
const run = (name: string, args: Record<string, unknown>) => runTool(findTool(name) as AnyTool, args);
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;

async function unzip(file: string): Promise<Record<string, string>> {
  const { unzipSync } = await import('fflate');
  const files = unzipSync(readFileSync(file));
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextDecoder().decode(v)]));
}

async function withGetmcpHome<T>(home: string, work: () => Promise<T>): Promise<T> {
  const saved = process.env.GETMCP_HOME;
  process.env.GETMCP_HOME = home;
  try {
    return await work();
  } finally {
    closeOcr();
    if (saved === undefined) delete process.env.GETMCP_HOME;
    else process.env.GETMCP_HOME = saved;
  }
}

// ---------------------------------------------------------------- word

test('fillXml joins placeholders split across runs, keeps paragraphs apart, escapes values', () => {
  const xml = '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Dear {{na</w:t></w:r><w:proofErr/><w:r><w:t>me}}, from {{</w:t></w:r><w:r><w:t xml:space="preserve"> city }}</w:t></w:r></w:p><w:p><w:r><w:t>{{a</w:t></w:r></w:p><w:p><w:r><w:t>b}} {{note}}</w:t></w:r></w:p>';
  const r = fillXml(xml, (k) => ({ name: 'Asha & Co <Ltd>', city: 'Pune', note: 'line 1\nline 2' } as Record<string, string>)[k]);
  assert.deepEqual([...r.used].sort(), ['city', 'name', 'note']);
  assert.ok(r.xml.includes('<w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Dear Asha &amp; Co &lt;Ltd&gt;</w:t>'), 'value lands in the first run, bold kept, escaped');
  assert.ok(r.xml.includes('from Pune</w:t>'));
  assert.ok(r.xml.includes('{{a</w:t>') && r.xml.includes('b}} '), 'a placeholder never spans paragraphs');
  assert.ok(r.xml.includes('line 1</w:t><w:br/><w:t xml:space="preserve">line 2'));
  assert.equal(fillXml('<w:p><w:r><w:t>none</w:t></w:r></w:p>', () => 'x').xml, '<w:p><w:r><w:t>none</w:t></w:r></w:p>');
});

test('word_document: create from Markdown, info, read back, fill and mail merge', async () => {
  const d = tmp();
  const md = [
    '# Offer of Employment', '', 'Dear **{{na**me}},', '', 'Role: *{{role}}* in {{ city }}. ₹ and नमस्ते.', '',
    '## Terms', '', '1. One', '2. Two', '   - nested', '', '| Item | Amount |', '|:--|--:|', '| Base | 9,00,000 |', '', '> Sign by {{deadline}}.', '', '- [x] Done', '',
  ].join('\n');
  const docx = join(d, 'offer.docx');
  assert.match(await text('word_document', { op: 'create', text: md, output_file: docx, header: 'Acme' }), /Saved .*offer\.docx/);
  const parts = await unzip(docx);
  assert.match(parts['word/document.xml']!, /Offer of Employment/);
  assert.match(parts['word/header1.xml'] ?? Object.entries(parts).find(([k]) => /header/.test(k))?.[1] ?? '', /Acme/);
  assert.ok(Object.keys(parts).some((k) => /footer/.test(k)), 'page-number footer');

  const info = await run('word_document', { op: 'info', file: docx });
  assert.deepEqual(info.data!.placeholders, ['name', 'role', 'city', 'deadline']);
  assert.match(info.text, /Headings:\n {2}Offer of Employment\n {4}Terms/);
  assert.equal(info.data!.tables, 1);

  const read = await text('word_document', { op: 'read', file: docx });
  assert.match(read, /^# Offer of Employment/);
  assert.match(read, /\| \*\*Item\*\* \| \*\*Amount\*\* \|\n\| --- \| --- \|\n\| Base \| 9,00,000 \|/);
  assert.match(read, /नमस्ते/);
  assert.match(await text('word_document', { op: 'read', file: docx, to: 'text' }), /Dear \{\{name\}\}/);

  const one = join(d, 'asha.docx');
  const filled = await text('word_document', { op: 'fill', file: docx, data: { name: 'Asha Rao', role: 'Analyst', city: 'Pune' }, output_file: one });
  assert.match(filled, /filled \{\{name\}\}, \{\{role\}\}, \{\{city\}\}/);
  assert.match(filled, /Not filled \(no value given\): \{\{deadline\}\}/);
  const xml = (await unzip(one))['word/document.xml']!;
  assert.match(xml, /<w:b\/>(?:(?!<\/w:r>).)*Asha Rao/s, 'the name keeps the bold of its run');
  assert.match(await text('word_document', { op: 'read', file: one, to: 'text' }), /Dear Asha Rao,[\s\S]*Role: Analyst in Pune/);

  const csv = join(d, 'people.csv');
  writeFileSync(csv, 'name,role,city\nAsha Rao,Analyst,Pune\nRavi K,Lead & QA,Chennai\nAsha Rao,Designer,Mumbai\n');
  const merged = await run('word_document', { op: 'fill', file: docx, data_file: csv, data: { deadline: '20 Dec' }, name_template: '{{name}} - offer', output_dir: join(d, 'm') });
  assert.deepEqual(readdirSync(join(d, 'm')).sort(), ['Asha Rao - offer (3).docx', 'Asha Rao - offer.docx', 'Ravi K - offer.docx']);
  assert.match(merged.text, /Made 3 documents/);
  assert.match(await text('word_document', { op: 'read', file: join(d, 'm', 'Ravi K - offer.docx'), to: 'text' }), /Role: Lead & QA in Chennai[\s\S]*Sign by 20 Dec/);

  await assert.rejects(text('word_document', { op: 'fill', file: docx, data: { nope: 1 } }), /No placeholders were filled\. The template's placeholders: \{\{name\}\}/);
  writeFileSync(join(d, 'old.doc'), 'x');
  await assert.rejects(text('word_document', { op: 'info', file: join(d, 'old.doc') }), /old binary \.doc format/);
});

// ---------------------------------------------------------------- excel

test('excel: create with formats and totals, guards formulas, keeps codes as text, exports', async () => {
  const d = tmp();
  const csv = join(d, 'sales.csv');
  writeFileSync(csv, 'Date,Region,Amount,Pin,Note\n2026-11-01,North,125000.5,011001,=1+1\n2026-11-02,South,98000,600001,@SUM(A1)\n2026-11-03,North,2350000,110003,"a, b"\n');
  const xlsx = join(d, 'sales.xlsx');
  assert.match(await text('excel', { op: 'create', file: csv, output_file: xlsx, formats: { Amount: 'inr' }, totals: ['Amount'] }), /"sales" 3 rows/);

  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsx);
  const ws = wb.worksheets[0]!;
  assert.equal(ws.getRow(1).font?.bold, true);
  assert.equal(ws.views[0]?.state, 'frozen');
  assert.equal((ws.views[0] as { ySplit?: number }).ySplit, 1);
  assert.ok(ws.autoFilter);
  assert.ok(ws.getCell('A2').value instanceof Date, 'ISO dates become dates');
  assert.equal(ws.getCell('C2').value, 125000.5);
  assert.match(ws.getColumn(3).numFmt!, /₹/);
  assert.equal(ws.getCell('D2').value, '011001', 'codes with a leading zero stay text');
  assert.equal(ws.getCell('D3').value, '600001', 'the whole code column is text');
  assert.equal(ws.getCell('E2').value, '=1+1', 'text starting with = is not a formula');
  assert.deepEqual(ws.getCell('C5').value, { formula: 'SUBTOTAL(109,C2:C4)', result: 2573000.5 });

  const withF = join(d, 'f.xlsx');
  await text('excel', { op: 'create', rows: [{ a: 2, b: 3, c: '=A2*B2' }], output_file: withF, formulas: true });
  const wf = new ExcelJS.Workbook();
  await wf.xlsx.readFile(withF);
  assert.deepEqual(wf.worksheets[0]!.getCell('C2').value, { formula: 'A2*B2' });

  const info = await text('excel', { op: 'info', file: xlsx });
  assert.match(info, /- sales: 5 rows × 5 columns, 1 formulas\n {2}Header: Date \| Region \| Amount \| Pin \| Note/);
  const csvOut = await text('excel', { op: 'to_csv', file: xlsx });
  assert.match(csvOut, /^Date,Region,Amount,Pin,Note\n2026-11-01,North,125000\.5,011001,=1\+1\n/);
  assert.match(csvOut, /"a, b"/);
  assert.match(csvOut, /Total,,2573000\.5,,$/);
  const json = JSON.parse(await text('excel', { op: 'to_json', file: xlsx })) as Record<string, unknown>[];
  assert.equal(json.length, 3, 'the totals row is not data');
  assert.deepEqual(json[0], { Date: '2026-11-01', Region: 'North', Amount: 125000.5, Pin: '011001', Note: '=1+1' });
});

test('excel: split into sheets or files, merge as sheets or stacked', async () => {
  const d = tmp();
  const src = join(d, 'sales.xlsx');
  await text('excel', { op: 'create', rows: [{ Region: 'North', Amount: 1 }, { Region: 'South', Amount: 2 }, { Region: 'North', Amount: 3 }, { Region: '', Amount: 4 }], output_file: src, totals: ['Amount'] });
  const split = await run('excel', { op: 'split', file: src, by: 'region' });
  assert.deepEqual(split.data!.groups, { North: 2, South: 1, '(blank)': 1 });
  assert.ok(existsSync(join(d, 'sales-by-region.xlsx')));
  const files = await run('excel', { op: 'split', file: src, by: 'Region', mode: 'files', output_dir: join(d, 'parts') });
  assert.deepEqual(readdirSync(join(d, 'parts')).sort(), ['(blank).xlsx', 'North.xlsx', 'South.xlsx']);
  assert.match(files.text, /into 3 files/);

  const csv = join(d, 'west.csv');
  writeFileSync(csv, 'Region,Amount\nWest,5\n');
  const stacked = await run('excel', { op: 'merge', files: [join(d, 'parts', 'North.xlsx'), join(d, 'parts', 'South.xlsx'), csv], mode: 'stack', output_file: join(d, 'all.xlsx') });
  assert.equal(stacked.data!.rows, 4);
  const rows = JSON.parse(await text('excel', { op: 'to_json', file: join(d, 'all.xlsx') })) as Record<string, unknown>[];
  assert.deepEqual(rows.map((r) => [r.Source, r.Region, r.Amount]), [['North.xlsx', 'North', 1], ['North.xlsx', 'North', 3], ['South.xlsx', 'South', 2], ['west.csv', 'West', 5]]);
  const sheets = await run('excel', { op: 'merge', files: [join(d, 'parts', 'North.xlsx'), csv], output_file: join(d, 'sheets.xlsx') });
  assert.deepEqual(sheets.data!.sheets, ['North North', 'west']);
  await assert.rejects(text('excel', { op: 'split', file: src, by: 'Nope' }), /No column "Nope"\. Columns: Region, Amount/);
});

// ---------------------------------------------------------------- ocr

test('ocr asks before downloading its engine', async () => {
  await withGetmcpHome(tmp(), async () => {
    await assert.rejects(ensureOcr(['eng', 'hin'], { install: false }), /OCR needs a one-time download: the Tesseract OCR engine \(about 45 MB\) and English, Hindi language data[\s\S]*Ask the user[\s\S]*install_engine: true/);
    await assert.rejects(ensureOcr(['english'], { install: false }), /not a Tesseract language code/);
    assert.deepEqual(ocrStatus().languages, []);
  });
});

test('ocr reads an image, makes a scanned PDF searchable, and lists words', { skip: process.env.GETMCP_TEST_OCR ? false : 'set GETMCP_TEST_OCR=1 to download the OCR engine (~50 MB) and test it' }, async () => {
  const d = tmp();
  const sharp = await getSharp();
  const lines = ['TAX INVOICE No. 2041', 'Bill to: Asha Traders, Pune', 'Total due: Rs 8,850.00', 'Contact: billing@example.com'];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1654" height="1100"><rect width="100%" height="100%" fill="#f4f1ea"/>${lines.map((l, i) => `<text x="140" y="${220 + i * 110}" font-size="54" font-family="DejaVu Serif" fill="#222">${l}</text>`).join('')}</svg>`;
  const img = join(d, 'scan.jpg');
  await sharp(Buffer.from(svg)).withMetadata({ density: 200 }).jpeg({ quality: 80 }).toFile(img);
  await withGetmcpHome(join(d, 'home'), async () => {
    const t = await text('ocr', { file: img, languages: ['eng'], install_engine: true });
    assert.match(t, /Installed tesseract\.js [\d.]+, English/);
    for (const l of lines) assert.ok(t.includes(l), `read "${l}"`);

    const pdf = join(d, 'scan.pdf');
    await text('pdf_from', { files: [img], output_file: pdf });
    await text('pdf_pages', { file: pdf, op: 'rotate', angle: 90, output_file: join(d, 'rot.pdf') });
    for (const f of ['scan', 'rot']) {
      assert.match(await text('ocr', { file: join(d, `${f}.pdf`), op: 'searchable_pdf' }), /text layer added to 1 page/);
      const back = await text('pdf_to', { file: join(d, `${f}-searchable.pdf`), to: 'text' });
      assert.match(back, /Asha Traders[\s\S]*billing@example\.com/);
    }
    assert.match(await text('ocr', { file: join(d, 'scan-searchable.pdf'), op: 'searchable_pdf' }), /already has text/);
    const redacted = await text('pdf_redact', { file: join(d, 'scan-searchable.pdf'), types: ['emails'] });
    assert.match(redacted, /Redacted 1 item/);

    const words = await run('ocr', { file: img, op: 'words', layout: 'sparse' });
    assert.ok((words.data!.words as number) >= 15);
    assert.equal(removeOcr(), true);
  });
});
