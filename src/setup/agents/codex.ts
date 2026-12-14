import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { backup, homeDir, readIfExists, which, writeAtomic } from '../fsutil.js';
import { type AgentAdapter, type Registration, SERVER_NAME, type ServerSpec, type SetupOutcome } from '../types.js';

/** Codex reads MCP servers from [mcp_servers.<name>] tables in $CODEX_HOME/config.toml (default ~/.codex). */
export function codexConfigPath(env: NodeJS.ProcessEnv): string {
  const home = env.CODEX_HOME || join(homeDir(env), '.codex');
  return join(home, 'config.toml');
}

/** A TOML string: literal ('...') when possible so Windows backslashes need no escaping. */
export function tomlString(s: string): string {
  if (!/['\n\r]/.test(s)) return `'${s}'`;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

const HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;

function isGetmcpTable(name: string): boolean {
  const norm = name.replace(/\s+/g, '').replace(/"getmcp"|'getmcp'/g, 'getmcp');
  return norm === `mcp_servers.${SERVER_NAME}` || norm.startsWith(`mcp_servers.${SERVER_NAME}.`);
}

/** Remove [mcp_servers.getmcp] and its sub-tables (e.g. [mcp_servers.getmcp.env]) from a TOML document. */
export function removeGetmcpTables(toml: string): { text: string; removed: boolean } {
  const out: string[] = [];
  let skipping = false;
  let removed = false;
  for (const line of toml.split(/\r?\n/)) {
    const m = HEADER.exec(line);
    if (m) {
      skipping = isGetmcpTable(m[1]!);
      if (skipping) removed = true;
    }
    if (!skipping) out.push(line);
  }
  return { text: out.join('\n'), removed };
}

export function getmcpTable(spec: ServerSpec): string {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${tomlString(spec.command)}`,
    `args = [${spec.args.map(tomlString).join(', ')}]`,
  ].join('\n');
}

/** Minimal reader for our own table, enough for `status`. */
export function readGetmcpTable(toml: string): { command?: string; args?: string[] } | undefined {
  let inside = false;
  let found = false;
  const result: { command?: string; args?: string[] } = {};
  const str = (v: string) => {
    const t = v.trim();
    if (t.startsWith("'")) return t.slice(1, t.lastIndexOf("'"));
    if (t.startsWith('"')) return JSON.parse(t.slice(0, t.lastIndexOf('"') + 1)) as string;
    return t;
  };
  for (const line of toml.split(/\r?\n/)) {
    const m = HEADER.exec(line);
    if (m) {
      inside = m[1]!.replace(/\s+/g, '').replace(/"getmcp"|'getmcp'/g, 'getmcp') === `mcp_servers.${SERVER_NAME}`;
      if (inside) found = true;
      continue;
    }
    if (!inside) continue;
    const kv = /^\s*(command|args)\s*=\s*(.+?)\s*$/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'command') result.command = str(kv[2]!);
    else {
      const items = kv[2]!.replace(/^\[|\]$/g, '').match(/'[^']*'|"(?:[^"\\]|\\.)*"/g) ?? [];
      result.args = items.map(str);
    }
  }
  return found ? result : undefined;
}

export const codex: AgentAdapter = {
  id: 'codex',
  name: 'Codex CLI',

  detect(env) {
    return Boolean(which('codex', env)) || existsSync(codexConfigPath(env));
  },

  status(env): Registration {
    const path = codexConfigPath(env);
    const entry = readGetmcpTable(readIfExists(path) ?? '');
    return { registered: Boolean(entry), command: entry?.command, args: entry?.args, location: path };
  },

  install(spec: ServerSpec, env, { dryRun }): SetupOutcome {
    const path = codexConfigPath(env);
    const current = readIfExists(path) ?? '';
    const { text } = removeGetmcpTables(current);
    const body = text.replace(/\s+$/, '');
    const next = (body ? body + '\n\n' : '') + getmcpTable(spec) + '\n';
    if (dryRun) return { agent: this.id, ok: true, changed: false, message: `Would write to ${path}:\n${getmcpTable(spec)}` };
    if (next === current) return { agent: this.id, ok: true, changed: false, message: `getmcp is already registered in ${path}.` };
    const backupPath = backup(path);
    writeAtomic(path, next);
    return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Added [mcp_servers.${SERVER_NAME}] to ${path}.` };
  },

  uninstall(env, { dryRun }): SetupOutcome {
    const path = codexConfigPath(env);
    const current = readIfExists(path);
    const { text, removed } = removeGetmcpTables(current ?? '');
    if (!removed) return { agent: this.id, ok: true, changed: false, message: `getmcp is not registered in ${path}.` };
    if (dryRun) return { agent: this.id, ok: true, changed: false, message: `Would remove [mcp_servers.${SERVER_NAME}] from ${path}` };
    const backupPath = backup(path);
    writeAtomic(path, text.replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n'));
    return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Removed [mcp_servers.${SERVER_NAME}] from ${path}.` };
  },
};
