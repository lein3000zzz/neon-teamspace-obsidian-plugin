/** What a sync did and what it will make, in words, for a notice and the first sync's question. */

import type { FirstSyncPlan, SyncResult } from "./result";

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A size in bytes as people read it. */
export function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The question a device's first sync asks. */
export function planText(plan: FirstSyncPlan): string {
  const parts = [
    `The first sync will write ${count(plan.notes, "note", "notes")} and download ${count(plan.attachments, "attachment", "attachments")}, about ${size(plan.bytes)}.`,
  ];
  if (plan.existing > 0) {
    parts.push(
      `The folder holds ${count(plan.existing, "note", "notes")} already: those that match their page are taken in, and the others are kept in the conflicts folder.`,
    );
  }
  return parts.join(" ");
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
  if (result.errors.length > 0) parts.push(count(result.errors.length, "problem", "problems"));
  return parts.length === 0 ? "Everything is in sync." : `Synced: ${parts.join(", ")}.`;
}
