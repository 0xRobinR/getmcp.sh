import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { getSharp } from '../lib/image.js';
import { clock, ffmpegPath, parseTime, probe, probeWithoutFfprobe } from '../lib/ffmpeg.js';
import { crc32, safeEntryName } from '../lib/archive.js';

async function run(name: string, args: Record<string, unknown>) {
  const tool = findTool(name);
  assert.ok(tool, `tool ${name} exists`);
  return runTool(tool as AnyTool, args);
}
const text = async (name: string, args: Record<string, unknown>) => (await run(name, args)).text;
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p5-'));
const ff = { skip: ffmpegPath() ? false : 'ffmpeg not available' };

// ---------------------------------------------------------------- helpers

test('time parsing and clock formatting', () => {
  assert.equal(parseTime('1:23'), 83);
  assert.equal(parseTime('01:02:03.5'), 3723.5);
  assert.equal(parseTime('1m30s'), 90);
  assert.equal(parseTime('50%', 10), 5);
  assert.equal(parseTime('-5', 60), 55);
  assert.throws(() => parseTime('soon'), /not a time/);
  assert.equal(clock(83.5), '1:23.5');
  assert.equal(clock(3725, 0), '1:02:05');
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(safeEntryName('../x'), undefined);
  assert.equal(safeEntryName('/etc/passwd'), undefined);
  assert.equal(safeEntryName('C:\\win\\x'), undefined);
  assert.equal(safeEntryName('a/./b//c.txt'), 'a/b/c.txt');
});

// ---------------------------------------------------------------- media

test('media_inspect reads the sample clip, with and without ffprobe', ff, async () => {
  const r = await run('media_inspect', { file: sample('clip.mp4'), loudness: true });
  assert.match(r.text, /MP4 video, 0:02/);
  assert.match(r.text, /H\.264.*320×180, 24 fps/);
  assert.match(r.text, /AAC.*44\.1 kHz, mono/);
  assert.match(r.text, /Loudness: -\d+(\.\d)? LUFS/);
  // The fallback parser for machines without ffprobe must agree with ffprobe.
  for (const f of [sample('audio.mp3'), sample('clip.mp4')]) {
    const a = await probeWithoutFfprobe(f);
    const b = await probe(f);
    assert.equal(a.audio?.codec, b.audio?.codec);
    assert.equal(a.audio?.channels, b.audio?.channels);
    assert.equal(a.audio?.sampleRate, b.audio?.sampleRate);
    assert.equal(a.video?.width, b.video?.width);
    assert.ok(Math.abs((a.duration ?? 0) - (b.duration ?? 0)) < 0.05);
    assert.equal(a.tags.title, b.tags.title);
  }
});

test('video_edit trims, crops, fits, adds text and joins; video_extract makes frames, GIFs and audio', ff, async () => {
  const dir = tmp();
  const a = await run('video_edit', { file: sample('clip.mp4'), output_file: join(dir, 'sq.mp4'), start: 0.5, crop: '1:1', width: 120, text: 'Hi', speed: 2 });
  assert.match(a.text, /120×120/);
  const sq = await probe(join(dir, 'sq.mp4'));
  assert.ok(Math.abs((sq.duration ?? 0) - 0.75) < 0.2, `duration ${sq.duration}`);
  await run('video_edit', { file: sample('clip.mp4'), output_file: join(dir, 'reel.mp4'), width: 180, height: 320, fit: 'blur', mute: true });
  const reel = await probe(join(dir, 'reel.mp4'));
  assert.equal(reel.video?.width, 180);
  assert.equal(reel.video?.height, 320);
  assert.equal(reel.audio, undefined);
  const joined = await run('video_edit', { files: [sample('clip.mp4'), join(dir, 'reel.mp4')], join: true, output_file: join(dir, 'j.mp4') });
  assert.match(joined.text, /Joined 2 clips.*0:04/);
  await assert.rejects(run('video_edit', { file: sample('clip.mp4'), output_file: join(dir, 'x.mp4'), target_size_mb: 0.01 }), /too small/);
  await assert.rejects(run('video_edit', { file: sample('clip.mp4'), start: 1, end: 0.5 }), /must be after/);
  await assert.rejects(run('video_edit', { file: sample('audio.mp3') }), /no video stream/);
  // Never overwrites the input or an existing output.
  await assert.rejects(run('video_edit', { file: sample('clip.mp4'), output_file: join(dir, 'sq.mp4') }), /already exists/);

  const gif = await run('video_extract', { file: sample('clip.mp4'), what: 'gif', width: 160, output_dir: dir });
  const meta = await (await getSharp())(gif.data!.output_file as string, { animated: true }).metadata();
  assert.equal(meta.width, 160);
  assert.ok((meta.pages ?? 1) > 10);
  const frames = await run('video_extract', { file: sample('clip.mp4'), what: 'frames', count: 4, output_dir: join(dir, 'f') });
  assert.equal(readdirSync(join(dir, 'f')).length, 4, frames.text);
  const audio = await run('video_extract', { file: sample('clip.mp4'), what: 'audio', output_dir: dir });
  assert.match(audio.text, /copied without re-encoding/);
  const sheet = await run('video_extract', { file: sample('clip.mp4'), what: 'contact_sheet', count: 4, columns: 2, output_dir: dir });
  assert.match(sheet.data!.output_file as string, /contact-sheet\.jpg$/);
});

test('audio_edit normalizes, removes silence, tags and joins; audio_visualize and audio_generate', ff, async () => {
  const dir = tmp();
  const r = await run('audio_edit', { file: sample('audio.mp3'), output_file: join(dir, 'n.m4a'), normalize: true, target_lufs: -16, remove_silence: 'all', max_pause: 0.3, tags: { title: 'Episode 1' } });
  const info = await probe(join(dir, 'n.m4a'));
  assert.equal(info.audio?.codec, 'aac');
  assert.equal(info.tags.title, 'Episode 1');
  assert.ok(Math.abs((info.duration ?? 9) - 2.3) < 0.2, `pause shortened to 0.3 s: ${info.duration} (${r.text})`);
  const loud = await text('media_inspect', { file: join(dir, 'n.m4a'), loudness: true });
  const lufs = Number(/Loudness: (-[\d.]+) LUFS/.exec(loud)![1]);
  assert.ok(Math.abs(lufs + 16) < 1.5, `loudness ${lufs}`);
  const j = await run('audio_edit', { files: [sample('audio.mp3'), sample('audio.mp3')], join: true, crossfade: 0.5, output_file: join(dir, 'j.mp3') });
  const jd = (await probe(join(dir, 'j.mp3'))).duration!;
  assert.ok(Math.abs(jd - (3.1 * 2 - 0.5)) < 0.3, `${jd} ${j.text}`);
  const tagOnly = await run('audio_edit', { file: sample('audio.mp3'), output_file: join(dir, 't.mp3'), tags: { artist: 'Someone' } });
  assert.match(tagOnly.text, /Tags: artist/);

  const w = await run('audio_visualize', { file: sample('audio.mp3'), style: 'bars', width: 300, height: 80, background: 'transparent', output_file: join(dir, 'w.png') });
  const wm = await (await getSharp())(w.data!.output_file as string).metadata();
  assert.equal(wm.width, 300);
  assert.equal(wm.hasAlpha, true);
  await run('audio_visualize', { file: sample('clip.mp4'), type: 'spectrogram', width: 400, height: 200, output_file: join(dir, 's.png') });
  assert.ok(statSync(join(dir, 's.png')).size > 1000);

  const mp3 = await run('audio_generate', { type: 'sweep', duration: 1, output_file: join(dir, 'sweep.mp3') });
  assert.match(mp3.text, /log sweep 20–20000 Hz/);
  assert.equal((await probe(join(dir, 'sweep.mp3'))).audio?.codec, 'mp3');
});

test('audio_generate writes exact WAV files without ffmpeg', async () => {
  const dir = tmp();
  await run('audio_generate', { type: 'tone', frequency: 'A4', duration: 0.5, sample_rate: 8000, output_file: join(dir, 't.wav') });
  const b = readFileSync(join(dir, 't.wav'));
  assert.equal(b.toString('latin1', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(24), 8000);
  assert.equal(b.length, 44 + 4000 * 2);
  // A4 at 8 kHz: one cycle every 18.18 samples, so the zero crossings are 440 per second.
  let crossings = 0;
  for (let i = 1; i < 4000; i++) if (b.readInt16LE(44 + (i - 1) * 2) < 0 && b.readInt16LE(44 + i * 2) >= 0) crossings++;
  assert.ok(Math.abs(crossings - 220) <= 2, `crossings ${crossings}`);
  const bin = await run('audio_generate', { type: 'binaural', duration: 0.2, output_file: join(dir, 'b.wav') });
  assert.match(bin.text, /stereo/);
  await assert.rejects(run('audio_generate', { type: 'dtmf', digits: '--' }), /No dialable digits/);
  await assert.rejects(run('audio_generate', { type: 'tone', frequency: 'H9' }), /not a note/);
});

test('gif_tool creates, inspects, retimes, reverses and converts animations', async () => {
  const dir = tmp();
  const made = await run('gif_tool', { op: 'create', files: [sample('logo.png'), sample('product.png'), sample('photo.jpg')], fps: 4, width: 100, boomerang: true, output_file: join(dir, 'a.gif') });
  assert.match(made.text, /4 frames at 4 fps, 100×100/);
  const info = (await run('gif_tool', { op: 'info', file: join(dir, 'a.gif') })).data as { frames: number; delays: number[]; loop: number };
  assert.equal(info.frames, 4);
  assert.deepEqual(info.delays, [250, 250, 250, 250]);
  await run('gif_tool', { op: 'create', files: [sample('logo.png'), sample('product.png'), sample('photo.jpg'), sample('qr.png')], fps: 20, width: 60, output_file: join(dir, 'f20.gif') });
  const fast = await run('gif_tool', { op: 'speed', file: join(dir, 'f20.gif'), speed: 5, output_file: join(dir, 'fast.gif') });
  assert.match(fast.text, /merged to keep delays at 20 ms/);
  const fi = (await run('gif_tool', { op: 'info', file: join(dir, 'fast.gif') })).data as { delays: number[] };
  assert.ok(fi.delays.every((d) => d >= 20));
  await run('gif_tool', { op: 'convert', file: join(dir, 'a.gif') });
  assert.ok(existsSync(join(dir, 'a.webp')));
  await run('gif_tool', { op: 'split', file: join(dir, 'a.webp'), output_dir: join(dir, 'frames') });
  assert.equal(readdirSync(join(dir, 'frames')).length, 4);
  await assert.rejects(run('gif_tool', { op: 'create', files: [sample('logo.png')] }), /at least two/);
});

// ---------------------------------------------------------------- files

/** A minimal zip writer for hostile test archives. */
function zipOf(entries: { name: string; data: Buffer; mode?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const comp = deflateRawSync(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(e.data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(e.data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, comp);
    central.push(ch, name);
    off += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('archive round-trips zip and tar.gz, and extraction is safe', async () => {
  const dir = tmp();
  const src = join(dir, 'proj');
  mkdirSync(join(src, 'sub', 'deep'), { recursive: true });
  copyFileSync(sample('photo.jpg'), join(src, 'photo.jpg'));
  writeFileSync(join(src, 'sub', 'naïve.txt'), 'hello wörld\n'.repeat(1000));
  writeFileSync(join(src, 'sub', 'deep', `${'n'.repeat(130)}.txt`), 'long name');
  writeFileSync(join(src, '.DS_Store'), 'junk');
  mkdirSync(join(src, 'node_modules'));
  writeFileSync(join(src, 'node_modules', 'x.js'), 'x');
  for (const ext of ['zip', 'tar.gz']) {
    const out = join(dir, `p.${ext}`);
    const c = await run('archive', { op: 'create', paths: [src], output_file: out, exclude: ['node_modules'] });
    assert.match(c.text, /3 file\(s\)/);
    assert.match(await text('archive', { op: 'test', file: out }), /is OK: all 3 file/);
    const x = join(dir, `x-${ext}`);
    await run('archive', { op: 'extract', file: out, output_dir: x });
    assert.equal(readFileSync(join(x, 'proj', 'sub', 'naïve.txt'), 'utf8'), 'hello wörld\n'.repeat(1000));
    assert.ok(existsSync(join(x, 'proj', 'sub', 'deep', `${'n'.repeat(130)}.txt`)));
    assert.ok(!existsSync(join(x, 'proj', '.DS_Store')));
    assert.ok(!existsSync(join(x, 'proj', 'node_modules')));
    await assert.rejects(run('archive', { op: 'extract', file: out, output_dir: x }), /already exist/);
  }
  // Hostile zip: path traversal, absolute paths and a symlink entry are skipped.
  const evil = join(dir, 'evil.zip');
  writeFileSync(evil, zipOf([
    { name: 'ok.txt', data: Buffer.from('fine') },
    { name: '../escape.txt', data: Buffer.from('bad') },
    { name: '/abs.txt', data: Buffer.from('bad') },
    { name: 'link', data: Buffer.from('/etc/passwd'), mode: 0o120777 },
  ]));
  const listed = await text('archive', { op: 'list', file: evil });
  assert.match(listed, /2 entries have paths that would escape/);
  const out = join(dir, 'safe');
  const r = await run('archive', { op: 'extract', file: evil, output_dir: out });
  assert.match(r.text, /Extracted 1 file.*Skipped 2 entries with unsafe paths.*Skipped 1 link/);
  assert.ok(!existsSync(join(dir, 'escape.txt')));
  assert.deepEqual(readdirSync(out), ['ok.txt']);
  // Corrupt data is caught by the CRC check.
  const bad = Buffer.from(zipOf([{ name: 'a.txt', data: Buffer.from('a'.repeat(5000)) }]));
  bad.writeUInt32LE(0xdeadbeef, 14);
  bad.writeUInt32LE(0xdeadbeef, bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16);
  writeFileSync(join(dir, 'bad.zip'), bad);
  assert.match(await text('archive', { op: 'test', file: join(dir, 'bad.zip') }), /CRC check failed/);
  writeFileSync(join(dir, 'x.7z'), 'x');
  await assert.rejects(run('archive', { op: 'list', file: join(dir, 'x.7z') }), /7-Zip archives are not supported/);
});

test('file_inspect spots disguised files, line endings and folder sizes', async () => {
  const dir = tmp();
  copyFileSync(sample('photo.jpg'), join(dir, 'report.pdf'));
  writeFileSync(join(dir, 'invoice.pdf'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]));
  writeFileSync(join(dir, 'crlf.txt'), 'a\r\nb\r\nc\n');
  assert.match(await text('file_inspect', { path: join(dir, 'report.pdf') }), /extension says \.pdf, but the content is JPG/);
  assert.match(await text('file_inspect', { path: join(dir, 'invoice.pdf') }), /Executable program \(Windows\)/);
  assert.match(await text('file_inspect', { path: join(dir, 'crlf.txt') }), /3 lines, line endings mixed/);
  const folder = await run('file_inspect', { path: dir });
  assert.match(folder.text, /3 files in 0 folders/);
  assert.match(await text('file_inspect', { path: sample('sample.pdf'), op: 'hexdump', length: 16 }), /25 50 44 46.*\|%PDF/);
  if (process.platform !== 'win32') {
    symlinkSync('nowhere.txt', join(dir, 'broken'));
    assert.match(await text('file_inspect', { path: join(dir, 'broken') }), /broken/);
  }
});

test('file_compare compares files and folders and finds duplicates', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(dir, 'b.txt'), 'one\n2\nthree\nfour\n');
  writeFileSync(join(dir, 'c.txt'), 'one\r\ntwo\r\nthree\r\n');
  assert.match(await text('file_compare', { a: join(dir, 'a.txt'), b: join(dir, 'b.txt') }), /2 line\(s\) added, 1 removed/);
  assert.match(await text('file_compare', { a: join(dir, 'a.txt'), b: join(dir, 'c.txt') }), /only in line endings/);
  mkdirSync(join(dir, 'd1'));
  mkdirSync(join(dir, 'd2'));
  copyFileSync(sample('photo.jpg'), join(dir, 'd1', 'p.jpg'));
  copyFileSync(sample('photo.jpg'), join(dir, 'd2', 'p.jpg'));
  copyFileSync(sample('photo.jpg'), join(dir, 'd2', 'copy.jpg'));
  copyFileSync(sample('logo.png'), join(dir, 'd1', 'only.png'));
  const f = (await run('file_compare', { op: 'folders', a: join(dir, 'd1'), b: join(dir, 'd2') })).data as { added: string[]; removed: string[]; same: number };
  assert.deepEqual(f.added, ['copy.jpg']);
  assert.deepEqual(f.removed, ['only.png']);
  assert.equal(f.same, 1);
  const d = (await run('file_compare', { op: 'duplicates', paths: [join(dir, 'd1'), join(dir, 'd2')] })).data as { groups: { files: string[] }[]; wasted_bytes: number };
  assert.equal(d.groups.length, 1);
  assert.equal(d.groups[0]!.files.length, 3);
  assert.equal(d.wasted_bytes, statSync(sample('photo.jpg')).size * 2);
});

test('batch_rename previews, applies safely, refuses collisions and undoes', async () => {
  const dir = tmp();
  for (const n of ['IMG 0002.JPG', 'IMG 0001.JPG', 'Holiday Photo.png']) copyFileSync(sample('photo.jpg'), join(dir, n));
  const preview = await run('batch_rename', { folder: dir, template: 'trip-{n:2}{ext}', lowercase_ext: true });
  assert.match(preview.text, /Preview: 3 of 3/);
  assert.match(preview.text, /IMG 0001\.JPG {2}→ {2}trip-02\.jpg/);
  assert.ok(existsSync(join(dir, 'IMG 0001.JPG')), 'preview changes nothing');
  const clash = await run('batch_rename', { folder: dir, template: 'same{ext}' });
  assert.match(clash.text, /Cannot rename/);
  const done = await run('batch_rename', { folder: dir, case: 'kebab', lowercase_ext: true, apply: true });
  const visible = () => readdirSync(dir).filter((n) => !n.startsWith('.')).sort();
  assert.deepEqual(visible(), ['holiday-photo.png', 'img-0001.jpg', 'img-0002.jpg']);
  const undoFile = (done.data as { undo_file: string }).undo_file;
  assert.match(await text('batch_rename', { undo_file: undoFile, apply: true }), /Undone: 3 file/);
  assert.deepEqual(visible(), ['Holiday Photo.png', 'IMG 0001.JPG', 'IMG 0002.JPG']);
  // Swapping two names works through temporary names.
  const a1 = readFileSync(join(dir, 'IMG 0001.JPG'));
  writeFileSync(join(dir, 'IMG 0001.JPG'), Buffer.concat([a1, Buffer.from('first')]));
  const swap = await run('batch_rename', { files: [join(dir, 'IMG 0001.JPG'), join(dir, 'IMG 0002.JPG')], template: 'IMG {n:4}{ext}', sort: 'size', apply: true });
  assert.match(swap.text, /Renamed 2 file/);
  assert.ok(readFileSync(join(dir, 'IMG 0002.JPG')).subarray(-5).equals(Buffer.from('first')), 'the larger file is now second');
});
