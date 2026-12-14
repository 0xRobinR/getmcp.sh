import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { type ParseError, applyEdits, format, modify, parse, printParseErrorCode } from 'jsonc-parser';
import JSON5 from 'json5';
import { backup, readIfExists, writeAtomic } from '../fsutil.js';
import { type AgentAdapter, type Registration, SERVER_NAME, type ServerSpec, type SetupOutcome } from '../types.js';

/**
 * Most MCP clients keep servers in a JSON file under one key (`mcpServers`, `servers`, ...).
 * These helpers edit such files in place with jsonc-parser, so comments, key order and the
 * user's formatting survive, and only the `getmcp` entry changes.
 */

export interface JsonEntry {
  command?: string;
  args?: string[];
  [k: string]: unknown;
}

export interface JsonDoc {
  text: string;
  /** Parsed value; undefined when the file is missing or empty. */
  value: unknown;
}

/** Read a JSON/JSONC file. Throws a helpful error if it can't be parsed safely. */
export function readJsonDoc(path: string, opts: { json5?: boolean } = {}): JsonDoc {
  const text = readIfExists(path) ?? '';
  if (!text.trim()) return { text: '', value: undefined };
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length === 0) return { text, value };
  if (opts.json5) {
    try {
      return { text, value: JSON5.parse(text) };
    } catch {
      /* fall through to the error below */
    }
  }
  const e = errors[0]!;
  const line = text.slice(0, e.offset).split('\n').length;
  throw new Error(`${path} is not valid JSON (${printParseErrorCode(e.error)} on line ${line}); refusing to edit it. Fix or move it, then run setup again.`);
}

/** True if `text` parses as JSON with comments (so jsonc-parser can edit it without damage). */
export function isEditableJsonc(text: string): boolean {
  if (!text.trim()) return true;
  const errors: ParseError[] = [];
  parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  return errors.length === 0;
}

export function getAt(value: unknown, path: string[]): unknown {
  let cur = value;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function detectIndent(text: string): { insertSpaces: boolean; tabSize: number } {
  const m = /^([ \t]+)\S/m.exec(text);
  if (!m) return { insertSpaces: true, tabSize: 2 };
  if (m[1]!.startsWith('\t')) return { insertSpaces: false, tabSize: 1 };
  return { insertSpaces: true, tabSize: Math.min(m[1]!.length, 8) };
}

/**
 * Set (or with `value` undefined, delete) the value at `path`, keeping everything else byte for byte:
 * the edit is made unformatted, then only the inserted text is formatted to match the file's indent.
 */
export function setJsonPath(text: string, path: string[], value: unknown): string {
  if (/^\s*(\{\s*\})?\s*$/.test(text)) {
    // New or empty file: write it fresh.
    if (value === undefined) return text;
    const fresh = path.reduceRight<unknown>((acc, key) => ({ [key]: acc }), value);
    return JSON.stringify(fresh, null, 2) + (text.includes('\r\n') ? '\r\n' : '\n');
  }
  const base = text;
  const eol = base.includes('\r\n') ? '\r\n' : '\n';
  const options = { ...detectIndent(text), eol };
  let out = base;
  for (const edit of modify(base, path, value, { getInsertionIndex: (props) => props.length })) {
    out = applyEdits(out, [edit]);
    if (edit.content) out = applyEdits(out, format(out, { offset: edit.offset, length: edit.content.length }, options));
  }
  if (!out.endsWith('\n')) out += eol;
  return out;
}

export interface JsonAgentConfig {
  id: string;
  name: string;
  /** Config file to edit. */
  configPath(env: NodeJS.ProcessEnv): string;
  /** Path of the servers object inside the file, e.g. ['mcpServers']. */
  serversKey: string[];
  /** The value written for the getmcp entry. */
  entry(spec: ServerSpec): JsonEntry;
  detect(env: NodeJS.ProcessEnv): boolean;
  /** Extra sentence for the install message, e.g. "Quit and reopen Claude Desktop." */
  afterInstall?: string;
}

/** An adapter for a client that keeps MCP servers in a JSON (or JSONC) file. */
export function jsonFileAdapter(cfg: JsonAgentConfig): AgentAdapter {
  const keyPath = [...cfg.serversKey, SERVER_NAME];
  const where = (path: string, prep = 'in') => `${keyPath.join('.')} ${prep} ${path}`;
  return {
    id: cfg.id,
    name: cfg.name,
    detect: (env) => cfg.detect(env),

    status(env): Registration {
      const path = cfg.configPath(env);
      const entry = getAt(readJsonDoc(path).value, keyPath) as JsonEntry | undefined;
      return { registered: Boolean(entry), command: entry?.command, args: entry?.args, location: path };
    },

    install(spec, env, { dryRun }): SetupOutcome {
      const path = cfg.configPath(env);
      const doc = readJsonDoc(path);
      if (doc.value !== undefined && (typeof doc.value !== 'object' || doc.value === null || Array.isArray(doc.value))) {
        throw new Error(`${path} does not hold a JSON object; refusing to edit it.`);
      }
      const desired = cfg.entry(spec);
      const current = getAt(doc.value, keyPath);
      if (isDeepStrictEqual(current, desired)) {
        return { agent: cfg.id, ok: true, changed: false, message: `Already registered (${where(path)}).` };
      }
      const verb = current ? 'Updated' : 'Added';
      if (dryRun) return { agent: cfg.id, ok: true, changed: false, message: `Would ${verb === 'Added' ? 'add' : 'update'} ${where(path, verb === 'Added' ? 'to' : 'in')}` };
      const backupPath = backup(path);
      writeAtomic(path, setJsonPath(doc.text, keyPath, desired));
      const after = cfg.afterInstall ? ` ${cfg.afterInstall}` : '';
      return { agent: cfg.id, ok: true, changed: true, backup: backupPath, message: `${verb} ${where(path, verb === 'Added' ? 'to' : 'in')}.${after}` };
    },

    uninstall(env, { dryRun }): SetupOutcome {
      const path = cfg.configPath(env);
      const doc = existsSync(path) ? readJsonDoc(path) : { text: '', value: undefined };
      if (getAt(doc.value, keyPath) === undefined) {
        return { agent: cfg.id, ok: true, changed: false, message: `getmcp is not registered with ${cfg.name}.` };
      }
      if (dryRun) return { agent: cfg.id, ok: true, changed: false, message: `Would remove ${where(path, 'from')}` };
      const backupPath = backup(path);
      writeAtomic(path, setJsonPath(doc.text, keyPath, undefined));
      return { agent: cfg.id, ok: true, changed: true, backup: backupPath, message: `Removed ${where(path, 'from')}.` };
    },
  };
}
