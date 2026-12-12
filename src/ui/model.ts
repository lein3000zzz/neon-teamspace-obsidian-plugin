/**
 * What the panel, the status bar and the first sync's question say, in words, from the
 * controller's state. Pure, for the tests: nothing here touches Obsidian.
 */

import type { MergeConflictKind } from "../api/types";
import type { AskChoice } from "../sync/engine";
import { isNote, nameOf, parentOf, within } from "../sync/paths";
import type { FirstSyncPlan, SavingNote, SyncMode, SyncProgress } from "../sync/result";
import type { AskItem, StoredConflict } from "../sync/state";
import type { IncomingKind, LocalChange, LocalKind } from "../sync/status";
import { size } from "../sync/summary";
import type { PanelState } from "./controller";

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** A moment as the status bar tells it: the time today, else the day and the time. */
export function when(at: number, now: number): string {
  const date = new Date(at);
  const today = new Date(now);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === today.toDateString()) return time;
  const day = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return date.getFullYear() === today.getFullYear()
    ? `${day}, ${time}`
    : `${day} ${date.getFullYear()}`;
}

/**
 * What a sync is doing, as it runs, in three parts: the words, how far it is, which changes at
 * every step and is not read out, and the ellipsis.
 */
export function progressParts(
  mode: SyncMode,
  progress: SyncProgress | null,
): [string, string, string] {
  const start = mode === "pull" ? "Pulling" : mode === "push" ? "Pushing" : "Syncing";
  if (progress === null) return [start, "", "…"];
  const counted = progress.total > 1 ? ` ${progress.done} of ${progress.total}` : "";
  switch (progress.phase) {
    case "list":
      return [`${start}: listing Neon's pages`, counted, "…"];
    case "scan":
      return [`${start}: reading the vault`, "", "…"];
    case "pull":
      return [`${start}: reading pages`, counted, "…"];
    case "push":
      return [`${start}: sending`, counted, "…"];
    case "done":
      return [`${start}: finishing`, "", "…"];
  }
}

/** What a sync is doing, as it runs. */
export function progressText(mode: SyncMode, progress: SyncProgress | null): string {
  return progressParts(mode, progress).join("");
}

/** How many things wait for the person: questions, and conflicts not yet dismissed. */
export function attention(state: PanelState): number {
  return state.ask.length + state.conflicts.length;
}

/** The status bar's text, and the longer label a screen reader and the tooltip give. */
export function statusText(state: PanelState, now: number): { text: string; label: string } {
  if (state.running !== null) {
    const [words, count, tail] = progressParts(state.running.mode, state.progress);
    // The step alone, as it is written, Neon's name and all: "Neon: listing Neon's pages…".
    const colon = words.indexOf(": ");
    const step =
      colon < 0 ? words.charAt(0).toLowerCase() + words.slice(1) : words.slice(colon + 2);
    return { text: `Neon: ${step}${count}${tail}`, label: `${words}${count}${tail}` };
  }
  if (state.blocker !== null) return { text: "Neon: not syncing", label: state.blocker };
  const waiting = attention(state);
  const extra = waiting > 0 ? `, ${waiting} to look at` : "";
  const failed = state.last !== null && !state.last.result.ran;
  if (failed) {
    const reason = state.last!.result.errors[0]?.message ?? "The sync did not run.";
    return { text: `Neon: not synced${extra}`, label: reason };
  }
  if (state.lastSync === null) {
    return {
      text: `Neon: not synced yet${extra}`,
      label: "Open the Neon panel to sync for the first time.",
    };
  }
  const at = when(state.lastSync, now);
  return {
    text: `Neon: synced ${at}${extra}`,
    label: `Last synced with Neon at ${at}.${waiting > 0 ? ` ${count(waiting, "thing waits", "things wait")} for you in the Neon panel.` : ""}`,
  };
}

/** The line at the top of the panel in the parts `progressParts` gives. */
export function panelStatusParts(state: PanelState, now: number): [string, string, string] {
  if (state.running !== null) return progressParts(state.running.mode, state.progress);
  return [panelStatus(state, now), "", ""];
}

/** The line at the top of the panel: what runs, or when the last sync was. */
export function panelStatus(state: PanelState, now: number): string {
  if (state.running !== null) return progressText(state.running.mode, state.progress);
  if (state.blocker !== null) return state.blocker;
  const stopped = state.last !== null && !state.last.result.ran ? state.last.result.errors : [];
  if (stopped.length > 0) return `The last sync did not run: ${stopped[0]!.message}`;
  if (state.lastSync === null) return "Not synced yet. Sync to bring Neon's pages in.";
  return `Last synced ${when(state.lastSync, now)}.`;
}

const LOCAL_WORDS: Record<LocalKind, string> = {
  created: "new",
  changed: "changed",
  renamed: "renamed",
  moved: "moved",
  deleted: "deleted",
  missing: "missing",
  "moved-out": "moved out",
};

const INCOMING_WORDS: Record<IncomingKind, string> = {
  created: "new",
  changed: "changed",
  renamed: "renamed",
  moved: "moved",
  trashed: "trashed",
  removed: "out of reach",
};

/** The word for how a note changed here. */
export function localWord(kind: LocalKind): string {
  return LOCAL_WORDS[kind];
}

/** The word for how a page changed in Neon. */
export function incomingWord(kind: IncomingKind): string {
  return INCOMING_WORDS[kind];
}

/** A line under a change here that needs one: what the sync will do with it. */
export function localDetail(change: LocalChange): string | null {
  if (change.kinds.includes("deleted")) {
    if (change.asks === "sub-pages")
      return "Deleted. Its page has sub-pages, so the sync asks before trashing anything in Neon.";
    if (change.asks === "folder")
      return "Deleted with its folder. The sync asks about each note before trashing anything in Neon.";
    if (change.asks === "many")
      return "One of more than three notes deleted at once. The sync asks about each before trashing anything in Neon.";
    return "Deleted. The next sync trashes its page in Neon. To keep the page, put the note back before you sync.";
  }
  if (change.kinds.includes("missing"))
    return "Gone without a delete Obsidian saw. The next sync asks what to do.";
  if (change.kinds.includes("moved-out"))
    return "Moved out of Neon's folder, so it stops syncing. The next sync asks about its page.";
  if (change.from !== undefined && change.kinds.includes("moved"))
    return `From ${parentOf(change.from)}`;
  if (change.from !== undefined && change.kinds.includes("renamed"))
    return `Was ${nameOf(change.from).replace(/\.md$/i, "")}`;
  return null;
}

/** Why the last sync left a note alone as Obsidian was writing it, and what happens next. */
export function savingText(note: SavingNote): string {
  if (note.why === "saving")
    return "Obsidian was saving this note as the sync reached it. The next sync takes it in.";
  if (note.why === "busy")
    return "Obsidian was busy reading and writing files for too long as the sync reached this note, so the sync could not tell whether a save of it was still to come. The next sync takes it in.";
  return "Obsidian still marks this note as being saved, and the sync cannot tell whether it is. Another plugin may be holding the save back, or Obsidian 1.12 and earlier left the mark after two saves of the note at once. The note syncs once Obsidian is done saving it, or after you restart Obsidian.";
}

/** A note's name without `.md`, and the folder it is in. */
export function splitPath(path: string): { name: string; folder: string } {
  return { name: nameOf(path).replace(/\.md$/i, ""), folder: parentOf(path) };
}

const BLOCK_CONFLICTS: Record<MergeConflictKind, string> = {
  changed:
    "Changed here and in Neon. The page keeps both versions, Neon's first, and a comment flags them.",
  deleted_in_copy: "Deleted here and changed in Neon. Neon's version stays, with a comment.",
  deleted_in_page: "Changed here and deleted in Neon. Your version is back, with a comment.",
};

/** What happened in a conflict, in a sentence or two. */
export function conflictText(conflict: StoredConflict): string {
  if (conflict.kind === "block") return BLOCK_CONFLICTS[conflict.conflict];
  switch (conflict.reason) {
    case "no-base":
      return "There was no earlier version to merge on. Your version is in the conflicts folder, and the note has Neon's.";
    case "base-unrelated":
      return "Neon found the note's earlier version belongs to another page. Your version is in the conflicts folder, and the note has Neon's.";
    case "view-only":
      return "You may only view this page in Neon. Your changes are in the conflicts folder, and the note has Neon's version.";
    case "trashed":
      return "The page went to Neon's trash while you changed the note. Your version is in the conflicts folder.";
    case "gone":
      return "The page is gone from Neon, or out of your reach, while you changed the note. Your version is in the conflicts folder.";
    case "renamed-both":
      return "Renamed or moved here and in Neon. Neon's name and place stand.";
    case "stale":
      return "The note went back to a text Neon has since replaced, as a backup or an editor left open would. Your version is in the conflicts folder, and the note has Neon's. If you meant it, send your version.";
  }
}

/** What trashing a page with sub-pages does too, for a question that offers it. */
function subPagesText(item: AskItem): string {
  if (item.kind === "unmatched" || (item.subPages ?? 0) === 0) return "";
  const n = item.subPages!;
  return ` Its page has ${n === 1 ? "a sub-page" : `${n} sub-pages`} in Neon, which trashing it trashes too, with their notes here.`;
}

/** The question an item of the ask list asks. */
export function askText(item: AskItem): string {
  switch (item.kind) {
    case "missing":
      return `The note is gone, without a delete Obsidian saw.${subPagesText(item)} Trash the page in Neon, bring the note back, or stop syncing it?`;
    case "deleted-parent":
      return `You deleted the note.${subPagesText(item) || " Its page has sub-pages in Neon, which trashing it trashes too, with their notes here."}`;
    case "deleted":
      return `${item.why === "folder" ? "You deleted this note with its folder." : "You deleted more than three notes at once, this one among them."}${subPagesText(item)} Trash its page in Neon, for everyone, bring the note back, or stop syncing it?`;
    case "moved-out":
      return `You moved this note out of Neon's folder, so it no longer syncs.${subPagesText(item)} Bring Neon's copy back into Neon's folder (your moved note stays yours), leave the page in Neon, or trash it?`;
    case "unmatched":
      return "This device had no record of this note, and no page in Neon holds what it does. It may be a note of a page renamed, moved or trashed in Neon since, or one never synced. Make a page of it?";
  }
}

/** The three answers to an item of the ask list, the one that trashes last. */
export function askChoices(item: AskItem): Array<{ choice: AskChoice; label: string }> {
  const trash =
    item.kind === "deleted-parent" || (item.kind !== "unmatched" && (item.subPages ?? 0) > 0)
      ? "Trash with sub-pages"
      : "Trash in Neon";
  switch (item.kind) {
    case "missing":
    case "deleted-parent":
    case "deleted":
      return [
        { choice: "restore", label: "Restore the note" },
        { choice: "unlink", label: "Stop syncing" },
        { choice: "trash", label: trash },
      ];
    case "moved-out":
      return [
        { choice: "keep", label: "Leave the page in Neon" },
        { choice: "restore", label: "Bring Neon's copy back" },
        { choice: "trash", label: trash },
      ];
    case "unmatched":
      return [
        { choice: "restore", label: "Make a page" },
        { choice: "keep", label: "Leave it out of Neon" },
      ];
  }
}

/** The first sync's question, line by line. */
export function planRows(plan: FirstSyncPlan): Array<{ label: string; value: string }> {
  const rows = [
    { label: "Notes to write", value: String(plan.notes) },
    { label: "Attachments to download", value: String(plan.attachments) },
    { label: "Size", value: `About ${size(plan.bytes)}` },
  ];
  if (plan.existing > 0) rows.push({ label: "Notes already here", value: String(plan.existing) });
  return rows;
}

/** The first sync's question: for the device, or for workspaces chosen later. */
export function planTitle(plan: FirstSyncPlan): string {
  return plan.first
    ? "First sync with Neon"
    : `Sync ${plan.workspaces.join(", ")} for the first time?`;
}

/** What the first sync's question says beside its numbers. */
export function planNote(plan: FirstSyncPlan): string {
  const parts = plan.first
    ? ["Nothing is written until you choose Sync. The first sync sends nothing to Neon."]
    : [
        `Nothing is written in ${plan.workspaces.join(", ")} until you choose Sync, and nothing is sent to ${plan.workspaces.length === 1 ? "it" : "them"} this time.`,
        "Leave out skips only these: this sync goes on with the other workspaces, and the next sync asks again.",
      ];
  if (plan.existing > 0) {
    parts.push(
      `Notes already here that hold what their page does are taken in. Where a note differs from its page, your version goes to ${plan.conflicts} and the note takes Neon's. Notes Neon has no page for wait for your answer in the panel.`,
    );
  }
  return parts.join(" ");
}

/** An entry of a context menu: a file or a folder. */
export interface MenuEntry {
  path: string;
  folder: boolean;
}

/**
 * What "Sync this only" syncs for the entries a context menu is for: the notes and folders in
 * the root folder, or null when none is.
 */
export function menuScope(entries: readonly MenuEntry[], root: string): string[] | null {
  const chosen = entries
    .filter((entry) => entry.folder || isNote(entry.path))
    .map((entry) => entry.path)
    .filter((path) => within(path, root) || within(root, path));
  return chosen.length === 0 ? null : chosen;
}
