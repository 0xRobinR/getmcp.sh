import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CLI_PATH } from '../lib/paths.js';
import { mcpRoundTrip } from '../doctor.js';
import { allTools } from '../tools/index.js';

test('the built server answers over stdio like a real MCP client expects', async () => {
  const { tools, ping } = await mcpRoundTrip();
  assert.ok(tools >= 5);
  assert.match(ping, /^getmcp \d+\.\d+\.\d+ is running/);
});

test('tools run over MCP, report errors as tool errors, and respect GETMCP_CATEGORIES', async () => {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), GETMCP_CATEGORIES: 'dev' };
  const client = new Client({ name: 'getmcp-test', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI_PATH, 'serve'], env }));
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    const expected = allTools().filter((t) => t.category === 'dev' || t.category === 'meta').map((t) => t.name).sort();
    assert.deepEqual(names, expected);
    assert.ok(names.includes('encode_decode') && !names.includes('text_case'));

    const ok = await client.callTool({ name: 'encode_decode', arguments: { text: 'hi', format: 'base64', direction: 'encode' } });
    assert.equal((ok.content as Array<{ text: string }>)[0]?.text, 'aGk=');

    const bad = await client.callTool({ name: 'hash', arguments: { algorithm: 'sha256' } });
    assert.equal(bad.isError, true);
    assert.match((bad.content as Array<{ text: string }>)[0]!.text, /exactly one/);
  } finally {
    await client.close();
  }
});
