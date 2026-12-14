// Regenerates the small sample images in data/samples, used by `getmcp doctor` self-tests and the tests.
// Run: node scripts/make-samples.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import QRCode from 'qrcode';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';

const dir = new URL('../data/samples/', import.meta.url);
mkdirSync(dir, { recursive: true });

const photo = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400">
  <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2b5876"/><stop offset="1" stop-color="#f6c28b"/></linearGradient></defs>
  <rect width="640" height="400" fill="url(#sky)"/>
  <circle cx="470" cy="150" r="55" fill="#ffd56b"/>
  <path d="M0 300 Q160 200 320 290 T640 270 V400 H0 Z" fill="#3c6e47"/>
  <path d="M0 340 Q200 280 400 340 T640 330 V400 H0 Z" fill="#244a2f"/>
  <rect x="90" y="250" width="14" height="60" fill="#5b3a29"/><circle cx="97" cy="235" r="32" fill="#2f5d3a"/>
</svg>`;
await sharp(Buffer.from(photo)).jpeg({ quality: 85 }).withExif({
  IFD0: { Make: 'getmcp', Model: 'Sample Camera', Artist: 'getmcp samples', Copyright: 'CC0', DateTime: '2026:12:09 10:30:00' },
  IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '48/1 51/1 2964/100', GPSLongitudeRef: 'E', GPSLongitude: '2/1 17/1 4020/100' },
}).toFile(new URL('photo.jpg', dir).pathname);

const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">
  <rect x="16" y="16" width="224" height="224" rx="52" fill="#4f46e5"/>
  <circle cx="128" cy="128" r="64" fill="none" stroke="#fff" stroke-width="22"/>
  <rect x="128" y="117" width="62" height="22" fill="#fff"/>
</svg>`;
await sharp(Buffer.from(logo)).png().toFile(new URL('logo.png', dir).pathname);

const product = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300">
  <rect width="400" height="300" fill="#ffffff"/>
  <ellipse cx="200" cy="250" rx="110" ry="14" fill="#e6e6e6"/>
  <rect x="140" y="70" width="120" height="175" rx="18" fill="#e4572e"/>
  <rect x="170" y="45" width="60" height="30" rx="8" fill="#29335c"/>
  <rect x="155" y="120" width="90" height="50" rx="6" fill="#f3a712"/>
</svg>`;
await sharp(Buffer.from(product)).png().toFile(new URL('product.png', dir).pathname);

writeFileSync(new URL('qr.png', dir), await QRCode.toBuffer('https://getmcp.sh', { width: 240, margin: 2 }));
// sample.pdf: three pages of text (with an email and phone to redact), an embedded photo, metadata.
{
  const doc = await PDFDocument.create();
  doc.setTitle('getmcp sample report');
  doc.setAuthor('getmcp samples');
  doc.setSubject('Fixture for getmcp PDF tools');
  doc.setKeywords(['getmcp', 'sample']);
  doc.setCreationDate(new Date('2026-12-09T10:30:00Z'));
  doc.setModificationDate(new Date('2026-12-09T10:30:00Z'));
  doc.setProducer('getmcp make-samples');
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const jpg = await doc.embedJpg(readFileSync(new URL('photo.jpg', dir)));
  const pages = [
    ['Quarterly report', ['Revenue grew 12% this quarter.', 'Contact: jane.doe@example.com or +1 415 555 0132.', 'The photo below shows the new office.']],
    ['Details', ['Customers: 1,284 (up from 1,150).', 'Card on file: 4111 1111 1111 1111.', 'Next review: 15 January 2027.']],
    ['Summary', ['getmcp tools turn routine PDF work into one sentence.', 'This page is intentionally short.']],
  ];
  pages.forEach(([title, lines], i) => {
    const p = doc.addPage([595.28, 841.89]);
    p.drawText(title, { x: 56, y: 770, size: 24, font: bold, color: rgb(0.1, 0.1, 0.1) });
    lines.forEach((l, j) => p.drawText(l, { x: 56, y: 730 - j * 22, size: 12, font: regular, color: rgb(0.15, 0.15, 0.15) }));
    if (i === 0) p.drawImage(jpg, { x: 56, y: 380, width: 320, height: 200 });
  });
  writeFileSync(new URL('sample.pdf', dir), await doc.save({ useObjectStreams: true }));
}

// form.pdf: a fillable form (text, checkbox, dropdown, radio).
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([595.28, 841.89]);
  const form = doc.getForm();
  p.drawText('Membership form', { x: 56, y: 770, size: 22, font });
  const label = (t, y) => p.drawText(t, { x: 56, y, size: 12, font });
  label('Full name', 720); form.createTextField('name').addToPage(p, { x: 160, y: 712, width: 300, height: 22 });
  label('Email', 680); form.createTextField('email').addToPage(p, { x: 160, y: 672, width: 300, height: 22 });
  label('Country', 640); const dd = form.createDropdown('country'); dd.addOptions(['India', 'United States', 'Germany', 'Japan']); dd.addToPage(p, { x: 160, y: 632, width: 200, height: 22 });
  label('Plan', 600); const rg = form.createRadioGroup('plan');
  rg.addOptionToPage('free', p, { x: 160, y: 596, width: 14, height: 14 }); p.drawText('Free', { x: 180, y: 598, size: 11, font });
  rg.addOptionToPage('pro', p, { x: 230, y: 596, width: 14, height: 14 }); p.drawText('Pro', { x: 250, y: 598, size: 11, font });
  label('I agree to the terms', 560); form.createCheckBox('agree').addToPage(p, { x: 200, y: 556, width: 14, height: 14 });
  writeFileSync(new URL('form.pdf', dir), await doc.save());
}
console.log('samples written');
