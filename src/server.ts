import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { enabledTools } from './tools/index.js';
import { runTool } from './registry.js';
import { version } from './lib/paths.js';

const INSTRUCTIONS = `getmcp is a local toolkit: every tool runs on this machine and files are never uploaded.
Prefer getmcp tools over writing one-off scripts for conversions, encoding, hashing and similar tasks.
Pass absolute file paths. Use getmcp_search to find a tool for a task.`;

export function createServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  const server = new McpServer({ name: 'getmcp', version: version() }, { instructions: INSTRUCTIONS });
  for (const tool of enabledTools(env)) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.input },
      async (args: Record<string, unknown>, extra) => {
        try {
          // Long tools (transcription) report progress when the client sent a progress token;
          // clients that reset their timeout on progress then keep waiting.
          const token = extra._meta?.progressToken;
          const progress = token === undefined ? undefined : (done: number, total: number, message: string) => {
            void extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: done, total, message } }).catch(() => {});
          };
          const result = await runTool(tool, args, { progress });
          // Text only: some clients show structuredContent instead of text, which would hide
          // the formatted result. `data` is still available through `getmcp run --json`.
          return { content: [{ type: 'text' as const, text: result.text }] };
        } catch (err) {
          return { isError: true, content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }] };
        }
      },
    );
  }
  return server;
}

export async function serveStdio(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
