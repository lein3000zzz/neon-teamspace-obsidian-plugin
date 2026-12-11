/** What a sync did, in words, for a notice, and sizes as people read them. */

import type { SyncResult } from "./result";

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A size in bytes as people read it. */
export function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One line on what a sync did. */
export function resultText(result: SyncResult): string {
  if (!result.ran) return result.errors[0]?.message ?? "Nothing was synced.";
  const parts: string[] = [];
  if (result.pulled.length > 0)
    parts.push(`${count(result.pulled.length, "change", "changes")} from Neon`);
  if (result.pushed.length > 0)
    parts.push(`${count(result.pushed.length, "change", "changes")} to Neon`);
  if (result.conflicts.length > 0)
    parts.push(count(result.conflicts.length, "conflict", "conflicts"));
  if (result.ask.length > 0)
    parts.push(`${count(result.ask.length, "question", "questions")} for you`);
  if (result.waiting.length > 0)
    parts.push(`${count(result.waiting.length, "note waits", "notes wait")} for the next sync`);
  if (result.errors.length > 0) parts.push(count(result.errors.length, "problem", "problems"));
  const left =
    result.skipped.length === 0
      ? ""
      : ` Left out ${result.skipped.join(", ")}; the next sync asks again.`;
  return `${parts.length === 0 ? "Everything is in sync." : `Synced: ${parts.join(", ")}.`}${left}`;
}
