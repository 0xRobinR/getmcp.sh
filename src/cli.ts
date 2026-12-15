#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { serveStdio } from './server.js';
import { allTools, enabledTools, findTool } from './tools/index.js';
import { runTool } from './registry.js';
import { REPO_URL, SITE_URL, version } from './lib/paths.js';
import { formatChecks, runDoctor } from './doctor.js';
import { ADAPTERS, findAdapter, printConfig, serverSpec } from './setup/index.js';
import { purge, update } from './update.js';
import { AI_MODELS, engineStatus, ensureEngine, removeEngine } from './lib/ai-engine.js';
import { installYtdlp, removeYtdlp, ytdlpStatus } from './lib/ytdlp-engine.js';
import { DEFAULT_LANGS, OCR_LANGUAGES, closeOcr, ensureOcr, langName, ocrStatus, removeOcr } from './lib/ocr-engine.js';
import { WHISPER_MODELS, closeSubtitles, ensureSubtitles, modelBytes, removeSubtitles, subtitlesStatus } from './lib/subtitle-engine.js';
import { STEM_MODELS, closeStems, ensureStems, removeStems, stemsStatus } from './lib/stem-engine.js';
import type { SetupOutcome } from './setup/types.js';

const HELP = `getmcp ${version()}: local MCP tools for AI agents
Local MCP tools for AI agents. ${SITE_URL}

Usage:
  getmcp serve                        Start the MCP server on stdio (what agents run)
  getmcp setup --agent <id>[,<id>]    Register getmcp with an agent (backs up its config first)
  getmcp setup --detect               List agents found on this machine and getmcp's status in each
  getmcp setup --print                Print the server command and config snippets for any MCP client
  getmcp uninstall --agent <id>|--all Remove getmcp from agent configs
  getmcp uninstall --all --purge      ...and delete the getmcp folder (default ~/.getmcp)
  getmcp update [--check] [--ref <tag>]
                                   Update to the newest release, rebuild and run doctor
  getmcp doctor [--json]              Health check: build, tools, a real MCP round trip, agent configs
  getmcp list [--all] [--json]        List tools (--all includes categories disabled by GETMCP_CATEGORIES)
  getmcp run <tool> [--args '<json>'] [--json]
                                   Run a tool without MCP; --json prints machine-readable output
  getmcp engine status|install|remove ai [--model quality|fast]
                                   Optional AI engine for image_background method "ai"
  getmcp engine status|install|update|remove yt-dlp
                                   Optional downloader for media_download
  getmcp engine status|install|remove ocr [--lang eng,hin,mar,tam]
                                   Optional OCR engine and languages for the ocr tool
  getmcp engine status|install|remove subtitles [--model balanced|best]
                                   Optional speech engine (Whisper) for the subtitles tool
  getmcp engine status|install|remove stems [--model htdemucs|vocals_best]
                                   Optional audio stem engine (HT-Demucs) for audio_separate
  getmcp version | getmcp help

Options for setup/uninstall: --dry-run shows what would change without writing anything.

Agents: ${ADAPTERS.map((a) => a.id).join(', ')}
        (any other MCP client: getmcp setup --print)
Environment: GETMCP_CATEGORIES=text,dev,...  limits which tool categories load.
Source: ${REPO_URL}`;

function fail(msg: string, code = 1): never {
  process.stderr.write(`getmcp: ${msg}\n`);
  process.exit(code);
}

function printOutcomes(outcomes: SetupOutcome[]) {
  for (const o of outcomes) {
    process.stdout.write(`${o.ok ? '✓' : '✗'} ${o.agent}: ${o.message}${o.backup ? `\n    backup: ${o.backup}` : ''}\n`);
  }
}

async function cmdSetup(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      agent: { type: 'string' },
      detect: { type: 'boolean', default: false },
      print: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (values.print) {
    process.stdout.write(printConfig() + '\n');
    return;
  }
  if (values.detect) {
    for (const a of ADAPTERS) {
      let state: string;
      try {
        const reg = a.status(process.env);
        state = reg.registered ? `getmcp registered (${reg.location})` : a.detect(process.env) ? 'installed, getmcp not registered' : 'not detected';
      } catch (err) {
        state = `config problem: ${(err as Error).message}`;
      }
      process.stdout.write(`${a.id.padEnd(15)} ${state}\n`);
    }
    process.stdout.write('\nOther MCP clients: run `getmcp setup --print` and add the snippet to their MCP config.\n');
    return;
  }
  if (!values.agent) fail('setup needs --agent <id>, --detect or --print. See `getmcp help`.');
  const spec = serverSpec();
  const outcomes: SetupOutcome[] = [];
  for (const id of values.agent.split(',').map((s) => s.trim()).filter(Boolean)) {
    const adapter = findAdapter(id);
    if (!adapter) {
      outcomes.push({
        agent: id,
        ok: false,
        changed: false,
        message: `Unknown agent "${id}" (known: ${ADAPTERS.map((a) => a.id).join(', ')}). For other clients run \`getmcp setup --print\` and add the printed server to its MCP config.`,
      });
      continue;
    }
    try {
      outcomes.push(adapter.install(spec, process.env, { dryRun: values['dry-run'] }));
    } catch (err) {
      outcomes.push({ agent: id, ok: false, changed: false, message: (err as Error).message });
    }
  }
  printOutcomes(outcomes);
  if (outcomes.some((o) => o.changed)) process.stdout.write('\nRestart the agent (or reload its MCP servers) to load getmcp, then call the getmcp_ping tool.\n');
  if (outcomes.some((o) => !o.ok)) process.exitCode = 1;
}

async function cmdUninstall(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      agent: { type: 'string' },
      all: { type: 'boolean', default: false },
      purge: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  if (values.purge && !values.all) fail('--purge deletes getmcp itself, so it needs --all (remove getmcp from every agent first).');
  const targets = values.all ? ADAPTERS : (values.agent ?? '').split(',').filter(Boolean).map((id) => findAdapter(id.trim()) ?? fail(`Unknown agent "${id}".`));
  if (targets.length === 0) fail('uninstall needs --agent <id> or --all.');
  const outcomes = targets.map((a) => {
    try {
      return a.uninstall(process.env, { dryRun: values['dry-run'] });
    } catch (err) {
      return { agent: a.id, ok: false, changed: false, message: (err as Error).message };
    }
  });
  // With --all, skip the agents getmcp was never registered with.
  const relevant = values.all ? outcomes.filter((o) => o.changed || !o.ok || o.message.startsWith('Would')) : outcomes;
  printOutcomes(relevant);
  if (relevant.length === 0) process.stdout.write('getmcp was not registered with any agent.\n');
  if (outcomes.some((o) => !o.ok)) {
    process.exitCode = 1;
    if (values.purge) return void process.stdout.write('\nNot deleting getmcp because some agents still point at it; fix the errors above and run again.\n');
  }
  if (values.purge) {
    const res = purge(process.env, values['dry-run']);
    process.stdout.write(`${res.ok ? '✓' : '✗'} files: ${res.message}\n`);
    if (!res.ok) process.exitCode = 1;
  } else if (values.all) {
    process.stdout.write('\nTo delete the getmcp files too, run `getmcp uninstall --all --purge`.\n');
  }
}

async function cmdUpdate(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { ref: { type: 'string' }, check: { type: 'boolean', default: false }, force: { type: 'boolean', default: false } },
  });
  try {
    const res = update({ ref: values.ref, check: values.check, force: values.force, log: (l) => process.stdout.write(`getmcp update: ${l}\n`) });
    process.stdout.write(`${res.message}\n`);
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    fail((err as Error).message);
  }
}

async function cmdList(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { all: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } } });
  const tools = values.all ? allTools() : enabledTools();
  if (values.json) {
    const out = tools.map((t) => ({ name: t.name, title: t.title, category: t.category, description: t.description, example: t.example }));
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }
  for (const t of tools) process.stdout.write(`${t.name.padEnd(16)} [${t.category}] ${t.description}\n`);
}

async function cmdRun(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { args: { type: 'string', default: '{}' }, json: { type: 'boolean', default: false } },
  });
  const name = positionals[0] ?? fail('run needs a tool name. See `getmcp list`.');
  const tool = findTool(name) ?? fail(`Unknown tool "${name}". See \`getmcp list\`.`);
  let raw: unknown;
  try {
    raw = JSON.parse(values.args);
  } catch {
    fail('--args must be a JSON object, e.g. --args \'{"text":"hi"}\'');
  }
  try {
    // Long runs (transcription) report progress; show it on the terminal, not in the output.
    const progress = process.stderr.isTTY ? (done: number, total: number, message: string) => process.stderr.write(`\r${message} (${Math.round((done / Math.max(total, 1e-9)) * 100)}%)\x1b[K`) : undefined;
    const result = await runTool(tool, raw, { progress }).finally(() => { closeOcr(); closeSubtitles(); closeStems(); if (progress) process.stderr.write('\r\x1b[K'); });
    process.stdout.write(values.json ? JSON.stringify({ ok: true, text: result.text, data: result.data ?? null }, null, 2) + '\n' : result.text + '\n');
  } catch (err) {
    if (values.json) process.stdout.write(JSON.stringify({ ok: false, error: (err as Error).message }) + '\n');
    fail((err as Error).message);
  }
}

async function cmdOcr(action: string | undefined, lang: string | undefined) {
  if (!action || !['status', 'install', 'remove'].includes(action)) fail('usage: getmcp engine status|install|remove ocr [--lang eng,hin,mar,tam]');
  const langs = lang ? lang.split(',').map((l) => l.trim().toLowerCase()).filter(Boolean) : undefined;
  if (action === 'status') {
    const s = ocrStatus();
    process.stdout.write(`OCR engine (${s.dir})\n  tesseract.js: ${s.runtime ? 'installed' : 'not installed'}\n  Languages: ${s.languages.length ? s.languages.map((l) => `${l} (${langName(l)})`).join(', ') : 'none'}\n  Others on request: ${Object.keys(OCR_LANGUAGES).filter((l) => !s.languages.includes(l)).join(', ')}\n`);
    return;
  }
  if (action === 'remove') {
    process.stdout.write(removeOcr(langs) ? `Removed ${langs ? langs.map(langName).join(', ') : 'the OCR engine'}.\n` : 'Nothing to remove.\n');
    return;
  }
  try {
    const done = await ensureOcr(langs ?? DEFAULT_LANGS, { install: true, log: (m) => process.stdout.write(`${m}\n`) });
    process.stdout.write(done.length ? `Installed: ${done.join(', ')}.\n` : 'Already installed.\n');
  } catch (e) {
    fail((e as Error).message);
  }
}

async function cmdYtdlp(action: string | undefined) {
  if (!action || !['status', 'install', 'update', 'remove'].includes(action)) fail('usage: getmcp engine status|install|update|remove yt-dlp');
  if (action === 'status') {
    const s = ytdlpStatus();
    const using = s.using ? `yt-dlp ${s.using.version} from ${s.using.source === 'engine' ? 'getmcp' : s.using.source}` : 'none found';
    process.stdout.write(`Downloader (${s.dir})\n  getmcp's copy: ${s.installed ? `installed${s.version ? ` (${s.version})` : ''}` : 'not installed'}${s.unsupported ? ` (${s.unsupported})` : ''}\n  In use: ${using}\n`);
    return;
  }
  if (action === 'remove') {
    process.stdout.write(removeYtdlp() ? "Removed getmcp's copy of yt-dlp.\n" : "getmcp's copy of yt-dlp is not installed.\n");
    return;
  }
  const before = ytdlpStatus();
  if (action === 'install' && before.installed) {
    process.stdout.write(`Already installed (${before.version ?? 'unknown version'}). Use \`getmcp engine update yt-dlp\` for the newest.\n`);
    return;
  }
  const v = await installYtdlp((m) => process.stdout.write(`${m}\n`));
  process.stdout.write(before.version === v ? `yt-dlp ${v} is already the newest.\n` : `Installed yt-dlp ${v}.\n`);
}

async function cmdSubtitles(action: string | undefined, modelName: string | undefined) {
  if (!action || !['status', 'install', 'remove'].includes(action)) fail('usage: getmcp engine status|install|remove subtitles [--model balanced|best]');
  const model = modelName === undefined ? undefined : WHISPER_MODELS[modelName as keyof typeof WHISPER_MODELS] ?? fail('--model must be balanced or best.');
  if (action === 'status') {
    const s = subtitlesStatus();
    process.stdout.write(`Speech engine (${s.dir})\n  transformers.js: ${s.runtime ? 'installed' : 'not installed'}${s.unsupported ? ` (${s.unsupported})` : ''}\n${Object.values(WHISPER_MODELS).map((m) => `  ${m.id} model: ${s.models[m.id] ? 'installed' : 'not installed'} (${m.about}, ${Math.round(modelBytes(m) / 1e6)} MB)`).join('\n')}\n`);
    return;
  }
  if (action === 'remove') {
    process.stdout.write(removeSubtitles(model) ? `Removed ${model ? `the ${model.id} model` : 'the speech engine'}.\n` : 'Nothing to remove.\n');
    return;
  }
  const done = await ensureSubtitles([model ?? WHISPER_MODELS.balanced], { install: true, log: (m) => process.stdout.write(`${m}\n`) });
  process.stdout.write(done.length ? `Installed: ${done.join(', ')}.\n` : 'Already installed.\n');
}

async function cmdStems(action: string | undefined, modelName: string | undefined) {
  if (!action || !['status', 'install', 'remove'].includes(action)) fail('usage: getmcp engine status|install|remove stems [--model htdemucs|vocals_best]');
  const model = modelName === undefined ? undefined : STEM_MODELS[modelName as keyof typeof STEM_MODELS] ?? fail('--model must be htdemucs or vocals_best.');
  if (action === 'status') {
    const s = stemsStatus();
    process.stdout.write(`Stem engine (${s.dir})\n  ONNX Runtime: ${s.runtime ? 'installed' : 'not installed'}${s.unsupported ? ` (${s.unsupported})` : ''}\n${Object.values(STEM_MODELS).map((m) => `  ${m.id} model: ${s.models[m.id] ? 'installed' : 'not installed'} (${m.about})`).join('\n')}\n`);
    return;
  }
  if (action === 'remove') {
    process.stdout.write(removeStems(model) ? `Removed ${model ? `the ${model.id} model` : 'the stem engine'}.\n` : 'Nothing to remove.\n');
    return;
  }
  const done = await ensureStems(model ?? STEM_MODELS.htdemucs, { install: true, log: (m) => process.stdout.write(`${m}\n`) });
  process.stdout.write(done.length ? `Installed: ${done.join(', ')}.\n` : 'Already installed.\n');
}

async function cmdEngine(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { model: { type: 'string', default: 'quality' }, lang: { type: 'string' } } });
  const [action, name] = positionals;
  if (name === 'yt-dlp') return cmdYtdlp(action);
  if (name === 'ocr') return cmdOcr(action, values.lang);
  if (name === 'subtitles') return cmdSubtitles(action, argv.some((x) => x.startsWith('--model')) ? values.model : undefined);
  if (name === 'stems') return cmdStems(action, argv.some((x) => x.startsWith('--model')) ? values.model : undefined);
  if (!action || !['status', 'install', 'remove'].includes(action) || (name && name !== 'ai')) fail('usage: getmcp engine status|install|remove ai [--model quality|fast], or getmcp engine status|install|update|remove yt-dlp, or getmcp engine status|install|remove ocr, or getmcp engine status|install|remove subtitles [--model balanced|best], or getmcp engine status|install|remove stems [--model htdemucs|vocals_best]');
  if (action === 'status') {
    const s = engineStatus();
    process.stdout.write(`AI engine (${s.dir})\n  ONNX Runtime: ${s.runtime ? 'installed' : 'not installed'}${s.unsupported ? ` (${s.unsupported})` : ''}\n${Object.values(AI_MODELS).map((m) => `  ${m.id} model: ${s.models[m.id] ? 'installed' : 'not installed'} (${m.about})`).join('\n')}\n`);
    return;
  }
  if (action === 'remove') {
    process.stdout.write(removeEngine() ? 'Removed the AI engine.\n' : 'The AI engine is not installed.\n');
    return;
  }
  const model = AI_MODELS[values.model as keyof typeof AI_MODELS] ?? fail('--model must be quality or fast.');
  const done = await ensureEngine(model, { install: true, log: (m) => process.stdout.write(`${m}\n`) });
  process.stdout.write(done.length ? `Installed: ${done.join(', ')}.\n` : 'Already installed.\n');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case undefined:
      // `npx getmcp` with no arguments, launched by an MCP client (stdin is a pipe): serve.
      if (!process.stdin.isTTY) return serveStdio();
      process.stdout.write(HELP + '\n');
      return;
    case 'serve':
      return serveStdio();
    case 'setup':
      return cmdSetup(rest);
    case 'uninstall':
      return cmdUninstall(rest);
    case 'update':
      return cmdUpdate(rest);
    case 'doctor': {
      const checks = await runDoctor();
      process.stdout.write((rest.includes('--json') ? JSON.stringify(checks, null, 2) : formatChecks(checks)) + '\n');
      if (checks.some((c) => c.status === 'fail')) process.exitCode = 1;
      return;
    }
    case 'list':
      return cmdList(rest);
    case 'run':
      return cmdRun(rest);
    case 'engine':
      return cmdEngine(rest);
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(version() + '\n');
      return;
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP + '\n');
      return;
    default:
      fail(`unknown command "${cmd}". See \`getmcp help\`.`);
  }
}

main().catch((err) => fail((err as Error).stack ?? String(err)));
