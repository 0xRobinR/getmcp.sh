import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';
import type { Sharp } from 'sharp';
import { defineTool } from '../registry.js';
import { expandPath } from '../lib/io.js';
import { fileSize, getSharp, humanBytes, openImage, outputPathFor, resolveImages, saveFile } from '../lib/image.js';
import { sample } from '../lib/paths.js';
import { ffmpegPath, runFfmpeg, writeVia } from '../lib/ffmpeg.js';

/** Browsers show frames shorter than 20 ms at 100 ms, so getmcp never writes shorter delays. */
const MIN_DELAY = 20;
const MAX_PIXELS = 200_000_000;

interface Frames { frames: Buffer[]; width: number; height: number; delays: number[]; loop: number }

async function loadFrames(file: string): Promise<Frames> {
  const sharp = await getSharp();
  const meta = await sharp(file, { animated: true }).metadata();
  const pages = meta.pages ?? 1;
  const width = meta.width!;
  const height = meta.pageHeight ?? meta.height!;
  if (width * height * pages > MAX_PIXELS) throw new Error(`That animation has ${pages} frames of ${width}×${height}, too many to edit frame by frame. Use op: resize first.`);
  const { data } = await sharp(file, { animated: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const size = width * height * 4;
  const frames = Array.from({ length: pages }, (_, i) => data.subarray(i * size, (i + 1) * size));
  const delays = Array.from({ length: pages }, (_, i) => meta.delay?.[i] ?? 100);
  return { frames, width, height, delays, loop: meta.loop ?? 0 };
}

interface SaveOpts { colors?: number; lossy?: number; quality?: number; effort?: number }

async function encodeAnim(img: Sharp, ext: string, delays: number[], loop: number, o: SaveOpts): Promise<Buffer> {
  if (ext === '.webp') return img.webp({ delay: delays, loop, quality: o.quality ?? 80, effort: o.effort ?? 4 }).toBuffer();
  if (ext === '.gif') return img.gif({ delay: delays, loop, colours: o.colors ?? 256, effort: o.effort ?? 7, interFrameMaxError: o.lossy ?? 0, dither: o.lossy ? 0.6 : 1 }).toBuffer();
  throw new Error(`Animations are saved as .gif or .webp (use op: to_video for MP4), not ${ext}.`);
}

async function saveFrames(f: Frames, ext: string, o: SaveOpts): Promise<Buffer> {
  const sharp = await getSharp();
  const img = sharp(f.frames, { raw: { width: f.width, height: f.height, channels: 4 }, join: { animated: true } });
  return encodeAnim(img, ext, f.delays, f.loop, o);
}

/** Scale delays by 1/speed, merging frames whose delay would drop below MIN_DELAY. */
function retime(frames: Buffer[], delays: number[], speed: number): { frames: Buffer[]; delays: number[]; dropped: number } {
  const outF: Buffer[] = [];
  const outD: number[] = [];
  let carry = 0;
  frames.forEach((fr, i) => {
    const d = delays[i]! / speed + carry;
    if (d >= MIN_DELAY || i === frames.length - 1) {
      outF.push(fr);
      outD.push(Math.max(MIN_DELAY, Math.round(d)));
      carry = 0;
    } else carry = d;
  });
  return { frames: outF, delays: outD, dropped: frames.length - outF.length };
}

const ANIM_EXTS = ['.gif', '.webp'];

const gifTool = defineTool({
  name: 'gif_tool',
  title: 'GIF maker and editor',
  category: 'media',
  description:
    'Make and edit animated GIFs and WebPs: create one from images (frame rate, size, fit, loop, boomerang), get info ' +
    '(frames, delays, duration, loop), split into frames, resize, change speed, reverse, boomerang, optimise (fewer ' +
    'colours, lossy frame differencing), convert between GIF and animated WebP, or convert to MP4 (much smaller). For a ' +
    'GIF from a video clip, use video_extract with what: gif.',
  input: {
    op: z.enum(['create', 'info', 'split', 'resize', 'speed', 'reverse', 'boomerang', 'optimize', 'convert', 'to_video']),
    file: z.string().optional().describe('The animated GIF or WebP to work on (all ops except create).'),
    files: z.array(z.string()).optional().describe('create: the frames, in order (paths or globs; globs are sorted by name).'),
    fps: z.number().min(0.1).max(50).optional().describe('create: frames per second (default 10).'),
    delay_ms: z.number().int().min(20).max(60000).optional().describe('create: milliseconds per frame instead of fps.'),
    width: z.number().int().min(8).max(4000).optional().describe('create/resize: width in pixels (height keeps the aspect ratio unless given).'),
    height: z.number().int().min(8).max(4000).optional(),
    fit: z.enum(['contain', 'cover']).default('contain').describe('create: how frames of other sizes fit: pad (contain) or crop (cover).'),
    background: z.string().default('transparent').describe('create: padding colour for fit: contain.'),
    loop: z.boolean().default(true).describe('Loop forever (false plays once).'),
    boomerang: z.boolean().default(false).describe('create: play forwards then backwards.'),
    speed: z.number().min(0.1).max(10).optional().describe('speed: 2 = twice as fast, 0.5 = half speed.'),
    colors: z.number().int().min(2).max(256).optional().describe('optimize: palette size (fewer = smaller; 64 is often fine).'),
    lossy: z.number().int().min(0).max(32).optional().describe('optimize: allowed difference between frames (0 lossless, 8 good, 32 smallest).'),
    quality: z.number().int().min(1).max(100).optional().describe('WebP output quality (default 80).'),
    output_file: z.string().optional().describe('Where to save. The extension picks GIF or WebP (MP4 for to_video).'),
    output_dir: z.string().optional().describe('split: folder for the frames.'),
    overwrite: z.boolean().default(false),
  },
  example: { op: 'create', files: ['~/Desktop/frames/*.png'], fps: 12, width: 480, fit: 'contain', background: 'transparent', loop: true, boomerang: false, overwrite: false },
  selftest: (dir) => ({ op: 'create', files: [sample('logo.png'), sample('product.png'), sample('qr.png')], fps: 2, width: 120, output_file: `${dir}/a.gif` }),
  async run(args) {
    const sharp = await getSharp();
    if (args.op === 'create') {
      const inputs = await resolveImages({ files: args.files ?? (args.file ? [args.file] : undefined) });
      if (inputs.length < 2) throw new Error('create needs at least two images in `files`.');
      if (inputs.length > 1000) throw new Error('That is more than 1,000 frames; pick fewer.');
      const first = await (await openImage(inputs[0]!)).metadata();
      const w0 = first.autoOrient?.width ?? first.width!;
      const h0 = first.autoOrient?.height ?? first.height!;
      const W = args.width ?? Math.min(w0, 800);
      const H = args.height ?? Math.round((h0 * W) / w0);
      if (W * H * inputs.length > MAX_PIXELS) throw new Error(`${inputs.length} frames at ${W}×${H} is too much. Give a smaller width.`);
      const bg = args.background === 'transparent' ? { r: 0, g: 0, b: 0, alpha: 0 } : args.background;
      const frames: Buffer[] = [];
      for (const p of inputs) frames.push(await (await openImage(p)).resize(W, H, { fit: args.fit, background: bg }).ensureAlpha().raw().toBuffer());
      const delay = Math.max(MIN_DELAY, Math.round(args.delay_ms ?? 1000 / (args.fps ?? 10)));
      let seq = frames;
      if (args.boomerang) seq = [...frames, ...frames.slice(1, -1).reverse()];
      const ext = args.output_file && extname(args.output_file) ? extname(args.output_file).toLowerCase() : '.gif';
      const outPath = args.output_file ? outputPathFor(inputs[0]!, args, { suffix: '', ext, multi: false }) : outputPathFor(inputs[0]!, args, { suffix: 'animation', ext, multi: false });
      const buf = await saveFrames({ frames: seq, width: W, height: H, delays: seq.map(() => delay), loop: args.loop ? 0 : 1 }, ext, { quality: args.quality, colors: args.colors, lossy: args.lossy });
      saveFile(outPath, buf, args.overwrite);
      return {
        text: `Saved ${outPath} (${seq.length} frames at ${+(1000 / delay).toFixed(2)} fps, ${W}×${H}, ${((seq.length * delay) / 1000).toFixed(1)} s${args.loop ? ', looping' : ''}, ${humanBytes(buf.length)}).${buf.length > 8 * 1024 * 1024 ? ' That is large: try a smaller width, op: optimize, or WebP.' : ''}`,
        data: { output_file: outPath, frames: seq.length, width: W, height: H, bytes: buf.length },
      };
    }

    if (!args.file) throw new Error(`${args.op} needs \`file\` (an animated GIF or WebP).`);
    const file = (await resolveImages({ file: args.file }))[0]!;
    const inExt = extname(file).toLowerCase();
    if (!ANIM_EXTS.includes(inExt)) throw new Error(`gif_tool works on .gif and .webp files, not ${inExt}.`);
    const meta = await sharp(file, { animated: true }).metadata();
    const pages = meta.pages ?? 1;
    const W = meta.width!;
    const H = meta.pageHeight ?? meta.height!;
    const delays = Array.from({ length: pages }, (_, i) => meta.delay?.[i] ?? 100);
    const total = delays.reduce((a, b) => a + b, 0);
    const loop = args.loop === false ? 1 : (meta.loop ?? 0);
    const outExt = (fallback: string) => (args.output_file && extname(args.output_file) ? extname(args.output_file).toLowerCase() : fallback);
    const save = async (buf: Buffer, suffix: string, ext: string, what: string) => {
      const outPath = outputPathFor(file, args, { suffix, ext, multi: false });
      saveFile(outPath, buf, args.overwrite);
      return { text: `Saved ${outPath} (${what}, ${humanBytes(buf.length)}; was ${humanBytes(fileSize(file))}).`, data: { output_file: outPath, bytes: buf.length } };
    };

    switch (args.op) {
      case 'info': {
        const uniq = [...new Set(delays)];
        const text = [
          `${basename(file)}: ${pages > 1 ? 'animated' : 'still'} ${inExt.slice(1).toUpperCase()}, ${W}×${H}, ${pages} frame${pages === 1 ? '' : 's'}, ${(total / 1000).toFixed(2)} s, ${humanBytes(fileSize(file))}`,
          pages > 1 ? `Frame delays: ${uniq.length === 1 ? `${uniq[0]} ms each (${+(1000 / uniq[0]!).toFixed(2)} fps)` : `${Math.min(...delays)}–${Math.max(...delays)} ms (average ${Math.round(total / pages)} ms)`}` : undefined,
          pages > 1 ? `Loop: ${meta.loop === 0 || meta.loop === undefined ? 'forever' : meta.loop === 1 ? 'plays once' : `${meta.loop} times`}` : undefined,
          delays.some((d) => d < MIN_DELAY) ? `Some frames are shorter than ${MIN_DELAY} ms; browsers show those at 100 ms, so it plays slower than intended.` : undefined,
        ].filter(Boolean);
        return { text: text.join('\n'), data: { width: W, height: H, frames: pages, duration_ms: total, delays, loop: meta.loop ?? 0, bytes: fileSize(file) } };
      }
      case 'split': {
        const dir = args.output_dir ? expandPath(args.output_dir) : join(dirname(file), `${basename(file, inExt)}-frames`);
        mkdirSync(dir, { recursive: true });
        const stem = basename(file, inExt);
        if (!args.overwrite && readdirSync(dir).some((n) => n.startsWith(`${stem}-`) && n.endsWith('.png'))) throw new Error(`${dir} already has frames from ${stem}. Pick another output_dir or pass overwrite: true.`);
        const pad = String(pages).length < 3 ? 3 : String(pages).length;
        const f = await loadFrames(file);
        for (let i = 0; i < pages; i++) {
          const p = join(dir, `${stem}-${String(i + 1).padStart(pad, '0')}.png`);
          if (existsSync(p) && !args.overwrite) continue;
          saveFile(p, await sharp(f.frames[i]!, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer(), true);
        }
        return { text: `Saved ${pages} frames as PNG to ${dir} (delays: ${[...new Set(delays)].join(', ')} ms).`, data: { dir, frames: pages, delays } };
      }
      case 'resize': {
        if (!args.width && !args.height) throw new Error('resize needs width or height.');
        const ext = outExt(inExt);
        const img = sharp(file, { animated: true }).resize(args.width, args.height, { fit: args.width && args.height ? 'fill' : 'inside' });
        const buf = await encodeAnim(img, ext, delays, loop, { quality: args.quality, colors: args.colors, lossy: args.lossy });
        const m = await sharp(buf, { animated: true }).metadata();
        return save(buf, `${m.width}w`, ext, `resized to ${m.width}×${m.pageHeight ?? m.height}`);
      }
      case 'speed': {
        if (!args.speed) throw new Error('speed needs `speed` (2 = twice as fast).');
        const ext = outExt(inExt);
        const f = await loadFrames(file);
        const r = retime(f.frames, f.delays, args.speed);
        const buf = await saveFrames({ ...f, frames: r.frames, delays: r.delays, loop }, ext, { quality: args.quality });
        const nt = r.delays.reduce((a, b) => a + b, 0);
        return save(buf, `${args.speed}x`, ext, `${args.speed}× speed, ${(nt / 1000).toFixed(2)} s${r.dropped ? `, ${r.dropped} frames merged to keep delays at ${MIN_DELAY} ms or more` : ''}`);
      }
      case 'reverse':
      case 'boomerang': {
        const ext = outExt(inExt);
        const f = await loadFrames(file);
        const idx = f.frames.map((_, i) => i);
        const order = args.op === 'reverse' ? idx.reverse() : [...idx, ...idx.slice(1, -1).reverse()];
        const buf = await saveFrames({ ...f, frames: order.map((i) => f.frames[i]!), delays: order.map((i) => f.delays[i]!), loop }, ext, { quality: args.quality });
        return save(buf, args.op === 'reverse' ? 'reversed' : 'boomerang', ext, `${args.op === 'reverse' ? 'reversed' : 'forwards then backwards'}, ${order.length} frames`);
      }
      case 'optimize': {
        const ext = outExt(inExt);
        const img = sharp(file, { animated: true });
        const buf = await encodeAnim(img, ext, delays, loop, { colors: args.colors ?? 128, lossy: args.lossy ?? 6, effort: 10, quality: args.quality ?? 70 });
        if (buf.length >= fileSize(file) && ext === inExt) return { text: `Optimizing did not make ${basename(file)} smaller (${humanBytes(fileSize(file))}); nothing was saved. Try fewer colors, a higher lossy value, op: resize, or op: to_video.`, data: { saved: false } };
        const pct = Math.round((1 - buf.length / fileSize(file)) * 100);
        return save(buf, 'optimized', ext, `${pct > 0 ? `${pct}% smaller` : `${-pct}% larger`}, ${ext === '.gif' ? `${args.colors ?? 128} colours, lossy ${args.lossy ?? 6}` : `WebP quality ${args.quality ?? 70}`}`);
      }
      case 'convert': {
        const ext = outExt(inExt === '.gif' ? '.webp' : '.gif');
        if (ext === inExt) throw new Error(`The file is already ${ext}. Give output_file with the other extension (.gif or .webp).`);
        const buf = await encodeAnim(sharp(file, { animated: true }), ext, delays, loop, { quality: args.quality, colors: args.colors });
        return save(buf, '', ext, `converted to ${ext === '.webp' ? 'animated WebP' : 'GIF'}, ${pages} frames`);
      }
      case 'to_video': {
        if (!ffmpegPath()) throw new Error('Converting to video needs ffmpeg. Reinstall getmcp or install ffmpeg.');
        const ext = outExt('.mp4');
        if (ext !== '.mp4' && ext !== '.webm') throw new Error('to_video saves .mp4 or .webm.');
        const outPath = outputPathFor(file, args, { suffix: '', ext, multi: false });
        let input = file;
        let tmpGif: string | undefined;
        if (inExt === '.webp') {
          // ffmpeg cannot decode animated WebP; go through a GIF.
          tmpGif = join(dirname(outPath), `.${basename(file, inExt)}.getmcp-tmp-${process.pid}.gif`);
          saveFile(tmpGif, await sharp(file, { animated: true }).gif({ delay: delays, loop: 0 }).toBuffer(), true);
          input = tmpGif;
        }
        const loops = Math.max(1, Math.ceil(5000 / Math.max(total, 1)));
        try {
          await writeVia(outPath, args.overwrite, (tmp) =>
            runFfmpeg(['-y', ...(total < 5000 && args.loop ? ['-stream_loop', String(loops - 1)] : []), '-i', input, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-an', ...(ext === '.webm' ? ['-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0'] : ['-c:v', 'libx264', '-crf', '23', '-preset', 'slow', '-movflags', '+faststart']), tmp]),
          );
        } finally {
          if (tmpGif) (await import('node:fs')).rmSync(tmpGif, { force: true });
        }
        const size = fileSize(outPath);
        const pct = Math.round((1 - size / fileSize(file)) * 100);
        return { text: `Saved ${outPath} (${humanBytes(size)}, ${pct >= 0 ? `${pct}% smaller than` : `${-pct}% larger than`} the ${humanBytes(fileSize(file))} ${inExt.slice(1).toUpperCase()}${total < 5000 && args.loop ? `; looped ${loops}× to make it at least 5 s` : ''}).`, data: { output_file: outPath, bytes: size } };
      }
    }
    throw new Error(`Unknown op ${args.op}.`);
  },
});

export const MEDIA_GIF_TOOLS = [gifTool];
