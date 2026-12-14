import { runInNewContext } from 'node:vm';

/** How long a single regex operation may run before it is stopped. */
export const REGEX_TIMEOUT_MS = 2000;

export function buildRegex(pattern: string, flags: string): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`Invalid regular expression: ${(err as Error).message}`);
  }
}

/**
 * Run `fn(re, input, extra)` in an isolated context with a timeout, so a catastrophic pattern
 * (e.g. /(a+)+$/ on a long string) can't hang the server. `fn` must be self-contained: it is
 * serialised with toString() and may not use anything from the surrounding module.
 */
export function runRegex<T, E = unknown>(
  pattern: string,
  flags: string,
  input: string,
  fn: (re: RegExp, input: string, extra: E) => T,
  extra?: E,
): T {
  buildRegex(pattern, flags); // validate with a clear message first
  try {
    const json = runInNewContext(
      `JSON.stringify((${fn.toString()})(new RegExp(pattern, flags), input, extra))`,
      { pattern, flags, input, extra: extra ?? null },
      { timeout: REGEX_TIMEOUT_MS },
    ) as string;
    return JSON.parse(json) as T;
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (/timed out/i.test(msg)) {
      throw new Error(
        `The regular expression took longer than ${REGEX_TIMEOUT_MS / 1000}s and was stopped. It may backtrack catastrophically; simplify it.`,
      );
    }
    throw new Error(msg);
  }
}

export interface RegexMatch {
  match: string;
  index: number;
  groups: (string | null)[];
  named: Record<string, string> | null;
}

function findAllInner(re: RegExp, input: string, limit: number): RegexMatch[] {
  const out: RegexMatch[] = [];
  for (const m of input.matchAll(re)) {
    out.push({
      match: m[0],
      index: m.index ?? 0,
      groups: m.slice(1).map((g) => (g === undefined ? null : g)),
      named: m.groups ? { ...m.groups } : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function findAll(pattern: string, flags: string, input: string, limit = 10_000): RegexMatch[] {
  return runRegex(pattern, flags.includes('g') ? flags : flags + 'g', input, findAllInner, limit);
}

function replaceInner(re: RegExp, input: string, replacement: string): { output: string; count: number } {
  let count = 0;
  const output = input.replace(re, (...args: unknown[]) => {
    count++;
    const last = args[args.length - 1];
    const named = typeof last === 'object' && last !== null ? (last as Record<string, string | undefined>) : undefined;
    const tail = named ? 3 : 2;
    const offset = args[args.length - tail] as number;
    const groups = args.slice(1, args.length - tail) as (string | undefined)[];
    const m = args[0] as string;
    return replacement.replace(/\$(\$|&|`|'|<([^>]*)>|(\d{1,2}))/g, (tok: string, kind: string, name?: string, num?: string) => {
      if (kind === '$') return '$';
      if (kind === '&') return m;
      if (kind === '`') return input.slice(0, offset);
      if (kind === "'") return input.slice(offset + m.length);
      if (name !== undefined) return named ? (named[name] ?? '') : tok;
      let n = Number(num);
      if (n > groups.length && num!.length === 2) {
        n = Number(num![0]);
        return n >= 1 && n <= groups.length ? (groups[n - 1] ?? '') + num![1] : tok;
      }
      return n >= 1 && n <= groups.length ? (groups[n - 1] ?? '') : tok;
    });
  });
  return { output, count };
}

export function replaceAll(pattern: string, flags: string, input: string, replacement: string): { output: string; count: number } {
  return runRegex(pattern, flags, input, replaceInner, replacement);
}

function splitInner(re: RegExp, input: string, limit: number): string[] {
  return input.split(re).slice(0, limit);
}

export function splitBy(pattern: string, flags: string, input: string, limit = 100_000): string[] {
  return runRegex(pattern, flags, input, splitInner, limit);
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}
