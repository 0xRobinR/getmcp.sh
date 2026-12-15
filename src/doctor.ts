import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { allTools } from './tools/index.js';
import { runTool, selfTestArgs } from './registry.js';
import { CLI_PATH, version } from './lib/paths.js';
import { ADAPTERS, registrationIsHealthy } from './setup/index.js';
import { checkNode } from './lib/node-support.js';
import { INSTALL_HINT as TEX_HINT } from './tools/pdf-latex.js';
import { AI_MODELS, engineStatus } from './lib/ai-engine.js';
import { ytdlpStatus } from './lib/ytdlp-engine.js';
import { langName, ocrStatus } from './lib/ocr-engine.js';
import { WHISPER_MODELS, subtitlesStatus } from './lib/subtitle-engine.js';
import { STEM_MODELS, stemsStatus } from './lib/stem-engine.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Start the real server over stdio, list its tools and call getmcp_ping, as an agent would. */
export async function mcpRoundTrip(): Promise<{ tools: number; ping: string }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI_PATH, 'serve'], env, stderr: 'pipe' });
  const client = new Client({ name: 'getmcp-doctor', version: version() });
  try {
    await withTimeout(client.connect(transport), 15_000, 'Starting the MCP server');
    const { tools } = await withTimeout(client.listTools(), 10_000, 'Listing tools');
    const res = await withTimeout(client.callTool({ name: 'getmcp_ping', arguments: {} }), 10_000, 'Calling getmcp_ping');
    const content = res.content as Array<{ type: string; text?: string }>;
    return { tools: tools.length, ping: content.find((c) => c.type === 'text')?.text ?? '' };
  } finally {
    await client.close().catch(() => {});
  }
}

export async function runDoctor(env: NodeJS.ProcessEnv = process.env): Promise<Check[]> {
  const checks: Check[] = [];

  const node = checkNode();
  checks.push(
    node.ok
      ? { name: 'Node.js', status: 'ok', detail: `v${process.versions.node} (${process.execPath})` }
      : { name: 'Node.js', status: 'fail', detail: node.problem!, fix: 'Update Node.js from https://nodejs.org (or your version manager), then re-run the getmcp installer.' },
  );

  checks.push(
    existsSync(CLI_PATH)
      ? { name: 'Build', status: 'ok', detail: CLI_PATH }
      : { name: 'Build', status: 'fail', detail: `${CLI_PATH} is missing`, fix: 'Run `npm ci && npm run build` in the getmcp folder, or re-run the installer.' },
  );

  const failures: string[] = [];
  const skipped: string[] = [];
  const reasons = new Map<string, string[]>();
  const tools = allTools();
  const scratch = mkdtempSync(join(tmpdir(), 'getmcp-doctor-'));
  try {
    for (const tool of tools) {
      if (tool.network) continue;
      const why = tool.unavailable?.();
      if (why) { skipped.push(tool.name); reasons.set(why, [...(reasons.get(why) ?? []), tool.name]); continue; }
      try {
        await runTool(tool, selfTestArgs(tool, mkdtempSync(join(scratch, `${tool.name}-`))));
      } catch (err) {
        failures.push(`${tool.name}: ${(err as Error).message}`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  checks.push(
    failures.length === 0
      ? { name: 'Tools', status: 'ok', detail: `${tools.filter((t) => !t.network).length - skipped.length} tools passed their self-test` }
      : { name: 'Tools', status: 'fail', detail: failures.join('; '), fix: 'Re-run the installer; if it persists, open an issue with this output.' },
  );

  if (skipped.length) {
    const why = [...reasons.keys()];
    const fixes = [
      why.some((w) => w.includes('ffmpeg')) ? 'Re-run the installer (it downloads ffmpeg), or install ffmpeg and set GETMCP_FFMPEG if it is not on PATH.' : '',
      why.some((w) => w.includes('TeX')) ? `latex_compile is optional. ${TEX_HINT}` : '',
    ].filter(Boolean);
    checks.push({ name: 'Unavailable here', status: 'warn', detail: [...reasons.entries()].map(([w, names]) => `${names.join(', ')}: ${w}`).join('; '), fix: fixes.join(' ') || 'See the reasons above.' });
  }

  try {
    const { tools: n, ping } = await mcpRoundTrip();
    checks.push({ name: 'MCP server', status: 'ok', detail: `started over stdio, ${n} tools listed, getmcp_ping: "${ping}"` });
  } catch (err) {
    checks.push({ name: 'MCP server', status: 'fail', detail: (err as Error).message, fix: 'Run `getmcp serve` in a terminal to see the error.' });
  }

  const notDetected: string[] = [];
  for (const adapter of ADAPTERS) {
    let reg;
    try {
      reg = adapter.status(env);
    } catch (err) {
      checks.push({ name: adapter.name, status: 'warn', detail: (err as Error).message });
      continue;
    }
    if (!reg.registered && !adapter.detect(env)) {
      notDetected.push(adapter.id);
    } else if (!reg.registered) {
      checks.push({
        name: adapter.name,
        status: 'warn',
        detail: 'installed, getmcp not registered',
        fix: `getmcp setup --agent ${adapter.id}`,
      });
    } else if (!registrationIsHealthy(reg.command, reg.args)) {
      checks.push({
        name: adapter.name,
        status: 'fail',
        detail: `registered in ${reg.location}, but it points to a missing file: ${[reg.command, ...(reg.args ?? [])].join(' ')}`,
        fix: `getmcp setup --agent ${adapter.id}`,
      });
    } else {
      checks.push({ name: adapter.name, status: 'ok', detail: `registered in ${reg.location}` });
    }
  }
  const ai = engineStatus();
  const models = Object.values(AI_MODELS).filter((m) => ai.models[m.id]).map((m) => m.id);
  checks.push({
    name: 'AI engine (optional)',
    status: 'ok',
    detail: ai.unsupported ? `not available: ${ai.unsupported}` : ai.runtime && models.length ? `installed (${models.join(', ')} model${models.length === 1 ? '' : 's'}) in ${ai.dir}` : 'not installed; image_background method "ai" asks before downloading it (or run `getmcp engine install ai`)',
  });
  const oc = ocrStatus();
  checks.push({
    name: 'OCR engine (optional)',
    status: 'ok',
    detail: oc.runtime ? `installed in ${oc.dir}; languages: ${oc.languages.map(langName).join(', ') || 'none'}` : 'not installed; the ocr tool asks before downloading it (or run `getmcp engine install ocr`)',
  });
  const st = subtitlesStatus();
  const stModels = Object.values(WHISPER_MODELS).filter((m) => st.models[m.id]).map((m) => `${m.id} (${m.about})`);
  checks.push({
    name: 'Speech engine (optional)',
    status: 'ok',
    detail: st.unsupported
      ? `not available: ${st.unsupported}`
      : st.runtime ? `installed in ${st.dir}; models: ${stModels.join(', ') || 'none'}` : 'not installed; the subtitles tool asks before downloading it (or run `getmcp engine install subtitles`)',
  });
  const sm = stemsStatus();
  const smModels = Object.values(STEM_MODELS).filter((m) => sm.models[m.id]).map((m) => m.id);
  checks.push({
    name: 'Stem engine (optional)',
    status: 'ok',
    detail: sm.unsupported
      ? `not available: ${sm.unsupported}`
      : sm.runtime ? `installed in ${sm.dir}; models: ${smModels.join(', ') || 'none'}` : 'not installed; audio_separate asks before downloading it (or run `getmcp engine install stems`)',
  });
  const yt = ytdlpStatus();
  checks.push({
    name: 'Downloader (optional)',
    status: 'ok',
    detail: yt.using
      ? `yt-dlp ${yt.using.version} (${yt.using.source === 'engine' ? `getmcp's copy in ${yt.dir}` : yt.using.source === 'PATH' ? 'on PATH' : 'GETMCP_YTDLP'}); update with \`getmcp engine update yt-dlp\` when a site stops working`
      : yt.unsupported ? `not available: ${yt.unsupported}` : 'yt-dlp not installed; media_download asks before installing it (or run `getmcp engine install yt-dlp`)',
  });
  if (notDetected.length) checks.push({ name: 'Other agents', status: 'ok', detail: `not detected on this machine: ${notDetected.join(', ')}` });

  return checks;
}

export function formatChecks(checks: Check[]): string {
  const icon = { ok: '✓', warn: '!', fail: '✗' } as const;
  const lines = checks.map((c) => `${icon[c.status]} ${c.name}: ${c.detail}${c.fix ? `\n    fix: ${c.fix}` : ''}`);
  const failed = checks.filter((c) => c.status === 'fail').length;
  lines.push('', failed === 0 ? 'getmcp is healthy.' : `${failed} check(s) failed.`);
  return lines.join('\n');
}
