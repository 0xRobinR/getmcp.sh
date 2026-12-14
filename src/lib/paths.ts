import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Root of the installed package (the folder holding package.json). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Absolute path of the built CLI entry point. */
export const CLI_PATH = join(PACKAGE_ROOT, 'dist', 'cli.js');

/** Where install.sh puts getmcp. Override with GETMCP_HOME. */
export function getmcpHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.GETMCP_HOME ? resolve(env.GETMCP_HOME) : join(homedir(), '.getmcp');
}

let cachedVersion: string | undefined;
export function version(): string {
  if (!cachedVersion) {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string };
    cachedVersion = pkg.version;
  }
  return cachedVersion;
}

export const REPO_URL = 'https://github.com/0xRobinR/getmcp.sh';
export const SITE_URL = 'https://getmcp.sh';

/** A bundled sample image (data/samples), used by self-tests. */
export function sample(name: string): string {
  return join(PACKAGE_ROOT, 'data', 'samples', name);
}
