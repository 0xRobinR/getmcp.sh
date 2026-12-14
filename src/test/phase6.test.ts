import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeDesktop, claudeDesktopConfigPath, cursor, geminiCli, vscode, vscodeConfigPath, windsurf } from '../setup/agents/clients.js';
import { readJsonDoc, setJsonPath } from '../setup/agents/json-config.js';
import { openclaw } from '../setup/agents/openclaw.js';
import { appDataDir } from '../setup/fsutil.js';
import { ADAPTERS, findAdapter, serverSpec } from '../setup/index.js';
import { installKind, looksLikeGetmcpHome, purge } from '../update.js';
import { CLI_PATH } from '../lib/paths.js';

const spec = { command: '/usr/bin/node', args: ['/home/me/.getmcp/getmcp/dist/cli.js', 'serve'] };
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-p6-'));
/** A sandboxed environment: every config location points into a fresh temp folder, and no agent CLIs on PATH. */
function sandbox() {
  const home = tmp();
  const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), PATH: '' };
  return { home, env };
}
const list = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

test('setJsonPath keeps comments, trailing commas, indentation and line endings', () => {
  const src = '{\n    // my servers\n    "mcpServers": {\n        "other": { "command": "x" }, // keep me\n    },\n    "theme": "dark",\n}\n';
  const added = setJsonPath(src, ['mcpServers', 'getmcp'], { command: 'node', args: ['a'] });
  assert.match(added, /\/\/ my servers/);
  assert.match(added, /\/\/ keep me/);
  assert.match(added, /\n {8}"getmcp": \{/);
  const removed = setJsonPath(added, ['mcpServers', 'getmcp'], undefined);
  assert.doesNotMatch(removed, /getmcp/);
  assert.match(removed, /"other": \{ "command": "x" \}/);

  const crlf = setJsonPath('{\r\n\t"a": 1\r\n}', ['mcpServers', 'getmcp'], { command: 'n' });
  assert.ok(crlf.includes('\r\n\t"mcpServers"'));
  assert.ok(!/[^\r]\n/.test(crlf), 'only CRLF line endings');
  assert.equal(setJsonPath('', ['servers', 'getmcp'], { type: 'stdio' }), '{\n  "servers": {\n    "getmcp": {\n      "type": "stdio"\n    }\n  }\n}\n');
});

test('platform config paths for VS Code and Claude Desktop', () => {
  const env = { HOME: '/h', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' };
  assert.equal(appDataDir(env, 'darwin'), join('/h', 'Library', 'Application Support'));
  assert.equal(appDataDir(env, 'win32'), 'C:\\Users\\me\\AppData\\Roaming');
  assert.equal(appDataDir({ HOME: '/h' }, 'linux'), join('/h', '.config'));
  assert.equal(appDataDir({ HOME: '/h', XDG_CONFIG_HOME: '/x' }, 'linux'), '/x');
  assert.equal(vscodeConfigPath({ HOME: '/h' }, 'darwin'), join('/h', 'Library', 'Application Support', 'Code', 'User', 'mcp.json'));
  assert.equal(claudeDesktopConfigPath({ HOME: '/h' }, 'linux'), join('/h', '.config', 'Claude', 'claude_desktop_config.json'));
});

const jsonAgents = [
  { adapter: cursor, file: (h: string) => join(h, '.cursor', 'mcp.json'), key: 'mcpServers', entry: { command: spec.command, args: spec.args } },
  { adapter: windsurf, file: (h: string) => join(h, '.codeium', 'windsurf', 'mcp_config.json'), key: 'mcpServers', entry: { command: spec.command, args: spec.args } },
  { adapter: geminiCli, file: (h: string) => join(h, '.gemini', 'settings.json'), key: 'mcpServers', entry: { command: spec.command, args: spec.args } },
  { adapter: vscode, file: (_h: string, env: NodeJS.ProcessEnv) => vscodeConfigPath(env), key: 'servers', entry: { type: 'stdio', command: spec.command, args: spec.args } },
  { adapter: claudeDesktop, file: (_h: string, env: NodeJS.ProcessEnv) => claudeDesktopConfigPath(env), key: 'mcpServers', entry: { command: spec.command, args: spec.args } },
];

for (const { adapter, file, key, entry } of jsonAgents) {
  test(`${adapter.id}: install, idempotent re-run, update, uninstall, all with backups`, () => {
    const { home, env } = sandbox();
    const cfg = file(home, env);
    assert.equal(adapter.detect(env), false);
    assert.equal(adapter.status(env).registered, false);

    // Dry run on a missing file writes nothing.
    assert.match(adapter.install(spec, env, { dryRun: true }).message, /^Would add/);
    assert.equal(existsSync(cfg), false);

    // Existing settings and other servers survive.
    mkdirSync(join(cfg, '..'), { recursive: true });
    const original = `{\n  // user settings\n  "${key}": {\n    "other": { "command": "x" }\n  },\n  "keep": true\n}\n`;
    writeFileSync(cfg, original);
    const first = adapter.install(spec, env, { dryRun: false });
    assert.ok(first.ok && first.changed && first.backup && existsSync(first.backup), first.message);
    assert.equal(readFileSync(first.backup, 'utf8'), original);
    const doc = readJsonDoc(cfg).value as Record<string, Record<string, unknown>>;
    assert.deepEqual(doc[key]!.getmcp, entry);
    assert.deepEqual(doc[key]!.other, { command: 'x' });
    assert.equal(doc.keep, true);
    assert.match(readFileSync(cfg, 'utf8'), /\/\/ user settings/);
    assert.deepEqual(adapter.status(env), { registered: true, command: spec.command, args: spec.args, location: cfg });

    const again = adapter.install(spec, env, { dryRun: false });
    assert.equal(again.changed, false);
    assert.match(again.message, /Already registered/);

    const moved = adapter.install({ ...spec, args: ['/new/cli.js', 'serve'] }, env, { dryRun: false });
    assert.ok(moved.changed);
    assert.match(moved.message, /^Updated/);

    assert.match(adapter.uninstall(env, { dryRun: true }).message, /^Would remove/);
    const removed = adapter.uninstall(env, { dryRun: false });
    assert.ok(removed.changed, removed.message);
    assert.equal(adapter.status(env).registered, false);
    assert.equal(readFileSync(cfg, 'utf8'), original, 'uninstall restores the file exactly');
    assert.equal(adapter.uninstall(env, { dryRun: false }).changed, false);
  });
}

test('JSON adapters refuse to edit broken or non-object files and leave them untouched', () => {
  const { home, env } = sandbox();
  const cfg = join(home, '.cursor', 'mcp.json');
  mkdirSync(join(home, '.cursor'));
  writeFileSync(cfg, '{ "mcpServers": { "a": 1 ');
  assert.throws(() => cursor.install(spec, env, { dryRun: false }), /not valid JSON .* line 1/);
  writeFileSync(cfg, '[1, 2]');
  assert.throws(() => cursor.install(spec, env, { dryRun: false }), /does not hold a JSON object/);
  assert.equal(readFileSync(cfg, 'utf8'), '[1, 2]');
  assert.deepEqual(list(join(home, '.cursor')), ['mcp.json'], 'no backups or temp files left behind');
});

test('windsurf uses the legacy ~/.codeium/mcp_config.json only when that is the one present', () => {
  const { home, env } = sandbox();
  mkdirSync(join(home, '.codeium'));
  writeFileSync(join(home, '.codeium', 'mcp_config.json'), '{}');
  assert.equal(windsurf.status(env).location, join(home, '.codeium', 'mcp_config.json'));
  mkdirSync(join(home, '.codeium', 'windsurf'));
  writeFileSync(join(home, '.codeium', 'windsurf', 'mcp_config.json'), '{}');
  assert.equal(windsurf.status(env).location, join(home, '.codeium', 'windsurf', 'mcp_config.json'));
});

test('openclaw: edits JSON/JSONC configs, reads JSON5 but will not rewrite it without the CLI', () => {
  const { home, env } = sandbox();
  const cfg = join(home, '.openclaw', 'openclaw.json');
  mkdirSync(join(home, '.openclaw'));
  writeFileSync(cfg, '{\n  // gateway\n  "gateway": { "port": 18789 },\n}\n');
  const res = openclaw.install(spec, env, { dryRun: false });
  assert.ok(res.changed, res.message);
  assert.deepEqual((readJsonDoc(cfg).value as { mcp: { servers: Record<string, unknown> } }).mcp.servers.getmcp, { command: spec.command, args: spec.args });
  assert.match(readFileSync(cfg, 'utf8'), /\/\/ gateway/);
  assert.equal(openclaw.install(spec, env, { dryRun: false }).changed, false);
  assert.ok(openclaw.uninstall(env, { dryRun: false }).changed);
  assert.equal(openclaw.status(env).registered, false);

  // JSON5 (unquoted keys, single quotes): status works, writing is refused with the CLI command to run.
  const json5 = "{\n  mcp: { servers: { getmcp: { command: 'node', args: ['x', 'serve'] } } },\n}\n";
  writeFileSync(cfg, json5);
  assert.deepEqual(openclaw.status(env), { registered: true, command: 'node', args: ['x', 'serve'], location: cfg });
  assert.throws(() => openclaw.install(spec, env, { dryRun: false }), /JSON5 syntax.*openclaw mcp set getmcp '\{"command"/);
  assert.equal(readFileSync(cfg, 'utf8'), json5);

  // OPENCLAW_CONFIG_PATH wins.
  const custom = join(home, 'elsewhere.json');
  assert.equal(openclaw.status({ ...env, OPENCLAW_CONFIG_PATH: custom }).location, custom);
});

test('openclaw: uses `openclaw mcp set/unset` when the CLI is on PATH', { skip: process.platform === 'win32' && 'POSIX shell script stub' }, () => {
  const { home, env } = sandbox();
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const log = join(home, 'calls.log');
  writeFileSync(join(bin, 'openclaw'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n`);
  chmodSync(join(bin, 'openclaw'), 0o755);
  const cliEnv = { ...env, PATH: bin };
  assert.equal(openclaw.detect(cliEnv), true);
  assert.match(openclaw.install(spec, cliEnv, { dryRun: true }).message, /^Would run: openclaw mcp set getmcp/);
  const res = openclaw.install(spec, cliEnv, { dryRun: false });
  assert.ok(res.changed, res.message);
  assert.match(res.message, /using its CLI/);
  assert.equal(readFileSync(log, 'utf8'), `mcp set getmcp ${JSON.stringify({ command: spec.command, args: spec.args })}\n`);
});

test('every planned agent now has an adapter with a unique id', () => {
  const ids = ADAPTERS.map((a) => a.id);
  assert.deepEqual(ids, ['claude-code', 'codex', 'cursor', 'windsurf', 'vscode', 'claude-desktop', 'gemini-cli', 'openclaw']);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(findAdapter('Cursor'), cursor);
});

test('serverSpec registers an npx command when run from the npx cache', () => {
  assert.deepEqual(serverSpec('/opt/getmcp/dist/cli.js'), { command: process.execPath, args: ['/opt/getmcp/dist/cli.js', 'serve'] });
  const npx = serverSpec('/home/me/.npm/_npx/abc123/node_modules/getmcp/dist/cli.js', { PATH: '' });
  assert.deepEqual(npx.args.slice(-3), ['-y', 'getmcp', 'serve']);
  assert.equal(installKind('/home/me/.npm/_npx/abc/node_modules/getmcp'), 'npx');
  assert.equal(installKind('/usr/lib/node_modules/getmcp'), 'npm');
});

test('purge deletes only folders that look like a getmcp install', () => {
  const { home, env } = sandbox();
  const getmcpHome = join(home, '.getmcp');
  const penv = { ...env, GETMCP_HOME: getmcpHome };
  assert.match(purge(penv, false).message, /does not exist/);

  mkdirSync(getmcpHome);
  writeFileSync(join(getmcpHome, 'notes.txt'), 'mine');
  assert.equal(looksLikeGetmcpHome(getmcpHome), false);
  const refused = purge(penv, false);
  assert.equal(refused.ok, false);
  assert.ok(existsSync(join(getmcpHome, 'notes.txt')));

  mkdirSync(join(getmcpHome, 'bin'));
  writeFileSync(join(getmcpHome, 'bin', 'getmcp'), '#!/bin/sh\n');
  assert.match(purge(penv, true).message, /^Would delete/);
  assert.ok(existsSync(getmcpHome));
  assert.ok(purge(penv, false).ok);
  assert.equal(existsSync(getmcpHome), false);
});

test('CLI: setup several agents, detect, then uninstall --all --purge in a sandbox home', () => {
  const { home, env } = sandbox();
  const getmcpHome = join(home, '.getmcp');
  mkdirSync(join(getmcpHome, 'bin'), { recursive: true });
  writeFileSync(join(getmcpHome, 'bin', 'getmcp'), '');
  // Never let the real agent configs leak in: drop every variable that points at one.
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCLAW_CONFIG_PATH']) delete base[k];
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI_PATH, ...args], { env: { ...base, ...env, GETMCP_HOME: getmcpHome }, encoding: 'utf8' });

  const setup = run('setup', '--agent', 'cursor,gemini-cli,nope');
  assert.equal(setup.status, 1, setup.stderr);
  assert.match(setup.stdout, /✓ cursor: Added mcpServers\.getmcp to /);
  assert.match(setup.stdout, /✓ gemini-cli: Added/);
  assert.match(setup.stdout, /✗ nope: Unknown agent "nope" \(known: claude-code, codex, cursor/);

  const detect = run('setup', '--detect');
  assert.match(detect.stdout, /cursor +getmcp registered/);
  assert.match(detect.stdout, /windsurf +not detected/);

  const purgeNeedsAll = run('uninstall', '--agent', 'cursor', '--purge');
  assert.equal(purgeNeedsAll.status, 1);

  const out = run('uninstall', '--all', '--purge');
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /✓ cursor: Removed/);
  assert.match(out.stdout, /✓ gemini-cli: Removed/);
  assert.doesNotMatch(out.stdout, /windsurf/);
  assert.match(out.stdout, /✓ files: Deleted/);
  assert.equal(existsSync(getmcpHome), false);
  assert.equal(cursor.status(env).registered, false);
});
