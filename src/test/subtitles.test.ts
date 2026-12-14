import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { runFfmpeg, probe } from '../lib/ffmpeg.js';
import { buildCues, parseCues, toSrt, toText, toVtt, visibleLength } from '../lib/captions.js';
import { closeSubtitles, compressionRatio, dropOverlap, ensureSubtitles, removeSubtitles, subtitlesStatus, whisperLanguage, WHISPER_MODELS } from '../lib/subtitle-engine.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-subs-'));
const run = (name: string, args: Record<string, unknown>) => runTool(findTool(name) as AnyTool, args);

async function withGetmcpHome<T>(home: string, work: () => Promise<T>): Promise<T> {
  const saved = process.env.GETMCP_HOME;
  process.env.GETMCP_HOME = home;
  try {
    return await work();
  } finally {
    closeSubtitles();
    if (saved === undefined) delete process.env.GETMCP_HOME;
    else process.env.GETMCP_HOME = saved;
  }
}

test('captions: line breaking, timing, formats and reading SRT/VTT back', () => {
  const cues = buildCues(
    [
      { start: 0.5, end: 6, text: 'And so my fellow Americans, ask not what your country can do for you, ask what you can do for your country.' },
      { start: 6.2, end: 6.4, text: 'Yes.' },
      { start: 10, end: 31, text: 'आर्म्द वर्षास्ने कहा, मेंने अपनी बहन और उनकी डोस्त को खोडया, और रास्ते में हुल्च्यर में दो दिब्यां लोग ते, और लोग उन्पर उचल रहे थे, और उने दखा दे रहे थे.' },
      { start: 32, end: 34, text: '这是一个没有空格的很长的中文句子用来测试自动换行是否正常工作以及字幕是否被正确分割' },
    ],
    { maxChars: 42, maxLines: 2 },
  );
  for (const c of cues) {
    assert.ok(c.lines.length <= 2, `at most two lines: ${c.lines.join(' / ')}`);
    for (const l of c.lines) assert.ok(visibleLength(l) <= 42, `line fits: ${l}`);
    assert.ok(c.end > c.start);
  }
  // A long segment is shared out so no caption stays up too long; a short one gets time to be read.
  const hindi = cues.filter((c) => /[ऀ-ॿ]/.test(c.lines[0]!));
  assert.ok(hindi.length >= 3 && hindi.every((c) => c.end - c.start <= 7.5));
  const yes = cues.find((c) => c.lines[0] === 'Yes.')!;
  assert.ok(yes.end - yes.start >= 0.2 && yes.end <= hindi[0]!.start);
  // Times never overlap.
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i]!.start >= cues[i - 1]!.end - 1e-9);

  const srt = toSrt(cues);
  assert.match(srt, /^1\n00:00:00,500 --> 00:00:0\d,\d{3}\nAnd so my fellow Americans,/);
  const vtt = toVtt(cues);
  assert.match(vtt, /^WEBVTT\n\n00:00:00\.500 --> /);
  for (const back of [parseCues(srt), parseCues(vtt)]) {
    assert.equal(back.length, cues.length);
    assert.deepEqual(back.map((c) => c.lines), cues.map((c) => c.lines));
    assert.ok(Math.abs(back[2]!.start - cues[2]!.start) < 0.001);
  }
  assert.throws(() => parseCues('just some text'), /No subtitles found/);
  assert.equal(toText([{ start: 0, end: 1, text: 'One.' }, { start: 1.2, end: 2, text: 'Two.' }, { start: 6, end: 7, text: 'Three.' }]), 'One. Two.\n\nThree.\n');
  assert.equal(visibleLength('क्षेत्रों'), 4);
  assert.equal(visibleLength('你好'), 4);
});

test('subtitle engine helpers: languages, loops, repeated words', () => {
  assert.equal(whisperLanguage('hi'), 'hi');
  assert.equal(whisperLanguage('Hindi'), 'hi');
  assert.equal(whisperLanguage('tam'), 'ta');
  assert.equal(whisperLanguage('marathi'), 'mr');
  assert.throws(() => whisperLanguage('klingon'), /does not know the language/);
  assert.ok(compressionRatio('the right to '.repeat(40)) > 2.4);
  assert.ok(compressionRatio('And so my fellow Americans, ask not what your country can do for you.') < 2.4);
  assert.equal(dropOverlap('two people and people were pushing them away.', 'and people were pushing them.'), '');
  assert.equal(dropOverlap('I went to the market today', 'to the market today and bought milk'), 'and bought milk');
  assert.equal(dropOverlap('hello there', 'general kenobi'), 'general kenobi');
  assert.equal(WHISPER_MODELS.best.translates, false);
});

test('subtitles asks before downloading, and burns in an existing SRT without the engine', async () => {
  const d = tmp();
  await withGetmcpHome(join(d, 'home'), async () => {
    await assert.rejects(ensureSubtitles([WHISPER_MODELS.balanced], { install: false }), /one-time download: the speech engine[\s\S]*Whisper small model \(252 MB\)[\s\S]*Ask the user[\s\S]*install_engine: true/);
    await assert.rejects(run('subtitles', { file: sample('speech.mp3'), language: 'mr' }), /Whisper large-v3-turbo model \(1\.1 GB\)/);
    assert.equal(subtitlesStatus().runtime, false);

    // Burning in needs no speech engine (Latin text uses the bundled font).
    const srt = join(d, 'fixed.srt');
    writeFileSync(srt, '1\n00:00:00,200 --> 00:00:01,500\nHello from getmcp\n\n2\n00:00:01,600 --> 00:00:02,800\nSecond line,\nwith two lines\n');
    const r = await run('subtitles', { file: sample('clip.mp4'), subtitles_file: srt, output_dir: d });
    assert.match(r.text, /Burned fixed\.srt into the video: .*clip\.mp4 .*2 captions/);
    const out = r.data!.video as string;
    const [a, b] = await Promise.all([probe(sample('clip.mp4')), probe(out)]);
    assert.equal(b.video!.width, a.video!.width);
    assert.ok(Math.abs((b.duration ?? 0) - (a.duration ?? 0)) < 0.3);
    // The caption changes the picture while it is shown, and not after.
    const frame = async (f: string, t: number) => (await runFfmpeg(['-ss', String(t), '-i', f, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { stdout: true })).stdout;
    const diff = (x: Buffer, y: Buffer) => x.reduce((s, v, i) => s + Math.abs(v - y[i]!), 0) / x.length;
    assert.ok(diff(await frame(sample('clip.mp4'), 0.8), await frame(out, 0.8)) > 1, 'caption drawn at 0.8 s');

    // Devanagari needs a font download, asked for first.
    const hi = join(d, 'hi.srt');
    writeFileSync(hi, '1\n00:00:00,000 --> 00:00:01,000\nनमस्ते दुनिया\n');
    await assert.rejects(run('subtitles', { file: sample('clip.mp4'), subtitles_file: hi, output_dir: d, overwrite: true }), /Devanagari text needs a font download: Noto Sans Devanagari[\s\S]*install_engine: true/);
  });
});

test('subtitles transcribes speech, ignores non-speech, and burns in', { skip: process.env.GETMCP_TEST_SUBTITLES ? false : 'set GETMCP_TEST_SUBTITLES=1 to download the speech engine and Whisper small (~350 MB) and test it' }, async () => {
  const d = tmp();
  await withGetmcpHome(join(d, 'home'), async () => {
    const r = await run('subtitles', { file: sample('speech.mp3'), output_dir: d, install_engine: true });
    assert.match(r.text, /Installed transformers\.js [\d.]+ and Whisper small/);
    assert.match(r.text, /English subtitles: .*speech\.srt/);
    assert.match(r.text, /Detected language: English/);
    const cues = parseCues(readFileSync(join(d, 'speech.srt'), 'utf8'));
    assert.match(cues.map((c) => c.lines.join(' ')).join(' '), /fellow Americans, ask not what your country can do for you/i);
    assert.ok(cues[0]!.start < 1 && cues.at(-1)!.end > 9 && cues.at(-1)!.end < 11.5);

    // Non-speech gives no made-up text.
    const tone = await run('subtitles', { file: sample('audio.mp3'), output_dir: d, format: 'txt' });
    assert.match(tone.text, /No speech found/);

    // Video in, JSON and a burned-in copy out.
    const video = join(d, 'talk.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=c=0x223344:s=640x360:r=25', '-i', sample('speech.mp3'), '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
    const v = await run('subtitles', { file: video, format: 'json', language: 'en', burn_in: true });
    const json = JSON.parse(readFileSync(join(d, 'talk.json'), 'utf8'));
    assert.equal(json.language, 'en');
    assert.ok(json.segments.length >= 1 && json.captions.length >= 2);
    assert.ok(existsSync(v.data!.video as string));
    assert.equal(removeSubtitles(), true);
  });
});
