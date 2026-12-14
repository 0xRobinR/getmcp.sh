import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir, homeDir, which } from '../fsutil.js';
import type { ServerSpec } from '../types.js';
import { jsonFileAdapter } from './json-config.js';

/** The `{command, args}` entry most clients use. */
const plain = (spec: ServerSpec) => ({ command: spec.command, args: spec.args });

/** Pick the first candidate that exists, else the first one. */
function firstExisting(candidates: string[]): string {
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

/** Cursor: ~/.cursor/mcp.json, `mcpServers`. https://cursor.com/docs/mcp */
export const cursor = jsonFileAdapter({
  id: 'cursor',
  name: 'Cursor',
  configPath: (env) => join(homeDir(env), '.cursor', 'mcp.json'),
  serversKey: ['mcpServers'],
  entry: plain,
  detect: (env) => Boolean(which('cursor', env)) || existsSync(join(homeDir(env), '.cursor')),
  afterInstall: 'Cursor picks it up in Settings > MCP (toggle getmcp on if it is off).',
});

/** Windsurf: ~/.codeium/windsurf/mcp_config.json, `mcpServers`. */
export const windsurf = jsonFileAdapter({
  id: 'windsurf',
  name: 'Windsurf',
  configPath: (env) => {
    const base = join(homeDir(env), '.codeium');
    return firstExisting([join(base, 'windsurf', 'mcp_config.json'), join(base, 'mcp_config.json')]);
  },
  serversKey: ['mcpServers'],
  entry: plain,
  detect: (env) => Boolean(which('windsurf', env)) || existsSync(join(homeDir(env), '.codeium', 'windsurf')),
  afterInstall: 'Press refresh in Windsurf\'s MCP panel (Cascade > MCP servers).',
});

/** VS Code (Copilot agent mode): the user-profile mcp.json, `servers`, with an explicit stdio type. */
export function vscodeConfigPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return join(appDataDir(env, platform), 'Code', 'User', 'mcp.json');
}
export const vscode = jsonFileAdapter({
  id: 'vscode',
  name: 'VS Code',
  configPath: (env) => vscodeConfigPath(env),
  serversKey: ['servers'],
  entry: (spec) => ({ type: 'stdio', command: spec.command, args: spec.args }),
  detect: (env) => Boolean(which('code', env)) || existsSync(join(appDataDir(env), 'Code', 'User')),
  afterInstall: 'Run "MCP: List Servers" in VS Code and start getmcp if it is not running.',
});

/** Claude Desktop: claude_desktop_config.json in the app's data folder, `mcpServers`. */
export function claudeDesktopConfigPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return join(appDataDir(env, platform), 'Claude', 'claude_desktop_config.json');
}
export const claudeDesktop = jsonFileAdapter({
  id: 'claude-desktop',
  name: 'Claude Desktop',
  configPath: (env) => claudeDesktopConfigPath(env),
  serversKey: ['mcpServers'],
  entry: plain,
  detect: (env) => existsSync(join(appDataDir(env), 'Claude')) || (process.platform === 'darwin' && existsSync('/Applications/Claude.app')),
  afterInstall: 'Quit Claude Desktop completely and open it again to load getmcp.',
});

/** Gemini CLI: ~/.gemini/settings.json, `mcpServers`. */
export const geminiCli = jsonFileAdapter({
  id: 'gemini-cli',
  name: 'Gemini CLI',
  configPath: (env) => join(homeDir(env), '.gemini', 'settings.json'),
  serversKey: ['mcpServers'],
  entry: plain,
  detect: (env) => Boolean(which('gemini', env)) || existsSync(join(homeDir(env), '.gemini')),
  afterInstall: 'Start a new gemini session; /mcp lists getmcp\'s tools.',
});
