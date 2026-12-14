// Per-call state for one tool run: its arguments, notes to add to its result, and what the PDFs
// it opened were protected with (so PDFs it writes can be protected the same way).
import { AsyncLocalStorage } from 'node:async_hooks';

export interface PdfProtection {
  file: string;
  /** Password needed to open the file; '' when it opens freely (restrictions only). */
  userPassword: string;
  /** Raw /P permission flags from the encryption dictionary. */
  flags: number;
}

export interface RunContext {
  args: Record<string, unknown>;
  notes: string[];
  protections: PdfProtection[];
  /** One generated owner password per run, shared by every file the run writes. */
  ownerPassword?: string;
  /** Sends progress to the caller (MCP progress notifications, or stderr in the CLI), when it asked for it. */
  progress?: (done: number, total: number, message: string) => void;
}

export const runContext = new AsyncLocalStorage<RunContext>();

/** Add a line to the current tool result (once). */
export function addNote(note: string): void {
  const ctx = runContext.getStore();
  if (ctx && !ctx.notes.includes(note)) ctx.notes.push(note);
}

/** Report progress on a long run (e.g. transcription). Does nothing when the caller did not ask for it. */
export function reportProgress(done: number, total: number, message: string): void {
  try {
    runContext.getStore()?.progress?.(done, total, message);
  } catch {
    /* progress is best effort */
  }
}
