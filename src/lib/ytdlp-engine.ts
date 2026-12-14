// Optional downloader engine for media_download: the yt-dlp standalone executable from its
// GitHub releases, installed into ~/.getmcp/engines/yt-dlp only when the user agrees
// (install_engine: true, or `getmcp engine install yt-dlp`). Nothing here runs at install time.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getmcpHome } from './paths.js';

/** Where releases come from. GETMCP_YTDLP_RELEASES points tests at a local server. */
const releasesBase = () => (process.env.GETMCP_YTDLP_RELEASES?.trim() || 'https://github.com/yt-dlp/yt-dlp/releases').replace(/\/+$/, '');

export const ytdlpDir = () => join(getmcpHome(), 'engines', 'yt-dlp');
const exeName = () => (process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
const enginePath = () => join(ytdlpDir(), exeName());
const metaPath = () => join(ytdlpDir(), 'release.json');

function isMusl(): boolean {
  if (process.platform !== 'linux') return false;
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return !header?.glibcVersionRuntime;
}

/** The release file for this computer, or why there is none (names follow yt-dlp's own updater). */
export function assetFor(platform = process.platform, arch = process.arch, musl = isMusl()): { asset?: string; unsupported?: string } {
  const key = `${platform}-${arch}`;
  const map: Record<string, string> = {
    'linux-x64': musl ? 'yt-dlp_musllinux' : 'yt-dlp_linux',
    'linux-arm64': musl ? 'yt-dlp_musllinux_aarch64' : 'yt-dlp_linux_aarch64',
    'darwin-x64': 'yt-dlp_macos',
    'darwin-arm64': 'yt-dlp_macos',
    'win32-x64': 'yt-dlp.exe',
    'win32-ia32': 'yt-dlp_x86.exe',
    'win32-arm64': 'yt-dlp_arm64.exe',
  };
  return map[key] ? { asset: map[key] } : { unsupported: `yt-dlp publishes no single-file build for ${key}. Install yt-dlp yourself (for example \`pipx install yt-dlp\`) and getmcp will use it from PATH.` };
}

function versionOf(cmd: string[]): string | undefined {
  try {
    const r = spawnSync(cmd[0]!, [...cmd.slice(1), '--version'], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    return r.status === 0 ? r.stdout.trim().split(/\r?\n/)[0] : undefined;
  } catch {
    return undefined;
  }
}

/** A command line for a yt-dlp path. A .js/.mjs path runs with this Node (used by tests). */
const commandFor = (p: string): string[] => (/\.m?js$/i.test(p) ? [process.execPath, p] : [p]);

export interface YtdlpFound { cmd: string[]; source: 'GETMCP_YTDLP' | 'engine' | 'PATH'; version: string }
let found: YtdlpFound | null | undefined;

/** The yt-dlp getmcp uses: GETMCP_YTDLP, else the copy getmcp installed, else one on PATH. */
export function findYtdlp(): YtdlpFound | undefined {
  if (found !== undefined) return found ?? undefined;
  const env = process.env.GETMCP_YTDLP?.trim();
  const tries: [string[], YtdlpFound['source']][] = env ? [[commandFor(env), 'GETMCP_YTDLP']] : [[[enginePath()], 'engine'], [['yt-dlp'], 'PATH']];
  found = null;
  for (const [cmd, source] of tries) {
    if (source === 'engine' && !existsSync(cmd[0]!)) continue;
    const version = versionOf(cmd);
    if (version) { found = { cmd, source, version }; break; }
  }
  return found ?? undefined;
}
export const forgetYtdlp = () => { found = undefined; };

export interface YtdlpStatus { installed: boolean; version?: string; dir: string; using?: YtdlpFound; unsupported?: string }
export function ytdlpStatus(): YtdlpStatus {
  let version: string | undefined;
  try { version = (JSON.parse(readFileSync(metaPath(), 'utf8')) as { version?: string }).version; } catch { /* not installed */ }
  return { installed: existsSync(enginePath()), version, dir: ytdlpDir(), using: findYtdlp(), unsupported: assetFor().unsupported };
}

const proxyHint = 'Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.';

async function get(url: string, what: string, redirect: RequestRedirect = 'follow'): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { redirect, headers: { 'user-agent': 'getmcp' }, signal: AbortSignal.timeout(10 * 60_000) });
  } catch (e) {
    throw new Error(`Could not download ${what}: ${(e as Error).message}. ${proxyHint}`);
  }
  if (redirect === 'follow' && !res.ok) throw new Error(`Could not download ${what}: HTTP ${res.status}.`);
  return res;
}

/** The newest release tag, read from the redirect of /releases/latest. */
async function latestTag(): Promise<string> {
  const res = await get(`${releasesBase()}/latest`, 'the yt-dlp release list', 'manual');
  const loc = res.headers.get('location') ?? (res.ok ? res.url : '');
  const tag = /\/tag\/([^/?#]+)/.exec(loc)?.[1];
  if (!tag) throw new Error(`Could not find the latest yt-dlp release (HTTP ${res.status}). ${proxyHint}`);
  return decodeURIComponent(tag);
}

/** Download, verify against the release's SHA2-256SUMS, and install. Returns the installed version. */
export async function installYtdlp(log: (s: string) => void = () => {}): Promise<string> {
  const { asset, unsupported } = assetFor();
  if (!asset) throw new Error(unsupported);
  const tag = await latestTag();
  const base = `${releasesBase()}/download/${encodeURIComponent(tag)}`;
  const sums = await (await get(`${base}/SHA2-256SUMS`, 'the yt-dlp checksums')).text();
  const expected = sums.split(/\r?\n/).map((l) => l.trim().split(/\s+\*?/)).find((p) => p[1] === asset)?.[0]?.toLowerCase();
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`The yt-dlp ${tag} checksums do not list ${asset}. Nothing was installed.`);
  log(`Downloading yt-dlp ${tag} (${asset})…`);
  const body = Buffer.from(await (await get(`${base}/${asset}`, asset)).arrayBuffer());
  const got = createHash('sha256').update(body).digest('hex');
  if (got !== expected) throw new Error(`${asset} failed its checksum (got ${got.slice(0, 12)}…, expected ${expected.slice(0, 12)}…). Nothing was installed.`);
  const dir = ytdlpDir();
  mkdirSync(dir, { recursive: true });
  const part = `${enginePath()}.part`;
  writeFileSync(part, body);
  if (process.platform !== 'win32') chmodSync(part, 0o755);
  const version = versionOf([part]);
  if (!version) { rmSync(part, { force: true }); throw new Error(`The downloaded yt-dlp (${asset}) did not run on this computer. Nothing was installed.`); }
  rmSync(enginePath(), { force: true });
  renameSync(part, enginePath());
  writeFileSync(metaPath(), JSON.stringify({ version, tag, asset, sha256: got, installed: new Date().toISOString() }, null, 2));
  forgetYtdlp();
  return version;
}

/** Make sure a yt-dlp is available, installing getmcp's copy when allowed. */
export async function ensureYtdlp(o: { install: boolean; log?: (s: string) => void }): Promise<YtdlpFound> {
  const have = findYtdlp();
  if (have) return have;
  const { unsupported } = assetFor();
  if (unsupported) throw new Error(unsupported);
  if (!o.install) {
    throw new Error(
      `Downloading needs yt-dlp, a free open-source downloader (about 35 MB), installed once into ${ytdlpDir()}. ` +
      'Ask the user whether to install it. If they agree, call again with install_engine: true (or they can run `getmcp engine install yt-dlp`).',
    );
  }
  await installYtdlp(o.log);
  const now = findYtdlp();
  if (!now) throw new Error('yt-dlp was installed but does not run. Run `getmcp engine remove yt-dlp` and try again.');
  return now;
}

export function removeYtdlp(): boolean {
  const dir = ytdlpDir();
  forgetYtdlp();
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Longest one yt-dlp run may take (GETMCP_MEDIA_TIMEOUT, seconds; default 1 hour). */
const timeoutMs = () => (Number(process.env.GETMCP_MEDIA_TIMEOUT) > 0 ? Number(process.env.GETMCP_MEDIA_TIMEOUT) * 1000 : 3_600_000);

/** Turn yt-dlp's error output into one helpful message. */
export function explainYtdlpError(stderr: string): string {
  const errs = stderr.split(/\r?\n/).filter((l) => /^ERROR:/.test(l)).map((l) => l.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]+:\s*)?/, ''));
  const msg = (errs.at(-1) ?? stderr.trim().split(/\r?\n/).slice(-3).join(' ')) || 'yt-dlp failed without an error message.';
  const m = msg.toLowerCase();
  let hint = '';
  if (/sign in to confirm|not a bot/.test(m)) hint = 'The site is asking for a sign-in to prove this is not a bot, which getmcp does not do. Try again later or from another network.';
  else if (/private video|members-only|join this channel|sign in to confirm your age|age-restricted|login required|requires authentication/.test(m)) hint = 'This needs a signed-in account. getmcp downloads public media only.';
  else if (/drm/.test(m)) hint = 'This media is DRM-protected and cannot be downloaded.';
  else if (/http error 403|forbidden|unable to extract|nsig|signature|po token/.test(m)) hint = 'Sites change often; updating yt-dlp usually fixes this (`getmcp engine update yt-dlp`, or update the yt-dlp on your PATH).';
  else if (/unsupported url/.test(m)) hint = 'yt-dlp does not recognise this address. Check the link.';
  else if (/file is larger than max-filesize|larger than/.test(m)) hint = 'Raise max_size_mb or pick a lower quality.';
  else if (/getaddrinfo|name or service not known|timed out|network is unreachable|connection refused/.test(m)) hint = 'Check the internet connection.';
  return hint ? `${msg}\n${hint}` : msg;
}

/** Run yt-dlp with an argument list (never through a shell). Resolves with stdout. */
export function runYtdlp(y: YtdlpFound, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(y.cmd[0]!, [...y.cmd.slice(1), ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => { if ((outBytes += d.length) <= 256 * 1024 * 1024) out.push(d); });
    child.stderr!.on('data', (d: Buffer) => { stderr += d.toString('utf8'); if (stderr.length > 200_000) stderr = stderr.slice(-100_000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs());
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Could not start yt-dlp (${y.cmd.join(' ')}): ${e.message}`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') return reject(new Error(`yt-dlp was stopped after ${timeoutMs() / 1000} s. Set GETMCP_MEDIA_TIMEOUT (seconds) to allow longer runs.`));
      if (code !== 0) return reject(new Error(explainYtdlpError(stderr)));
      resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}
