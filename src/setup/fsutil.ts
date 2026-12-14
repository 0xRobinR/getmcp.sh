import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
}

/** Copy `file` to `file.getmcp-backup-<timestamp>` if it exists. Returns the backup path. */
export function backup(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let target = `${file}.getmcp-backup-${stamp()}`;
  for (let i = 1; existsSync(target); i++) target = `${file}.getmcp-backup-${stamp()}-${i}`;
  copyFileSync(file, target);
  return target;
}

/** Write a file atomically (temp file + rename), keeping the original file mode. */
export function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.getmcp-tmp-${process.pid}`;
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o600;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, file);
}

export function readIfExists(file: string): string | undefined {
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** Find an executable on PATH, like `which`. */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, cmd + ext);
      try {
        if (statSync(full).isFile()) return full;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** The user's home folder, taken from env first so tests and installers can sandbox it. */
export function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME || env.USERPROFILE || homedir();
}

/**
 * The per-user application data folder: ~/Library/Application Support (macOS), %APPDATA% (Windows),
 * $XDG_CONFIG_HOME or ~/.config (Linux and others).
 */
export function appDataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const home = homeDir(env);
  if (platform === 'darwin') return join(home, 'Library', 'Application Support');
  if (platform === 'win32') return env.APPDATA || join(home, 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || join(home, '.config');
}

/**
 * Run another program's CLI without a shell. Windows .cmd/.bat shims can only run through cmd.exe,
 * so for those we use a shell, but only when every argument is safe to pass through it; otherwise
 * this returns undefined and the caller falls back to editing the config file.
 */
export function runCli(bin: string, args: string[], env: NodeJS.ProcessEnv): SpawnSyncReturns<string> | undefined {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    if (![bin, ...args].every((a) => !/["%^&|<>!\r\n]/.test(a))) return undefined;
    const q = (a: string) => (/[\s()]/.test(a) ? `"${a}"` : a);
    return spawnSync([bin, ...args].map(q).join(' '), { env, encoding: 'utf8', timeout: 60_000, shell: true });
  }
  return spawnSync(bin, args, { env, encoding: 'utf8', timeout: 60_000 });
}
