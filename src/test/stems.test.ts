import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { probe } from '../lib/ffmpeg.js';
import {
  OVERLAP_SAMPLES, SEGMENT_SAMPLES, STEM_MODELS, STEM_SAMPLE_RATE,
  chunkPlan, chunkWeights, closeStems, ensureStems, removeStems, stemsStatus,
} from '../lib/stem-engine.js';
import { encodeWav16Stereo, resolveStemPlan } from '../tools/media-stems.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-stems-'));
const run = (name: string, args: Record<string, unknown>) => runTool(findTool(name) as AnyTool, args);

async function withGetmcpHome<T>(home: string, work: () => Promise<T>): Promise<T> {
  const saved = process.env.GETMCP_HOME;
  process.env.GETMCP_HOME = home;
  try {
    return await work();
  } finally {
    closeStems();
    if (saved === undefined) delete process.env.GETMCP_HOME;
    else process.env.GETMCP_HOME = saved;
  }
}

test('stem chunking and overlap-add weights form an exact partition of unity', () => {
  // Short clips (<= 7.8 s) run in a single chunk with weight 1 everywhere.
  for (const total of [1, 44_100, SEGMENT_SAMPLES - 1, SEGMENT_SAMPLES]) {
    const spans = chunkPlan(total);
    assert.equal(spans.length, 1);
    assert.deepEqual(spans[0], { start: 0, end: total, fadeIn: false, fadeOut: false });
    const w = chunkWeights(spans[0]!);
    assert.equal(w.length, total);
    assert.equal(w[0], 1);
    assert.equal(w[total - 1], 1);
  }

  // Multi-chunk clips: verify sum of weights is 1.0 at every sample including edges.
  for (const total of [SEGMENT_SAMPLES + 1, SEGMENT_SAMPLES + OVERLAP_SAMPLES, SEGMENT_SAMPLES * 3 + 12345]) {
    const spans = chunkPlan(total);
    assert.ok(spans.length >= 2);
    const sum = new Float32Array(total);
    for (const span of spans) {
      const w = chunkWeights(span);
      for (let i = 0; i < w.length; i++) sum[span.start + i] = sum[span.start + i]! + w[i]!;
    }
    for (let s = 0; s < total; s++) {
      assert.ok(Math.abs(sum[s]! - 1) < 1e-5, `sample ${s} of ${total}: weight sum ${sum[s]}`);
    }
  }
});

test('encodeWav16Stereo produces valid 44.1 kHz stereo WAV readable by ffmpeg', async () => {
  const n = STEM_SAMPLE_RATE; // 1 second
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = Math.sin((2 * Math.PI * 440 * i) / STEM_SAMPLE_RATE) * 0.5;
    right[i] = Math.sin((2 * Math.PI * 880 * i) / STEM_SAMPLE_RATE) * 1.5; // intentionally > 1 to test clamping
  }
  const wav = encodeWav16Stereo([left, right]);
  assert.equal(wav.length, 44 + n * 4);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');

  const out = join(tmp(), 'test.wav');
  writeFileSync(out, wav);
  const info = await probe(out);
  assert.equal(info.audio?.sampleRate, STEM_SAMPLE_RATE);
  assert.equal(info.audio?.channels, 2);
  assert.ok(Math.abs((info.duration ?? 0) - 1) < 0.05);
});

test('audio_separate validates mode/model/stems, checks overwrite early, and asks before downloading', async () => {
  const d = tmp();
  await withGetmcpHome(join(d, 'home'), async () => {
    // Mode/model validation
    assert.deepEqual(resolveStemPlan({ mode: '2stems', model: 'auto' }).targets, ['vocals', 'instrumental']);
    assert.deepEqual(resolveStemPlan({ mode: '4stems', model: 'auto' }).targets, ['vocals', 'drums', 'bass', 'other']);
    assert.equal(resolveStemPlan({ mode: '2stems', model: 'vocals_best' }).model.id, 'vocals_best');
    assert.throws(() => resolveStemPlan({ mode: '2stems', only: ['drums'], model: 'auto' }), /In 2stems mode/);
    assert.throws(() => resolveStemPlan({ mode: '4stems', model: 'vocals_best' }), /vocals_best model only separates vocals and instrumental/);

    // Consent prompt before downloading
    await assert.rejects(
      ensureStems(STEM_MODELS.htdemucs, { install: false }),
      /one-time download: ONNX Runtime[\s\S]*HT-Demucs v4 model \(166 MB\)[\s\S]*Ask the user[\s\S]*install_engine: true/,
    );
    await assert.rejects(
      run('audio_separate', { file: sample('audio.mp3'), output_dir: d }),
      /one-time download[\s\S]*install_engine: true/,
    );
    await assert.rejects(
      run('audio_separate', { file: sample('audio.mp3'), mode: '2stems', model: 'vocals_best', output_dir: d }),
      /HT-Demucs FT vocals specialist model \(166 MB\)[\s\S]*--model vocals_best/,
    );
    assert.equal(stemsStatus().runtime, false);

    // Existing file check runs before download prompt
    writeFileSync(join(d, 'audio_vocals.wav'), 'existing');
    await assert.rejects(
      run('audio_separate', { file: sample('audio.mp3'), output_dir: d }),
      /already exists\. Pass overwrite: true/,
    );
  });
});

test(
  'audio_separate downloads HT-Demucs ONNX and separates 2-stem and 4-stem audio locally',
  { skip: process.env.GETMCP_TEST_STEMS ? false : 'set GETMCP_TEST_STEMS=1 to download ONNX Runtime and HT-Demucs (~220 MB) and test separation' },
  async () => {
    const d = tmp();
    await withGetmcpHome(join(d, 'home'), async () => {
      const r2 = await run('audio_separate', { file: sample('speech.mp3'), mode: '2stems', output_dir: d, install_engine: true });
      assert.match(r2.text, /Installed ONNX Runtime [\d.]+ and HT-Demucs v4/);
      assert.match(r2.text, /Separated speech\.mp3 .* into 2 stems using htdemucs/);
      const vocals = (r2.data!.stems as Record<string, string>).vocals!;
      const inst = (r2.data!.stems as Record<string, string>).instrumental!;
      assert.ok(existsSync(vocals) && existsSync(inst));
      const [origInfo, vocInfo] = await Promise.all([probe(sample('speech.mp3')), probe(vocals)]);
      assert.ok(Math.abs((vocInfo.duration ?? 0) - (origInfo.duration ?? 0)) < 0.2);

      // 4-stem MP3 output using the already-installed htdemucs model
      const d4 = join(d, 'four');
      const r4 = await run('audio_separate', { file: sample('audio.mp3'), mode: '4stems', format: 'mp3', output_dir: d4 });
      assert.match(r4.text, /into 4 stems using htdemucs/);
      for (const s of ['vocals', 'drums', 'bass', 'other']) {
        assert.ok(existsSync(join(d4, `audio_${s}.mp3`)), `${s}.mp3 written`);
      }

      assert.equal(removeStems(), true);
    });
  },
);
