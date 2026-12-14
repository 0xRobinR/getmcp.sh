import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { backup, homeDir, readIfExists, runCli, which, writeAtomic } from '../fsutil.js';
import { type AgentAdapter, type Registration, SERVER_NAME, type ServerSpec, type SetupOutcome } from '../types.js';

/** User-scope MCP servers live in the top-level `mcpServers` of ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json). */
export function claudeConfigPath(env: NodeJS.ProcessEnv): string {
  const base = env.CLAUDE_CONFIG_DIR || homeDir(env);
  return join(base, '.claude.json');
}

interface ClaudeJson {
  mcpServers?: Record<string, { type?: string; command?: string; args?: string[]; env?: Record<string, string> }>;
  [k: string]: unknown;
}

function readConfig(path: string): ClaudeJson {
  const raw = readIfExists(path);
  if (!raw?.trim()) return {};
  try {
    return JSON.parse(raw) as ClaudeJson;
  } catch {
    throw new Error(`${path} is not valid JSON; refusing to edit it. Fix or move it, then run setup again.`);
  }
}

function runClaude(bin: string, args: string[], env: NodeJS.ProcessEnv) {
  return runCli(bin, args, env) ?? { status: null };
}

export const claudeCode: AgentAdapter = {
  id: 'claude-code',
  name: 'Claude Code',

  detect(env) {
    return Boolean(which('claude', env)) || existsSync(claudeConfigPath(env));
  },

  status(env): Registration {
    const path = claudeConfigPath(env);
    const entry = readConfig(path).mcpServers?.[SERVER_NAME];
    return { registered: Boolean(entry), command: entry?.command, args: entry?.args, location: `${path} (user scope)` };
  },

  install(spec: ServerSpec, env, { dryRun }): SetupOutcome {
    const path = claudeConfigPath(env);
    const bin = which('claude', env);
    if (dryRun) {
      return {
        agent: this.id,
        ok: true,
        changed: false,
        message: bin
          ? `Would run: claude mcp add --scope user ${SERVER_NAME} -- ${[spec.command, ...spec.args].join(' ')}`
          : `Would add mcpServers.${SERVER_NAME} to ${path}`,
      };
    }
    const backupPath = backup(path);
    if (bin) {
      // Remove any previous user-scope entry so re-running setup updates it.
      runClaude(bin, ['mcp', 'remove', '--scope', 'user', SERVER_NAME], env);
      const res = runClaude(bin, ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', spec.command, ...spec.args], env);
      if (res.status === 0) {
        return {
          agent: this.id,
          ok: true,
          changed: true,
          backup: backupPath,
          message: `Registered "${SERVER_NAME}" with Claude Code (user scope) using the claude CLI.`,
        };
      }
      // Fall through to editing the file directly.
    }
    const config = readConfig(path);
    config.mcpServers = { ...(config.mcpServers ?? {}), [SERVER_NAME]: { type: 'stdio', command: spec.command, args: spec.args, env: {} } };
    writeAtomic(path, JSON.stringify(config, null, 2) + '\n');
    return {
      agent: this.id,
      ok: true,
      changed: true,
      backup: backupPath,
      message: `Added mcpServers.${SERVER_NAME} to ${path}.`,
    };
  },

  uninstall(env, { dryRun }): SetupOutcome {
    const path = claudeConfigPath(env);
    const config = readConfig(path);
    if (!config.mcpServers?.[SERVER_NAME]) {
      return { agent: this.id, ok: true, changed: false, message: 'getmcp is not registered with Claude Code (user scope).' };
    }
    if (dryRun) return { agent: this.id, ok: true, changed: false, message: `Would remove mcpServers.${SERVER_NAME} from ${path}` };
    const backupPath = backup(path);
    const bin = which('claude', env);
    if (bin && runClaude(bin, ['mcp', 'remove', '--scope', 'user', SERVER_NAME], env).status === 0) {
      return { agent: this.id, ok: true, changed: true, backup: backupPath, message: 'Removed getmcp from Claude Code using the claude CLI.' };
    }
    delete config.mcpServers[SERVER_NAME];
    writeAtomic(path, JSON.stringify(config, null, 2) + '\n');
    return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Removed mcpServers.${SERVER_NAME} from ${path}.` };
  },
};
