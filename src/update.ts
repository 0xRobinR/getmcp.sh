import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import semver from 'semver';
import { CLI_PATH, PACKAGE_ROOT, getmcpHome, version } from './lib/paths.js';

/** How this copy of getmcp was installed, which decides how it updates and uninstalls. */
export type InstallKind = 'git' | 'npm' | 'npx' | 'other';

export function installKind(root: string = PACKAGE_ROOT): InstallKind {
  if (/[\\/]_npx[\\/]/.test(root)) return 'npx';
  if (existsSync(join(root, '.git'))) return 'git';
  if (root.split(/[\\/]/).includes('node_modules')) return 'npm';
  return 'other';
}

function run(cmd: string, args: string[], opts: { cwd?: string; quiet?: boolean } = {}) {
  // npm is a .cmd shim on Windows and needs a shell there; all arguments here are fixed strings.
  const shell = process.platform === 'win32' && cmd === 'npm';
  const res = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', shell, stdio: opts.quiet ? 'pipe' : ['ignore', 'pipe', 'pipe'], timeout: 15 * 60_000 });
  if (res.error) throw new Error(`${cmd} could not run: ${res.error.message}`);
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() };
}

/** Newest v* tag of the checkout's origin, by semver. */
export function latestTag(root: string): string | undefined {
  const res = run('git', ['ls-remote', '--tags', '--refs', 'origin', 'v*'], { cwd: root, quiet: true });
  if (!res.ok) throw new Error(`could not list releases: ${res.err || res.out}`);
  const tags = res.out
    .split('\n')
    .map((l) => l.split('refs/tags/')[1]?.trim())
    .filter((t): t is string => Boolean(t && semver.valid(t)));
  return tags.sort(semver.rcompare)[0];
}

export interface UpdateOptions {
  ref?: string;
  check: boolean;
  force: boolean;
  log: (line: string) => void;
}

/** Update a git install to the newest release tag (or `ref`), rebuild, and run the health check. */
export function update(opts: UpdateOptions): { ok: boolean; message: string } {
  const kind = installKind();
  if (kind === 'npm') return { ok: true, message: `getmcp was installed with npm. Update it with: npm install -g getmcp@latest` };
  if (kind === 'npx') return { ok: true, message: 'This is an npx copy; npx fetches the latest getmcp by itself.' };
  if (kind !== 'git') return { ok: false, message: `${PACKAGE_ROOT} is not a git checkout; reinstall getmcp with the installer from https://getmcp.sh.` };

  const root = PACKAGE_ROOT;
  const dirty = run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, quiet: true });
  if (dirty.out) return { ok: false, message: `${root} has local changes; not updating it. Commit or discard them first.` };

  const target = opts.ref ?? latestTag(root);
  if (!target) return { ok: false, message: 'No release tags found on origin. Pass --ref <tag|branch> to pick one.' };
  const current = version();
  if (!opts.ref && !opts.force && semver.valid(target) && !semver.gt(target, current)) {
    return { ok: true, message: `getmcp ${current} is up to date (newest release: ${target}).` };
  }
  if (opts.check) return { ok: true, message: `Update available: ${current} -> ${target}. Run \`getmcp update\` to install it.` };

  opts.log(`updating ${root} from ${current} to ${target}`);
  const fetched = run('git', ['fetch', '--quiet', '--depth', '1', 'origin', target], { cwd: root });
  if (!fetched.ok) return { ok: false, message: `git fetch failed: ${fetched.err}` };
  const previous = run('git', ['rev-parse', 'HEAD'], { cwd: root, quiet: true }).out;
  const checkedOut = run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], { cwd: root });
  if (!checkedOut.ok) return { ok: false, message: `git checkout failed: ${checkedOut.err}` };

  opts.log('installing dependencies and building (this can take a minute)');
  const steps: [string, string[]][] = [
    ['npm', ['ci', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error']],
    ['npm', ['run', '--silent', 'build']],
  ];
  for (const [cmd, args] of steps) {
    const res = run(cmd, args, { cwd: root });
    if (!res.ok) {
      const rollback = previous ? `To go back: cd "${root}" && git checkout ${previous.slice(0, 12)} && npm ci && npm run build` : '';
      return { ok: false, message: `${cmd} ${args[0]} failed: ${(res.err || res.out).split('\n').slice(-5).join('\n')}\n${rollback}` };
    }
  }
  // The new build runs the health check, in a fresh process.
  const doctor = spawnSync(process.execPath, [CLI_PATH, 'doctor'], { stdio: 'inherit' });
  return doctor.status === 0
    ? { ok: true, message: `getmcp updated to ${target}. Agent registrations still point here, so nothing else to do; restart your agents to load the new tools.` }
    : { ok: false, message: `getmcp updated to ${target}, but the health check failed; see above.` };
}

/** True if `dir` looks like a getmcp install root (holds our checkout or launcher), so it is safe to delete. */
export function looksLikeGetmcpHome(dir: string): boolean {
  return existsSync(join(dir, 'getmcp', 'package.json')) || existsSync(join(dir, 'bin', 'getmcp')) || existsSync(join(dir, 'bin', 'getmcp.cmd'));
}

/** Delete the getmcp folder (default ~/.getmcp). Returns a message for the user. */
export function purge(env: NodeJS.ProcessEnv, dryRun: boolean): { ok: boolean; message: string } {
  const home = getmcpHome(env);
  const extra = installKind() === 'npm' ? ' getmcp itself came from npm; remove it with: npm uninstall -g getmcp' : '';
  if (!existsSync(home)) return { ok: true, message: `${home} does not exist; nothing to delete.${extra}` };
  if (!statSync(home).isDirectory() || !looksLikeGetmcpHome(home)) {
    return { ok: false, message: `${home} does not look like a getmcp install (no getmcp checkout or bin/getmcp launcher); not deleting it.` };
  }
  const userHome = resolve(env.HOME || env.USERPROFILE || '/');
  if (resolve(home) === userHome || resolve(home) === resolve(sep)) return { ok: false, message: `Refusing to delete ${home}.` };
  if (dryRun) return { ok: true, message: `Would delete ${home}${relative(home, PACKAGE_ROOT).startsWith('..') ? '' : ' (including this copy of getmcp)'}.${extra}` };
  try {
    const launcher = join(home, 'bin', 'getmcp.cmd');
    if (process.platform === 'win32' && existsSync(launcher) && !home.includes('"')) {
      // cmd.exe re-reads a running .cmd file after node exits, so deleting getmcp.cmd now would end
      // `getmcp uninstall --purge` with "The system cannot find the path specified". Delete everything
      // else now and leave the folder to a separate cmd process that runs once this one is gone.
      for (const entry of readdirSync(home)) if (entry !== 'bin') rmSync(join(home, entry), { recursive: true, force: true, maxRetries: 3 });
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"ping -n 3 127.0.0.1 >nul & rd /s /q "${home}""`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.unref();
    } else {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  } catch (err) {
    return { ok: false, message: `Could not delete ${home}: ${(err as Error).message}. Close programs using it and delete the folder by hand.` };
  }
  return { ok: true, message: `Deleted ${home}. getmcp is gone; remove ${join(home, 'bin')} from your PATH if you added it.${extra}` };
}
