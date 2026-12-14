import { existsSync } from 'node:fs';
import { CLI_PATH } from '../lib/paths.js';
import { claudeCode } from './agents/claude-code.js';
import { codex } from './agents/codex.js';
import { claudeDesktop, cursor, geminiCli, vscode, windsurf } from './agents/clients.js';
import { openclaw } from './agents/openclaw.js';
import { which } from './fsutil.js';
import { type AgentAdapter, SERVER_NAME, type ServerSpec } from './types.js';

export const ADAPTERS: AgentAdapter[] = [claudeCode, codex, cursor, windsurf, vscode, claudeDesktop, geminiCli, openclaw];

export function findAdapter(id: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.id === id.toLowerCase());
}

/**
 * The command agents run to start getmcp. Absolute paths for both node and the CLI, so it works
 * from GUI apps and shells that don't share the user's PATH.
 */
export function serverSpec(cliPath: string = CLI_PATH, env: NodeJS.ProcessEnv = process.env): ServerSpec {
  // `npx getmcp setup` runs from a throwaway npx cache; register an npx command instead of that path.
  if (/[\\/]_npx[\\/]/.test(cliPath)) {
    if (process.platform === 'win32') return { command: 'cmd', args: ['/c', 'npx', '-y', 'getmcp', 'serve'] };
    return { command: which('npx', env) ?? 'npx', args: ['-y', 'getmcp', 'serve'] };
  }
  return { command: process.execPath, args: [cliPath, 'serve'] };
}

/** True if a registration still points at files that exist. */
export function registrationIsHealthy(command?: string, args?: string[]): boolean {
  if (!command) return false;
  const script = args?.find((a) => a.endsWith('cli.js'));
  const commandOk = !command.includes('/') && !command.includes('\\') ? true : existsSync(command);
  return commandOk && (script === undefined || existsSync(script));
}

/** Generic config snippets for agents without an adapter. */
export function printConfig(spec: ServerSpec = serverSpec()): string {
  const json = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: spec.command, args: spec.args } } }, null, 2);
  const quote = (s: string) => (/[\s"'\\]/.test(s) ? JSON.stringify(s) : s);
  return [
    'getmcp MCP server (stdio transport)',
    '',
    `Command: ${quote(spec.command)}`,
    `Args:    ${spec.args.map(quote).join(' ')}`,
    '',
    'JSON (Cursor, Windsurf, Claude Desktop, Gemini CLI and most MCP clients use this shape;\nVS Code uses "servers" instead of "mcpServers" and adds "type": "stdio"):',
    json,
    '',
    'TOML (Codex style):',
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(spec.command)}`,
    `args = ${JSON.stringify(spec.args)}`,
  ].join('\n');
}
