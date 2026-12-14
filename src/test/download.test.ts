import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findTool } from '../tools/index.js';
import { type AnyTool, runTool } from '../registry.js';
import { sample } from '../lib/paths.js';
import { getSharp } from '../lib/image.js';
import { spawnSync } from 'node:child_process';
import { ffmpegPath, probe } from '../lib/ffmpeg.js';
import { assetFor, explainYtdlpError, forgetYtdlp, installYtdlp, removeYtdlp, ytdlpStatus } from '../lib/ytdlp-engine.js';
import { formatSelector, safeName, stamp } from '../tools/media-download.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-dl-'));
const run = (args: Record<string, unknown>) => runTool(findTool('media_download') as AnyTool, args);

// A stand-in for yt-dlp: answers -J with canned info and "downloads" the bundled sample clip.
const FAKE = String.raw`
import { appendFileSync, copyFileSync, readFileSync } from 'node:fs';
const a = process.argv.slice(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\n');
if (a.includes('--version')) { console.log('2099.01.01'); process.exit(0); }
const url = a[a.indexOf('--') + 1] ?? '';
if (url.includes('bot')) { console.error("ERROR: [youtube] abc: Sign in to confirm you're not a bot"); process.exit(1); }
if (a.includes('-J')) {
  if (url.includes('list')) {
    console.log(JSON.stringify({ _type: 'playlist', id: 'PL1', title: 'Mix', playlist_count: 2, entries: [
      { id: 'a', title: 'First', url: 'https://example.test/a', duration: 2 },
      { id: 'b', title: 'Second', url: 'https://example.test/bot', duration: 2 } ] }));
  } else {
    console.log(JSON.stringify({ id: 'v1', title: 'Test: clip/1?', uploader: 'getmcp', duration: 2.03, upload_date: '20240102',
      license: url.includes('cc') ? 'Creative Commons Attribution license (reuse allowed)' : undefined,
      is_live: url.includes('live'), webpage_url: url, extractor_key: 'Fake',
      formats: [{ vcodec: 'avc1', acodec: 'none', height: 180 }, { vcodec: 'avc1', acodec: 'none', height: 720 }, { vcodec: 'none', acodec: 'mp4a', abr: 129.5 }] }));
  }
  process.exit(0);
}
const outs = a.flatMap((v, i) => (v === '-o' ? [a[i + 1]] : []));
const media = outs.find((o) => !o.startsWith('thumbnail:')).replace('%(ext)s', 'mp4');
copyFileSync(process.env.FAKE_CLIP, media);
if (a.includes('--write-thumbnail')) copyFileSync(process.env.FAKE_COVER, outs.find((o) => o.startsWith('thumbnail:')).slice(10).replace('%(ext)s', 'jpg'));
console.log(media);
`;

async function withFake<T>(work: (dir: string, log: string) => Promise<T>): Promise<T> {
  const dir = tmp();
  const script = join(dir, 'fake-yt-dlp.mjs');
  writeFileSync(script, FAKE);
  const cover = join(dir, 'cover-src.jpg');
  const sharp = await getSharp();
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#3b5bfd' } }).jpeg().toFile(cover);
  const log = join(dir, 'calls.log');
  const saved = { y: process.env.GETMCP_YTDLP, c: process.env.FAKE_CLIP, v: process.env.FAKE_COVER, l: process.env.FAKE_LOG };
  Object.assign(process.env, { GETMCP_YTDLP: script, FAKE_CLIP: sample('clip.mp4'), FAKE_COVER: cover, FAKE_LOG: log });
  forgetYtdlp();
  try {
    return await work(dir, log);
  } finally {
    for (const [k, v] of [['GETMCP_YTDLP', saved.y], ['FAKE_CLIP', saved.c], ['FAKE_COVER', saved.v], ['FAKE_LOG', saved.l]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    forgetYtdlp();
  }
}

test('media_download helpers: names, stamps, format choice, errors, assets', () => {
  assert.equal(safeName('Test: clip/1?'), 'Test clip 1');
  assert.equal(safeName('...'), 'download');
  assert.equal(safeName('CON'), 'download');
  assert.equal(Array.from(safeName('a'.repeat(300))).length, 120);
  assert.equal(stamp(83.5), '1m23.5s');
  assert.equal(stamp(3725), '1h02m05s');
  assert.match(formatSelector('mp4', 720), /^bv\*\[height<=\?720\]\[vcodec\^=avc1\]/);
  assert.doesNotMatch(formatSelector('mp4', 2160), /avc1/);
  assert.equal(formatSelector('mp3', 1080), 'bestaudio[ext=m4a]/bestaudio/best');
  assert.match(explainYtdlpError("ERROR: [youtube] x: Sign in to confirm you're not a bot"), /not a bot\n.*sign-in/);
  assert.match(explainYtdlpError('ERROR: unable to download video data: HTTP Error 403: Forbidden'), /getmcp engine update yt-dlp/);
  assert.equal(assetFor('linux', 'x64', false).asset, 'yt-dlp_linux');
  assert.equal(assetFor('linux', 'arm64', true).asset, 'yt-dlp_musllinux_aarch64');
  assert.equal(assetFor('darwin', 'arm64').asset, 'yt-dlp_macos');
  assert.equal(assetFor('win32', 'x64').asset, 'yt-dlp.exe');
  assert.ok(assetFor('linux', 'arm').unsupported);
});

test('media_download asks before installing yt-dlp', async () => {
  const saved = { y: process.env.GETMCP_YTDLP, h: process.env.GETMCP_HOME };
  Object.assign(process.env, { GETMCP_YTDLP: join(tmp(), 'missing-yt-dlp'), GETMCP_HOME: tmp() });
  forgetYtdlp();
  try {
    await assert.rejects(run({ url: 'https://example.test/v' }), /Ask the user[\s\S]*install_engine: true/);
  } finally {
    for (const [k, v] of [['GETMCP_YTDLP', saved.y], ['GETMCP_HOME', saved.h]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    forgetYtdlp();
  }
});

test('media_download: info, mp4, mp3 with cover art, m4a, clips, playlists, errors', async () => {
  await withFake(async (dir, log) => {
    const out = join(dir, 'out');
    const info = await run({ url: 'https://example.test/cc', op: 'info' });
    assert.match(info.text, /"Test: clip\/1\?" by getmcp, 0:02, uploaded 2024-01-02/);
    assert.match(info.text, /Video: 720p, 180p/);
    assert.match(info.text, /about 130 kbps/);
    assert.match(info.text, /Licence: Creative Commons/);

    const mp4 = await run({ url: 'https://example.test/v', output_dir: out });
    assert.match(mp4.text, /Test clip 1\.mp4: 0:02, 320×180 H\.264, AAC/);
    assert.match(mp4.text, /No licence is listed/);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
    const dl = calls.find((c) => c.includes('--load-info-json'))!;
    assert.ok(dl.includes('--js-runtimes') && dl[dl.indexOf('--js-runtimes') + 1] === `node:${process.execPath}`);
    assert.ok(dl.includes('--ignore-config') && dl.includes('--no-playlist') && dl.includes('4096M'));

    // A second download never replaces the first.
    const again = await run({ url: 'https://example.test/v', output_dir: out });
    assert.match(again.text, /Test clip 1 \(2\)\.mp4/);

    const mp3 = await run({ url: 'https://example.test/v', format: 'mp3', audio_bitrate: 128, output_dir: out });
    const mp3File = join(out, 'Test clip 1.mp3');
    assert.ok(existsSync(mp3File), mp3.text);
    const m = await probe(mp3File);
    assert.equal(m.audio?.codec, 'mp3');
    assert.match(spawnSync(ffmpegPath()!, ['-hide_banner', '-i', mp3File], { encoding: 'utf8' }).stderr, /Video: mjpeg[^\n]*\(attached pic\)/, 'cover art embedded');

    const m4a = await run({ url: 'https://example.test/v', format: 'm4a', cover_art: false, output_file: join(out, 'song') });
    assert.match(m4a.text, /song\.m4a: 0:02, AAC/);

    const clip = await run({ url: 'https://example.test/v', start: '0:01', end: 1.8, output_dir: out });
    assert.match(clip.text, /Test clip 1 \(0m01s-0m01\.8s\)\.mp4: 0:0[01]/);
    const c = await probe(join(out, 'Test clip 1 (0m01s-0m01.8s).mp4'));
    assert.ok(c.duration! > 0.5 && c.duration! < 1.2, `clip is ${c.duration}s`);

    await assert.rejects(run({ url: 'https://example.test/v', start: 5, output_dir: out }), /past the end/);
    await assert.rejects(run({ url: 'https://example.test/live', output_dir: out }), /live stream/);
    await assert.rejects(run({ url: 'https://example.test/bot', output_dir: out }), /not a bot\n.*sign-in/);
    await assert.rejects(run({ url: 'https://example.test/list', playlist: true, start: 1 }), /one video at a time/);

    const listInfo = await run({ url: 'https://example.test/list', op: 'info', playlist: true });
    assert.match(listInfo.text, /Playlist "Mix": 2 items\.\n1\. First \(0:02\)\n2\. Second/);
    const list = await run({ url: 'https://example.test/list', playlist: true, format: 'm4a', output_dir: join(dir, 'pl') });
    assert.match(list.text, /saved 1 of 2/);
    assert.match(list.text, /Failed:\n2\. Second: Sign in to confirm/);
    assert.deepEqual(readdirSync(join(dir, 'pl')), ['Test clip 1.m4a'], 'no temporary folders left behind');
  });
});

test('getmcp engine installer: verifies the checksum and installs yt-dlp', { skip: process.platform === 'win32' && 'needs a POSIX shell script as the fake binary' }, async () => {
  const asset = assetFor().asset;
  if (!asset) return;
  const good = Buffer.from('#!/bin/sh\necho 2099.01.01\n');
  let body = good;
  const server = createServer((req, res) => {
    const u = req.url ?? '';
    if (u === '/latest') { res.writeHead(302, { location: '/tag/2099.01.01' }); return res.end(); }
    if (u === '/download/2099.01.01/SHA2-256SUMS') return res.end(`${createHash('sha256').update(good).digest('hex')}  ${asset}\n0000  other\n`);
    if (u === `/download/2099.01.01/${asset}`) return res.end(body);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const saved = { r: process.env.GETMCP_YTDLP_RELEASES, h: process.env.GETMCP_HOME, y: process.env.GETMCP_YTDLP };
  Object.assign(process.env, { GETMCP_YTDLP_RELEASES: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, GETMCP_HOME: tmp() });
  delete process.env.GETMCP_YTDLP;
  forgetYtdlp();
  try {
    body = Buffer.from('#!/bin/sh\necho tampered\n');
    await assert.rejects(installYtdlp(), /failed its checksum/);
    assert.equal(ytdlpStatus().installed, false);
    body = good;
    assert.equal(await installYtdlp(), '2099.01.01');
    const s = ytdlpStatus();
    assert.equal(s.installed, true);
    assert.equal(s.version, '2099.01.01');
    assert.equal(s.using?.source, 'engine');
    assert.equal(removeYtdlp(), true);
    assert.equal(ytdlpStatus().installed, false);
  } finally {
    server.close();
    for (const [k, v] of [['GETMCP_YTDLP_RELEASES', saved.r], ['GETMCP_HOME', saved.h], ['GETMCP_YTDLP', saved.y]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    forgetYtdlp();
  }
});
