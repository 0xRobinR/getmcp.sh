import { z } from 'zod';
import { type RunContext, runContext } from './lib/run-context.js';

export const CATEGORIES = [
  'meta',
  'text',
  'dev',
  'data',
  'security',
  'utilities',
  'design',
  'image',
  'pdf',
  'media',
  'files',
  'office',
  'business',
  'social',
] as const;

export type Category = (typeof CATEGORIES)[number];

export interface ToolResult {
  /** Human-readable result. This is what the agent reads. */
  text: string;
  /** Optional machine-readable result, returned as structured content and by `getmcp run --json`. */
  data?: Record<string, unknown>;
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  category: Category;
  description: string;
  input: S;
  /** Example arguments, used by `getmcp doctor` as a smoke test and shown by `getmcp_search`. */
  example: z.infer<z.ZodObject<S>>;
  /** True if the tool talks to the network; `getmcp doctor` skips its self-test. */
  network?: boolean;
  /** Why the tool cannot run on this machine (e.g. Node too old), or undefined if it can. Doctor skips its self-test. */
  unavailable?: () => string | undefined;
  /**
   * Arguments for the self-test when `example` cannot run as is (it names the user's files).
   * Gets a fresh temporary folder for outputs; bundled samples live in `data/samples`.
   */
  selftest?: (tmpDir: string) => Record<string, unknown>;
  run(args: z.infer<z.ZodObject<S>>): ToolResult | Promise<ToolResult>;
}

/** Identity helper that keeps argument types inferred from the schema. */
export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

export type AnyTool = ToolDef<z.ZodRawShape>;

/**
 * Parse GETMCP_CATEGORIES (comma separated). Meta tools are always enabled.
 * Unset or empty means every category.
 */
export function enabledCategories(env: NodeJS.ProcessEnv = process.env): Set<Category> {
  const raw = env.GETMCP_CATEGORIES?.trim();
  if (!raw) return new Set(CATEGORIES);
  const picked = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is Category => (CATEGORIES as readonly string[]).includes(s));
  return new Set<Category>(['meta', ...picked]);
}

/** Validate raw arguments against the tool's schema (applying defaults), then run it. */
export async function runTool(tool: AnyTool, raw: unknown, o: { progress?: RunContext['progress'] } = {}): Promise<ToolResult> {
  const parsed = z.object(tool.input).safeParse(raw ?? {});
  if (!parsed.success) throw new Error(`Invalid arguments for ${tool.name}:\n${z.prettifyError(parsed.error)}`);
  const ctx: RunContext = { args: parsed.data as Record<string, unknown>, notes: [], protections: [], progress: o.progress };
  return runContext.run(ctx, async () => {
    const result = await tool.run(parsed.data as never);
    if (ctx.notes.length) result.text = `${result.text}\n${ctx.notes.join('\n')}`;
    return result;
  });
}

/** Arguments `getmcp doctor` and the tests use to smoke-test a tool. */
export function selfTestArgs(tool: AnyTool, tmpDir: string): unknown {
  return tool.selftest ? tool.selftest(tmpDir) : tool.example;
}
