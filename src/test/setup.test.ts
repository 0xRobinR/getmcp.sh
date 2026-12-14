import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codex, getmcpTable, readGetmcpTable, removeGetmcpTables, tomlString } from '../setup/agents/codex.js';
import { claudeCode } from '../setup/agents/claude-code.js';
import { printConfig } from '../setup/index.js';

const spec = { command: '/usr/bin/node', args: ['/home/me/.getmcp/getmcp/dist/cli.js', 'serve'] };
const tmp = () => mkdtempSync(join(tmpdir(), 'getmcp-setup-'));

test('tomlString uses literal strings, escaping only when needed', () => {
  assert.equal(tomlString('C:\\Program Files\\nodejs\\node.exe'), "'C:\\Program Files\\nodejs\\node.exe'");
  assert.equal(tomlString("it's"), '"it\'s"');
  const table = getmcpTable({ command: 'C:\\node\\node.exe', args: ["C:\\Users\\o'neil\\cli.js", 'serve'] });
  assert.deepEqual(readGetmcpTable(table), { command: 'C:\\node\\node.exe', args: ["C:\\Users\\o'neil\\cli.js", 'serve'] });
});

test('removeGetmcpTables removes getmcp and its sub-tables only', () => {
  const input = [
    'model = "x"',
    '[mcp_servers.getmcp]',
    'command = "old"',
    '[mcp_servers.getmcp.env]',
    'A = "1"',
    '[mcp_servers.getmcpx]',
    'command = "keep"',
    '[mcp_servers."getmcp"]',
    'command = "quoted"',
    '[profiles.p]',
    'model = "y"',
  ].join('\n');
  const { text, removed } = removeGetmcpTables(input);
  assert.ok(removed);
  assert.equal(text, ['model = "x"', '[mcp_servers.getmcpx]', 'command = "keep"', '[profiles.p]', 'model = "y"'].join('\n'));
});

test('codex adapter installs, is idempotent, and uninstalls with backups', () => {
  const home = tmp();
  const env = { CODEX_HOME: home, PATH: '' };
  const cfg = join(home, 'config.toml');
  writeFileSync(cfg, 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n');

  const first = codex.install(spec, env, { dryRun: false });
  assert.ok(first.changed && first.backup && existsSync(first.backup));
  assert.deepEqual(codex.status(env), { registered: true, command: spec.command, args: spec.args, location: cfg });
  assert.match(readFileSync(cfg, 'utf8'), /\[mcp_servers\.other\]\ncommand = "x"/);

  const second = codex.install(spec, env, { dryRun: false });
  assert.equal(second.changed, false);

  const removed = codex.uninstall(env, { dryRun: false });
  assert.ok(removed.changed);
  assert.equal(codex.status(env).registered, false);
  assert.equal(readFileSync(cfg, 'utf8'), 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "x"\n');
});

test('codex adapter creates config.toml when missing; dry run writes nothing', () => {
  const home = join(tmp(), 'nested');
  const env = { CODEX_HOME: home, PATH: '' };
  codex.install(spec, env, { dryRun: true });
  assert.equal(existsSync(join(home, 'config.toml')), false);
  codex.install(spec, env, { dryRun: false });
  assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), getmcpTable(spec) + '\n');
});

test('claude-code adapter edits ~/.claude.json directly when the claude CLI is absent', () => {
  const dir = tmp();
  const env = { CLAUDE_CONFIG_DIR: dir, PATH: '' };
  const cfg = join(dir, '.claude.json');
  writeFileSync(cfg, JSON.stringify({ numStartups: 3, mcpServers: { other: { command: 'x' } } }));

  const res = claudeCode.install(spec, env, { dryRun: false });
  assert.ok(res.ok && res.changed && res.backup);
  const written = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(written.numStartups, 3);
  assert.deepEqual(written.mcpServers.other, { command: 'x' });
  assert.deepEqual(written.mcpServers.getmcp, { type: 'stdio', command: spec.command, args: spec.args, env: {} });
  assert.equal(claudeCode.status(env).registered, true);

  claudeCode.uninstall(env, { dryRun: false });
  assert.equal(claudeCode.status(env).registered, false);
  assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')).mcpServers, { other: { command: 'x' } });
  assert.equal(readdirSync(dir).filter((f) => f.includes('getmcp-backup')).length, 2);
});

test('claude-code adapter refuses to overwrite invalid JSON', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.claude.json'), '{ not json');
  assert.throws(() => claudeCode.install(spec, { CLAUDE_CONFIG_DIR: dir, PATH: '' }, { dryRun: false }), /not valid JSON/);
  assert.equal(readFileSync(join(dir, '.claude.json'), 'utf8'), '{ not json');
});

test('printConfig includes JSON and TOML snippets', () => {
  const out = printConfig(spec);
  assert.match(out, /"mcpServers"/);
  assert.match(out, /\[mcp_servers\.getmcp\]/);
  assert.ok(out.includes(spec.args[0]!));
});
