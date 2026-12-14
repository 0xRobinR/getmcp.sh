import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { backup, homeDir, readIfExists, runCli, which, writeAtomic } from '../fsutil.js';
import { type AgentAdapter, type Registration, SERVER_NAME, type ServerSpec, type SetupOutcome } from '../types.js';
import { getAt, isEditableJsonc, readJsonDoc, setJsonPath } from './json-config.js';

/**
 * OpenClaw keeps MCP servers under `mcp.servers.<name>` in ~/.openclaw/openclaw.json (JSON5),
 * or wherever OPENCLAW_CONFIG_PATH points. We prefer its own CLI (`openclaw mcp set/unset`),
 * which validates the entry and hot-reloads the Gateway. Without the CLI we edit the file only
 * if it is plain JSON or JSONC, since rewriting JSON5 would lose the user's comments and style.
 * https://docs.openclaw.ai/cli/mcp
 */
export function openclawConfigPath(env: NodeJS.ProcessEnv): string {
  return env.OPENCLAW_CONFIG_PATH || join(homeDir(env), '.openclaw', 'openclaw.json');
}

const KEY = ['mcp', 'servers', SERVER_NAME];
const entryFor = (spec: ServerSpec) => ({ command: spec.command, args: spec.args });

function currentEntry(path: string): { command?: string; args?: string[] } | undefined {
  return getAt(readJsonDoc(path, { json5: true }).value, KEY) as { command?: string; args?: string[] } | undefined;
}

function cliError(res: { stderr?: string; stdout?: string; status: number | null }): string {
  return (res.stderr || res.stdout || `exit code ${res.status}`).trim().split('\n').slice(-3).join(' ');
}

export const openclaw: AgentAdapter = {
  id: 'openclaw',
  name: 'OpenClaw',

  detect(env) {
    return Boolean(which('openclaw', env)) || existsSync(openclawConfigPath(env));
  },

  status(env): Registration {
    const path = openclawConfigPath(env);
    const entry = currentEntry(path);
    return { registered: Boolean(entry), command: entry?.command, args: entry?.args, location: path };
  },

  install(spec, env, { dryRun }): SetupOutcome {
    const path = openclawConfigPath(env);
    const desired = entryFor(spec);
    const json = JSON.stringify(desired);
    if (isDeepStrictEqual(currentEntry(path), desired)) {
      return { agent: this.id, ok: true, changed: false, message: `Already registered (mcp.servers.${SERVER_NAME} in ${path}).` };
    }
    const bin = which('openclaw', env);
    if (dryRun) {
      return { agent: this.id, ok: true, changed: false, message: bin ? `Would run: openclaw mcp set ${SERVER_NAME} '${json}'` : `Would add mcp.servers.${SERVER_NAME} to ${path}` };
    }
    const backupPath = backup(path);
    let cliProblem = '';
    if (bin) {
      const res = runCli(bin, ['mcp', 'set', SERVER_NAME, json], env);
      if (res?.status === 0) {
        return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Registered "${SERVER_NAME}" with OpenClaw using its CLI (the Gateway reloads it automatically).` };
      }
      cliProblem = res ? ` (openclaw mcp set failed: ${cliError(res)})` : '';
    }
    const text = readIfExists(path) ?? '';
    if (!isEditableJsonc(text)) {
      throw new Error(`${path} uses JSON5 syntax, which getmcp will not rewrite${cliProblem}. Run: openclaw mcp set ${SERVER_NAME} '${json}'`);
    }
    writeAtomic(path, setJsonPath(text, KEY, desired));
    return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Added mcp.servers.${SERVER_NAME} to ${path}${cliProblem}.` };
  },

  uninstall(env, { dryRun }): SetupOutcome {
    const path = openclawConfigPath(env);
    if (!currentEntry(path)) return { agent: this.id, ok: true, changed: false, message: 'getmcp is not registered with OpenClaw.' };
    const bin = which('openclaw', env);
    if (dryRun) return { agent: this.id, ok: true, changed: false, message: bin ? `Would run: openclaw mcp unset ${SERVER_NAME}` : `Would remove mcp.servers.${SERVER_NAME} from ${path}` };
    const backupPath = backup(path);
    if (bin && runCli(bin, ['mcp', 'unset', SERVER_NAME], env)?.status === 0) {
      return { agent: this.id, ok: true, changed: true, backup: backupPath, message: 'Removed getmcp from OpenClaw using its CLI.' };
    }
    const text = readIfExists(path) ?? '';
    if (!isEditableJsonc(text)) throw new Error(`${path} uses JSON5 syntax, which getmcp will not rewrite. Run: openclaw mcp unset ${SERVER_NAME}`);
    writeAtomic(path, setJsonPath(text, KEY, undefined));
    return { agent: this.id, ok: true, changed: true, backup: backupPath, message: `Removed mcp.servers.${SERVER_NAME} from ${path}.` };
  },
};
