import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import type { PDFDocument, PDFDict, PDFObject } from '@cantoo/pdf-lib';
import { defineTool } from '../registry.js';
import { fileSize, humanBytes, outputPathFor } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { PAPER, fontFileArg, loadPdf, openPdfJs, pageText, pdfIn, pdfLib, pdfOut, readPdfBytes, resolvePdfs, savePdf, unicodeFont } from '../lib/pdf.js';

type Lib = Awaited<ReturnType<typeof pdfLib>>;

/** Name a page size: "A4 portrait", "Letter landscape" or "200 × 300 mm". */
function sizeName(w: number, h: number): string {
  for (const [name, [pw, ph]] of Object.entries(PAPER)) {
    if (Math.abs(w - pw) < 3 && Math.abs(h - ph) < 3) return `${name.length <= 2 ? name.toUpperCase() : name[0]!.toUpperCase() + name.slice(1)} portrait`;
    if (Math.abs(w - ph) < 3 && Math.abs(h - pw) < 3) return `${name.length <= 2 ? name.toUpperCase() : name[0]!.toUpperCase() + name.slice(1)} landscape`;
  }
  return `${Math.round(w / 2.8346)} × ${Math.round(h / 2.8346)} mm`;
}

const PERMS: [number, string][] = [
  [4, 'print'], [2048, 'print in high quality'], [8, 'change content'], [16, 'copy text and images'],
  [32, 'add comments'], [256, 'fill forms'], [512, 'extract for accessibility'], [1024, 'assemble pages'],
];

/** Read the encryption dictionary of a protected file without its password. */
async function encryptionInfo(path: string): Promise<{ text: string; perms: string[]; denied: string[] } | null> {
  const L = await pdfLib();
  const doc = await L.PDFDocument.load(readPdfBytes(path), { ignoreEncryption: true, updateMetadata: false });
  const ref = doc.context.trailerInfo.Encrypt as PDFObject | undefined;
  if (!ref) return null;
  const dict = doc.context.lookup(ref) as PDFDict;
  const num = (k: string) => Number((dict.get(L.PDFName.of(k)) as { asNumber?: () => number } | undefined)?.asNumber?.() ?? NaN);
  const V = num('V'), R = num('R'), P = num('P') | 0, len = num('Length');
  const algo = V === 5 ? 'AES-256' : V === 4 ? (/AESV2/.test(dict.toString()) ? 'AES-128' : 'RC4-128') : V === 2 ? `RC4-${len || 40}` : `RC4-40`;
  const perms = PERMS.filter(([bit]) => (P & bit) !== 0).map(([, n]) => n);
  const denied = PERMS.filter(([bit]) => (P & bit) === 0).map(([, n]) => n);
  return { text: `${algo} (revision ${R})${algo.startsWith('RC4') ? ' — weak, can be cracked; re-protect with pdf_security' : ''}`, perms, denied };
}

// ---------------------------------------------------------------- pdf_inspect

export const pdfInspect = defineTool({
  name: 'pdf_inspect',
  title: 'PDF info, fonts, images, metadata — and strip or set metadata',
  category: 'pdf',
  description:
    'info: page count and sizes, PDF version, title/author/dates, fonts (and whether they are embedded), images, attachments, links, form fields, JavaScript, encryption and permissions, word count, scanned pages without a text layer, and what makes the file big. strip_metadata: remove title, author, dates, producer and XMP. set_metadata: write title, author, subject, keywords.',
  input: {
    ...pdfIn,
    op: z.enum(['info', 'strip_metadata', 'set_metadata']).default('info'),
    title: z.string().optional(), author: z.string().optional(), subject: z.string().optional(),
    keywords: z.array(z.string()).optional(), creator: z.string().optional(),
    ...pdfOut,
  },
  example: { file: '~/Documents/report.pdf', op: 'info', overwrite: false, keep_protection: true },
  selftest: () => ({ file: sample('sample.pdf'), op: 'info' }),
  async run(a) {
    const L = await pdfLib();
    const [path] = await resolvePdfs(a);
    if (!path || (a.files?.length ?? 0) > (a.file ? 0 : 1)) throw new Error('pdf_inspect works on one PDF at a time.');
    if (a.op !== 'info') {
      const doc = await loadPdf(path, a.password);
      if (a.op === 'strip_metadata') {
        const info = doc.context.lookup(doc.context.trailerInfo.Info) as PDFDict | undefined;
        const had = info ? info.keys().map((k) => k.decodeText()) : [];
        if (info) for (const k of info.keys()) info.delete(k);
        const hadXmp = doc.catalog.has(L.PDFName.of('Metadata'));
        doc.catalog.delete(L.PDFName.of('Metadata'));
        for (const p of doc.getPages()) p.node.delete(L.PDFName.of('PieceInfo'));
        const r = await savePdf(doc, outputPathFor(path, a, { suffix: 'clean', ext: '.pdf', multi: false }), a.overwrite);
        return { text: `Removed ${had.length ? had.join(', ') : 'no Info fields'}${hadXmp ? ' and the XMP metadata stream' : ''} → ${r.out} (${humanBytes(r.bytes)})`, data: { output_file: r.out } };
      }
      if (a.title === undefined && a.author === undefined && a.subject === undefined && a.keywords === undefined && a.creator === undefined) throw new Error('set_metadata needs at least one of title, author, subject, keywords, creator.');
      if (a.title !== undefined) doc.setTitle(a.title, { showInWindowTitleBar: true });
      if (a.author !== undefined) doc.setAuthor(a.author);
      if (a.subject !== undefined) doc.setSubject(a.subject);
      if (a.keywords !== undefined) doc.setKeywords(a.keywords);
      if (a.creator !== undefined) doc.setCreator(a.creator);
      doc.setModificationDate(new Date());
      const r = await savePdf(doc, outputPathFor(path, a, { suffix: 'edited', ext: '.pdf', multi: false }), a.overwrite);
      return { text: `Updated metadata → ${r.out}`, data: { output_file: r.out } };
    }

    // ---- info
    const bytes = readPdfBytes(path);
    const version = /%PDF-(\d\.\d)/.exec(bytes.subarray(0, 1024).toString('latin1'))?.[1] ?? '?';
    let doc: PDFDocument;
    let locked = false;
    const enc = await encryptionInfo(path);
    if (enc && !a.password) {
      locked = true;
      doc = await L.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    } else doc = await loadPdf(path, a.password);

    const lines: string[] = [`${basename(path)} — ${humanBytes(fileSize(path))}, PDF ${version}`];
    const pages = doc.getPages();
    const sizes = new Map<string, number>();
    for (const p of pages) {
      const { width, height } = p.getSize();
      const rot = p.getRotation().angle % 180 !== 0;
      const k = sizeName(rot ? height : width, rot ? width : height);
      sizes.set(k, (sizes.get(k) ?? 0) + 1);
    }
    lines.push(`Pages: ${pages.length} (${[...sizes].map(([k, n]) => `${n} × ${k}`).join(', ')})`);
    if (enc) {
      lines.push(`Encryption: ${enc.text}${locked ? ' — needs a password to open; pass password for text and metadata' : ''}`);
      if (enc.denied.length) lines.push(`  Not allowed without the owner password: ${enc.denied.join(', ')}`);
    }
    if (!locked) {
      const meta: [string, string | undefined][] = [
        ['Title', doc.getTitle()], ['Author', doc.getAuthor()], ['Subject', doc.getSubject()], ['Keywords', doc.getKeywords()],
        ['Creator', doc.getCreator()], ['Producer', doc.getProducer()],
        ['Created', doc.getCreationDate()?.toISOString().replace('.000Z', 'Z')], ['Modified', doc.getModificationDate()?.toISOString().replace('.000Z', 'Z')],
      ];
      const shown = meta.filter(([, v]) => v);
      lines.push(shown.length ? shown.map(([k, v]) => `${k}: ${v}`).join('\n') : 'Metadata: none');
      if (doc.catalog.has(L.PDFName.of('Metadata'))) lines.push('XMP metadata: present');
    }

    if (locked) {
      lines.push('Pass password to see fonts, images, text, metadata and the size breakdown (they are encrypted).');
      return { text: lines.join('\n'), data: { pages: pages.length, version, encrypted: true } };
    }

    // Walk every object once: fonts, images, sizes, attachments, JavaScript.
    const fonts = new Map<string, { type: string; embedded: boolean }>();
    let images = 0, imageBytes = 0, fontBytes = 0, contentBytes = 0, otherBytes = 0, js = false;
    const imageSizes: string[] = [];
    const lookupDict = (o: PDFObject | undefined) => (o ? (doc.context.lookup(o) as PDFDict | undefined) : undefined);
    const contentRefs = new Set<string>();
    for (const p of pages) {
      const c = p.node.get(L.PDFName.of('Contents'));
      if (c instanceof L.PDFRef) contentRefs.add(c.toString());
      else if (c instanceof L.PDFArray) for (const x of c.asArray()) contentRefs.add(x.toString());
    }
    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      const dict = obj instanceof L.PDFDict ? obj : obj instanceof L.PDFRawStream || obj instanceof L.PDFStream ? (obj as unknown as { dict: PDFDict }).dict : undefined;
      const len = obj instanceof L.PDFRawStream ? obj.contents.length : 0;
      if (dict) {
        const type = dict.get(L.PDFName.of('Type'))?.toString();
        const sub = dict.get(L.PDFName.of('Subtype'))?.toString();
        if (dict.has(L.PDFName.of('JS')) || dict.get(L.PDFName.of('S'))?.toString() === '/JavaScript') js = true;
        if (type === '/Font' && sub !== '/Type3') {
          const base = (dict.get(L.PDFName.of('BaseFont'))?.toString() ?? '/?').slice(1).replace(/^[A-Z]{6}\+/, '');
          if (sub === '/CIDFontType0' || sub === '/CIDFontType2') continue; // counted through their Type0 parent
          let desc = lookupDict(dict.get(L.PDFName.of('FontDescriptor')));
          if (sub === '/Type0') {
            const kids = doc.context.lookup(dict.get(L.PDFName.of('DescendantFonts'))) as { asArray?: () => PDFObject[] } | undefined;
            const kid = lookupDict(kids?.asArray?.()[0]);
            desc = lookupDict(kid?.get(L.PDFName.of('FontDescriptor')));
          }
          const embedded = !!desc && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => desc!.has(L.PDFName.of(k)));
          fonts.set(base, { type: (sub ?? '/?').slice(1), embedded });
        }
        if (sub === '/Image' && obj instanceof L.PDFRawStream) {
          images++; imageBytes += len;
          const w = dict.get(L.PDFName.of('Width'))?.toString(), h = dict.get(L.PDFName.of('Height'))?.toString();
          if (imageSizes.length < 8) imageSizes.push(`${w}×${h}${dict.get(L.PDFName.of('Filter'))?.toString() === '/DCTDecode' ? ' JPEG' : ''}`);
          continue;
        }
        if (dict.has(L.PDFName.of('Length1')) || dict.has(L.PDFName.of('Length2')) || sub === '/Type1C' || sub === '/CIDFontType0C' || sub === '/OpenType') { fontBytes += len; continue; }
      }
      if (contentRefs.has(ref.toString())) contentBytes += len;
      else otherBytes += len;
    }
    if (fonts.size) {
      const list = [...fonts].sort(([x], [y]) => x.localeCompare(y));
      const notEmb = list.filter(([, f]) => !f.embedded);
      lines.push(`Fonts (${fonts.size}): ${list.slice(0, 15).map(([n, f]) => `${n}${f.embedded ? '' : ' (not embedded)'}`).join(', ')}${list.length > 15 ? ', …' : ''}`);
      const std14 = /^(Helvetica|Times|Courier|Symbol|ZapfDingbats)/;
      if (notEmb.some(([n]) => !std14.test(n))) lines.push('  ⚠ Some fonts are not embedded: text may look different on other computers, and print shops may reject the file.');
    } else lines.push('Fonts: none (no text, or text drawn as shapes)');
    lines.push(images ? `Images: ${images} (${imageSizes.join(', ')}${images > imageSizes.length ? ', …' : ''})` : 'Images: none');

    let annots = 0, links = 0;
    for (const p of pages) {
      const arr = doc.context.lookup(p.node.get(L.PDFName.of('Annots'))) as { asArray?: () => PDFObject[] } | undefined;
      for (const r of arr?.asArray?.() ?? []) { annots++; if (lookupDict(r)?.get(L.PDFName.of('Subtype'))?.toString() === '/Link') links++; }
    }
    if (annots) lines.push(`Annotations: ${annots}${links ? ` (${links} link${links === 1 ? '' : 's'})` : ''}`);
    const attachments = listAttachments(L, doc);
    if (attachments.length) lines.push(`Attachments (${attachments.length}): ${attachments.join(', ')}`);
    let fields = 0;
    try { fields = doc.getForm().getFields().length; } catch { /* no form */ }
    if (fields) lines.push(`Form fields: ${fields} (see pdf_forms)`);
    if (js) lines.push('⚠ Contains JavaScript (can run code when opened in some viewers).');
    const outline = doc.catalog.has(L.PDFName.of('Outlines'));
    if (outline) lines.push('Bookmarks: yes');

    // Text layer.
    if (!locked || a.password) {
      const pdf = await openPdfJs(bytes, a.password, basename(path));
      const limit = Math.min(pdf.numPages, 300);
      let words = 0;
      const noText: number[] = [];
      for (let i = 1; i <= limit; i++) {
        const t = (await pageText(pdf, i)).text;
        const w = t.split(/\s+/).filter(Boolean).length;
        words += w;
        if (w === 0) noText.push(i);
      }
      await pdf.loadingTask.destroy();
      lines.push(`Words: ${words.toLocaleString('en-US')}${limit < pdf.numPages ? ` (first ${limit} pages)` : ''}`);
      if (noText.length === limit) lines.push('⚠ No text layer: this looks like a scan. Text cannot be searched or copied until it is OCRed.');
      else if (noText.length) lines.push(`Pages without text: ${noText.length > 20 ? `${noText.length} pages` : noText.join(', ')} (blank or scanned)`);
    }
    const total = imageBytes + fontBytes + contentBytes + otherBytes || 1;
    const pct = (n: number) => `${Math.round((n / total) * 100)}%`;
    lines.push(`Size breakdown (compressed streams): images ${humanBytes(imageBytes)} (${pct(imageBytes)}), fonts ${humanBytes(fontBytes)} (${pct(fontBytes)}), page content ${humanBytes(contentBytes)} (${pct(contentBytes)}), other ${humanBytes(otherBytes)} (${pct(otherBytes)})`);
    if (imageBytes / total > 0.6 && fileSize(path) > 1024 * 1024) lines.push('Tip: images are most of the size — pdf_compress can shrink them.');
    return { text: lines.join('\n'), data: { pages: pages.length, version, encrypted: !!enc, fonts: Object.fromEntries(fonts), images, fields } };
  },
});

function listAttachments(L: Lib, doc: PDFDocument): string[] {
  const out: string[] = [];
  const names = doc.context.lookup(doc.catalog.get(L.PDFName.of('Names'))) as PDFDict | undefined;
  const ef = names ? (doc.context.lookup(names.get(L.PDFName.of('EmbeddedFiles'))) as PDFDict | undefined) : undefined;
  const walk = (node: PDFDict | undefined, depth = 0) => {
    if (!node || depth > 5) return;
    const arr = doc.context.lookup(node.get(L.PDFName.of('Names'))) as { asArray?: () => PDFObject[] } | undefined;
    const items = arr?.asArray?.() ?? [];
    for (let i = 0; i < items.length; i += 2) {
      const n = items[i] as { decodeText?: () => string };
      out.push(n.decodeText?.() ?? '?');
    }
    const kids = doc.context.lookup(node.get(L.PDFName.of('Kids'))) as { asArray?: () => PDFObject[] } | undefined;
    for (const k of kids?.asArray?.() ?? []) walk(doc.context.lookup(k) as PDFDict, depth + 1);
  };
  walk(ef);
  return out;
}

// ---------------------------------------------------------------- pdf_security

export const pdfSecurity = defineTool({
  name: 'pdf_security',
  title: 'Password-protect, unlock or restrict a PDF',
  category: 'pdf',
  description:
    'protect: require a password to open (AES-256), and optionally limit printing, copying, editing. restrict: no open password, but limit printing/copying/editing (needs an owner password; one is generated if you give none — keep it). unlock: save an unprotected copy (you need the password). change_password: unlock and protect again with new passwords. check: is it protected, with what, and what is allowed. Note: restrictions without an open password are honoured by viewers but are not strong protection.',
  input: {
    ...pdfIn,
    op: z.enum(['protect', 'restrict', 'unlock', 'change_password', 'check']).default('protect'),
    user_password: z.string().min(1).optional().describe('protect / change_password: the password needed to open the file.'),
    owner_password: z.string().min(1).optional().describe('Password for full access (changing restrictions). Generated if not given.'),
    allow_print: z.enum(['high', 'low', 'none']).default('high'),
    allow_copy: z.boolean().default(true),
    allow_edit: z.boolean().default(true),
    allow_comments: z.boolean().default(true),
    allow_forms: z.boolean().default(true),
    ...pdfOut,
  },
  example: { file: '~/Documents/contract.pdf', op: 'protect', user_password: 'choose-a-strong-one', allow_print: 'high', allow_copy: false, allow_edit: false, allow_comments: true, allow_forms: true, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ file: sample('sample.pdf'), op: 'protect', user_password: 'selftest', output_file: `${tmp}/p.pdf` }),
  async run(a) {
    const inputs = await resolvePdfs(a);
    const results: string[] = [];
    let lastOut: string | undefined;
    for (const path of inputs) {
      if (a.op === 'check') {
        const enc = await encryptionInfo(path);
        if (!enc) { results.push(`${basename(path)}: not protected — anyone can open, print, copy and edit it.`); continue; }
        let opensFreely = false;
        try { await (await pdfLib()).PDFDocument.load(readPdfBytes(path), { password: '', updateMetadata: false }); opensFreely = true; } catch { /* needs a password */ }
        results.push(`${basename(path)}: protected with ${enc.text}\n  Open password: ${opensFreely ? 'none (opens freely; restrictions only)' : 'required'}\n  Allowed: ${enc.perms.join(', ') || 'nothing'}${enc.denied.length ? `\n  Not allowed: ${enc.denied.join(', ')}` : ''}`);
        continue;
      }
      const doc = await loadPdf(path, a.password);
      const wasProtected = !!(await encryptionInfo(path));
      if (a.op === 'unlock') {
        if (!wasProtected) { results.push(`${basename(path)} is not protected; nothing to do.`); continue; }
        if (!a.password) throw new Error('unlock needs the password.');
        const r = await savePdf(doc, outputPathFor(path, a, { suffix: 'unlocked', ext: '.pdf', multi: inputs.length > 1 }), a.overwrite, { unprotect: true });
        results.push(`Unlocked ${basename(path)} → ${r.out}`); lastOut = r.out;
        continue;
      }
      if (a.op === 'change_password' && !wasProtected) throw new Error(`${basename(path)} is not protected; use protect.`);
      if ((a.op === 'protect' || a.op === 'change_password') && !a.user_password) throw new Error(`${a.op} needs user_password (the password to open the file).`);
      if (a.op === 'restrict' && a.allow_print === 'high' && a.allow_copy && a.allow_edit && a.allow_comments && a.allow_forms) throw new Error('restrict needs at least one limit, e.g. allow_copy: false or allow_print: "none".');
      const owner = a.owner_password ?? randomBytes(18).toString('base64url');
      doc.encrypt({
        userPassword: a.op === 'restrict' ? '' : a.user_password!,
        ownerPassword: owner,
        permissions: {
          printing: a.allow_print === 'none' ? false : a.allow_print === 'low' ? 'lowResolution' : 'highResolution',
          copying: a.allow_copy, modifying: a.allow_edit, annotating: a.allow_comments, fillingForms: a.allow_forms,
          contentAccessibility: true, documentAssembly: a.allow_edit,
        },
      });
      const r = await savePdf(doc, outputPathFor(path, a, { suffix: 'protected', ext: '.pdf', multi: inputs.length > 1 }), a.overwrite, { keepEncryption: true });
      lastOut = r.out;
      const limits = [a.allow_print === 'none' ? 'no printing' : a.allow_print === 'low' ? 'low-quality printing only' : '', a.allow_copy ? '' : 'no copying', a.allow_edit ? '' : 'no editing', a.allow_comments ? '' : 'no comments', a.allow_forms ? '' : 'no form filling'].filter(Boolean);
      results.push(`${a.op === 'restrict' ? 'Restricted' : a.op === 'change_password' ? 'Changed passwords on' : 'Protected'} ${basename(path)} with AES-256 → ${r.out}${limits.length ? `\n  Limits: ${limits.join(', ')}` : ''}${a.owner_password ? '' : `\n  Owner password (generated — save it to change the limits later): ${owner}`}`);
    }
    return { text: results.join('\n'), data: lastOut ? { output_file: lastOut } : undefined };
  },
});

// ---------------------------------------------------------------- pdf_forms

export const pdfForms = defineTool({
  name: 'pdf_forms',
  title: 'List, fill and flatten PDF form fields',
  category: 'pdf',
  description:
    'list: every fillable field with its type, current value and choices. fill: set values by field name ({"name": "Jane Doe", "agree": true, "country": "India"}); text in any language. flatten: bake the fields into the page so they can no longer be edited (also with fill: flatten true).',
  input: {
    ...pdfIn,
    op: z.enum(['list', 'fill', 'flatten']).default('list'),
    values: z.record(z.string(), z.union([z.string(), z.boolean(), z.number(), z.array(z.string())])).optional().describe('fill: field name → value. Checkboxes take true/false; radio groups and dropdowns take an option.'),
    flatten: z.boolean().default(false).describe('fill: also flatten afterwards.'),
    font_file: fontFileArg,
    ...pdfOut,
  },
  example: { file: '~/Documents/application.pdf', op: 'fill', values: { name: 'Jane Doe', email: 'jane@example.com', agree: true }, flatten: false, overwrite: false, keep_protection: true },
  selftest: (tmp) => ({ file: sample('form.pdf'), op: 'fill', values: { name: 'Zoë Ångström', agree: true, country: 'India', plan: 'pro' }, output_file: `${tmp}/f.pdf` }),
  async run(a) {
    const L = await pdfLib();
    const [path] = await resolvePdfs(a);
    const doc = await loadPdf(path!, a.password);
    const form = doc.getForm();
    const fields = form.getFields();
    if (!fields.length) return { text: `${basename(path!)} has no fillable form fields.${a.op === 'fill' ? ' To write on it anyway, use pdf_stamp (text at a position).' : ''}` };
    const describe = (f: (typeof fields)[number]): string => {
      const n = f.getName();
      if (f instanceof L.PDFTextField) return `${n} — text${f.isMultiline() ? ' (multi-line)' : ''}${f.getMaxLength() ? `, max ${f.getMaxLength()}` : ''}: ${JSON.stringify(f.getText() ?? '')}`;
      if (f instanceof L.PDFCheckBox) return `${n} — checkbox: ${f.isChecked()}`;
      if (f instanceof L.PDFRadioGroup) return `${n} — radio [${f.getOptions().join(' | ')}]: ${f.getSelected() ?? '—'}`;
      if (f instanceof L.PDFDropdown) return `${n} — dropdown [${f.getOptions().join(' | ')}]: ${f.getSelected().join(', ') || '—'}`;
      if (f instanceof L.PDFOptionList) return `${n} — list [${f.getOptions().join(' | ')}]: ${f.getSelected().join(', ') || '—'}`;
      if (f instanceof L.PDFSignature) return `${n} — signature field (use pdf_sign)`;
      if (f instanceof L.PDFButton) return `${n} — button`;
      return `${n} — ${f.constructor.name}`;
    };
    if (a.op === 'list') {
      return { text: `${fields.length} field${fields.length === 1 ? '' : 's'} in ${basename(path!)}:\n${fields.map((f) => `  ${describe(f)}${f.isReadOnly() ? ' (read-only)' : ''}${f.isRequired() ? ' (required)' : ''}`).join('\n')}`, data: { fields: fields.map((f) => f.getName()) } };
    }
    const changed: string[] = [];
    if (a.op === 'fill') {
      if (!a.values || !Object.keys(a.values).length) throw new Error('fill needs values: { "field name": value }. Run op "list" to see the names.');
      const byName = new Map(fields.map((f) => [f.getName(), f]));
      let needsUnicode = false;
      const unicodeText: string[] = [];
      for (const [k, v] of Object.entries(a.values)) {
        const f = byName.get(k) ?? fields.find((x) => x.getName().toLowerCase() === k.toLowerCase());
        if (!f) {
          const near = fields.map((x) => x.getName()).filter((x) => x.toLowerCase().includes(k.toLowerCase()) || k.toLowerCase().includes(x.toLowerCase()) || editDistance(x.toLowerCase(), k.toLowerCase()) <= 2);
          throw new Error(`No field "${k}".${near.length ? ` Did you mean ${near.slice(0, 3).map((x) => `"${x}"`).join(', ')}?` : ''} Fields: ${fields.map((x) => x.getName()).slice(0, 40).join(', ')}`);
        }
        const s = Array.isArray(v) ? v : String(v);
        if (f instanceof L.PDFTextField) { f.setText(String(v)); unicodeText.push(String(v)); if (/[^\x00-\xff]/.test(String(v))) needsUnicode = true; }
        else if (f instanceof L.PDFCheckBox) { const on = v === true || /^(true|yes|on|1|x|✓)$/i.test(String(v)); if (on) f.check(); else f.uncheck(); changed.push(`${f.getName()} = ${on}`); continue; }
        else if (f instanceof L.PDFRadioGroup || f instanceof L.PDFDropdown || f instanceof L.PDFOptionList) {
          const opts = f.getOptions();
          const pick = (one: string) => opts.find((o) => o === one) ?? opts.find((o) => o.toLowerCase() === one.toLowerCase());
          const chosen = (Array.isArray(s) ? s : [s]).map((one) => { const p = pick(one); if (!p) throw new Error(`"${one}" is not an option for ${f.getName()}. Options: ${opts.join(', ')}`); return p; });
          if (f instanceof L.PDFRadioGroup) f.select(chosen[0]!);
          else f.select(chosen.length === 1 ? chosen[0]! : chosen);
          changed.push(`${f.getName()} = ${JSON.stringify(chosen.length === 1 ? chosen[0] : chosen)}`);
          continue;
        } else throw new Error(`Field "${k}" (${f.constructor.name}) cannot be filled with a value.`);
        changed.push(`${f.getName()} = ${JSON.stringify(v)}`);
      }
      if (needsUnicode || a.font_file) form.updateFieldAppearances(await unicodeFont(doc, 'regular', { text: unicodeText.join(''), fontFile: a.font_file }));
    }
    const flatten = a.op === 'flatten' || a.flatten;
    if (flatten) form.flatten();
    const suffix = a.op === 'fill' ? 'filled' : 'flat';
    const r = await savePdf(doc, outputPathFor(path!, a, { suffix, ext: '.pdf', multi: false }), a.overwrite);
    return {
      text: `${a.op === 'fill' ? `Filled ${changed.length} field${changed.length === 1 ? '' : 's'}${flatten ? ' and flattened the form' : ''}` : `Flattened ${fields.length} fields`} → ${r.out} (${humanBytes(r.bytes)})${changed.length ? `\n${changed.map((c) => `  ${c}`).join('\n')}` : ''}`,
      data: { output_file: r.out },
    };
  },
});

function editDistance(x: string, y: string): number {
  const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)] as number[]);
  for (let j = 1; j <= y.length; j++) d[0]![j] = j;
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
  return d[x.length]![y.length]!;
}

export const PDF_CORE_TOOLS = [pdfInspect, pdfSecurity, pdfForms];
