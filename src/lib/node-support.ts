import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { PACKAGE_ROOT } from './paths.js';

/**
 * Supported Node.js versions: the LTS lines that still get security fixes, each from its latest
 * security release. The single source of truth is `engines.node` in package.json; install.sh and
 * install.ps1 repeat the same minimums and CI checks that they agree.
 */
export function nodeRange(): string {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { engines?: { node?: string } };
  return pkg.engines?.node ?? '>=22';
}

/** The lowest supported version per release line, from the range (e.g. {22: '22.24.0', 24: '24.24.0', 26: '26.15.0'}). */
export function minimumsByLine(range = nodeRange()): Record<number, string> {
  const out: Record<number, string> = {};
  for (const part of range.split('||')) {
    const v = semver.minVersion(part.trim());
    if (v) out[v.major] = v.version;
  }
  return out;
}

export interface NodeCheck {
  ok: boolean;
  /** What to tell the user when not ok. */
  problem?: string;
}

export function checkNode(version = process.versions.node, range = nodeRange()): NodeCheck {
  if (semver.satisfies(version, range)) return { ok: true };
  const major = semver.major(version);
  const mins = minimumsByLine(range);
  const lines = Object.keys(mins).map(Number);
  if (mins[major]) {
    return { ok: false, problem: `Node.js ${version} is missing security fixes; update to ${mins[major]} or newer in the ${major}.x line.` };
  }
  if (major < Math.min(...lines)) return { ok: false, problem: `Node.js ${version} is too old; getmcp needs Node.js ${mins[Math.min(...lines)]} or newer.` };
  return { ok: false, problem: `Node.js ${version} is not a supported release line (it gets no security fixes); use an LTS release: ${lines.map((l) => `${mins[l]}+`).join(', ')}.` };
}
