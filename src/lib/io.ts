import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import type { ToolResult } from '../registry.js';

/** Largest text file a tool will read into memory. */
export const MAX_TEXT_BYTES = 25 * 1024 * 1024;
/** Longer results are cut when returned inline; use output_file to get everything. */
export const MAX_INLINE_CHARS = 100_000;

/** Expand a leading ~ and make the path absolute. */
export function expandPath(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return resolve(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(p);
}

/** Resolve a path given to a tool and check that it is an existing regular file. */
export function resolveInputPath(p: string): string {
  const full = expandPath(p);
  if (!existsSync(full)) throw new Error(`File not found: ${full}`);
  if (!statSync(full).isFile()) throw new Error(`Not a file: ${full}`);
  return full;
}

/** Input fields for tools that take text: either inline `text` or a `file` path. */
export const textInput = {
  text: z.string().optional().describe('The input text. Give this or `file`.'),
  file: z.string().optional().describe('Absolute path of a UTF-8 text file to read instead of `text`.'),
};

export function readTextInput(args: { text?: string; file?: string }, label = 'text'): string {
  if (args.text !== undefined && args.file !== undefined) throw new Error(`Give either \`${label}\` or \`file\`, not both.`);
  if (args.text !== undefined) return args.text;
  if (args.file === undefined) throw new Error(`Give \`${label}\` or \`file\`.`);
  const path = resolveInputPath(args.file);
  const size = statSync(path).size;
  if (size > MAX_TEXT_BYTES) throw new Error(`${path} is ${(size / 1e6).toFixed(1)} MB; the limit for text tools is ${MAX_TEXT_BYTES / 1e6} MB.`);
  return readFileSync(path, 'utf8');
}

/** Output fields for tools whose result can be large. */
export const outputFile = {
  output_file: z.string().optional().describe('Write the result to this file instead of returning it inline.'),
  overwrite: z.boolean().default(false).describe('Allow replacing an existing output_file.'),
};

export function writeOutputFile(path: string, content: string | Uint8Array, overwrite: boolean): string {
  const full = expandPath(path);
  if (existsSync(full) && !overwrite) throw new Error(`${full} already exists. Pass overwrite: true to replace it.`);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/**
 * Return a text result inline, or write it to output_file. Very long inline results are cut,
 * with a note telling the agent to use output_file.
 */
export function deliver(result: string, args: { output_file?: string; overwrite?: boolean }, summary?: string): ToolResult {
  if (args.output_file) {
    const path = writeOutputFile(args.output_file, result, args.overwrite ?? false);
    return { text: `${summary ? summary + '\n' : ''}Wrote ${result.length.toLocaleString('en-US')} characters to ${path}`, data: { output_file: path } };
  }
  const body =
    result.length > MAX_INLINE_CHARS
      ? `${result.slice(0, MAX_INLINE_CHARS)}\n\n[Cut at ${MAX_INLINE_CHARS.toLocaleString('en-US')} of ${result.length.toLocaleString('en-US')} characters. Pass output_file to get the full result.]`
      : result;
  return { text: summary ? `${summary}\n\n${body}` : body, data: { result } };
}

/** Format a number for humans: up to `digits` decimals, no trailing zeros, thousands separators. */
export function fmt(n: number, digits = 4): string {
  if (!Number.isFinite(n)) return String(n);
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}
