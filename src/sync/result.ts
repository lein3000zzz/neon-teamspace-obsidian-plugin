/** What a sync did, as the panel and the notices tell it, and its progress as it runs. */

import type { MergeConflictKind } from "../api/types";
import type { AskItem } from "./state";

/** What a sync does: both ways, or one. */
export type SyncMode = "sync" | "pull" | "push";

/** A change Neon made that reached a note. */
export interface PulledChange {
  pageId: string;
  path: string;
  kind: "created" | "updated" | "renamed" | "moved" | "trashed";
  /** For a rename or move, where the note was. */
  from?: string;
}

/** A change of the vault's that reached Neon. */
export interface PushedChange {
  pageId: string;
  path: string;
  kind: "created" | "merged" | "renamed" | "moved" | "trashed";
  /** For a merge: the blocks it changed in place, added, removed and moved. */
  blocks?: { changed: number; added: number; removed: number; moved: number };
}

/** A block a merge found changed in Neon and in the note, each another way. */
export interface BlockConflict {
  kind: "block";
  pageId: string;
  path: string;
  conflict: MergeConflictKind;
  blockId: string;
  /** The thread of comments flagging it in Neon, when one was started. */
  threadId: string | null;
}

/**
 * A note whose own version went to the conflicts folder, its place taken by Neon's: there was
 * no base to merge it on, Neon refused the base as another page's, the person may only view the
 * page, the page went to the trash or out of reach, or both renamed it.
 */
export interface CopyConflict {
  kind: "copy";
  pageId: string;
  path: string;
  /** Where the note's version was kept; absent for a rename both made, which keeps nothing. */
  copy?: string;
  /**
   * For an older text come back, the note as the sync then wrote it, Neon's version: what the
   * person's version is sent over later, keeping what came after it.
   */
  written?: string;
  reason:
    "no-base" | "base-unrelated" | "view-only" | "trashed" | "gone" | "renamed-both" | "stale";
}

export type SyncConflict = BlockConflict | CopyConflict;

/** Something the sync could not do. */
export interface SyncError {
  message: string;
  path?: string;
  pageId?: string;
  /** Neon's error code, when Neon refused. */
  code?: string;
}

/** What one sync did. */
export interface SyncResult {
  mode: SyncMode;
  /** False when the sync did not run: this device does not sync, or the first sync was declined. */
  ran: boolean;
  pulled: PulledChange[];
  pushed: PushedChange[];
  conflicts: SyncConflict[];
  /** What the person is asked about, this sync's and the earlier ones' still open. */
  ask: AskItem[];
  errors: SyncError[];
  attachments: { downloaded: number; uploaded: number };
  /** Notes changed here that a pull left alone: the next push sends them. */
  waiting: string[];
  /** The notes among those waiting that the sync left alone as Obsidian was writing them. */
  saving: SavingNote[];
  /** Workspaces chosen later that the person left out of this sync: the next asks again. */
  skipped: string[];
}

/**
 * A note the sync left alone as Obsidian was, or may have been, writing it: `saving` while
 * Obsidian saved it; `marked` while Obsidian marked it as being written and the sync could not
 * tell whether it was, as Obsidian 1.12 and earlier may leave a note after two writes of it at
 * once; and `busy` while Obsidian's vault stayed too busy for the sync to tell whether a save of
 * it was still to come.
 */
export interface SavingNote {
  path: string;
  why: "saving" | "marked" | "busy";
}

export function emptyResult(mode: SyncMode): SyncResult {
  return {
    mode,
    ran: true,
    pulled: [],
    pushed: [],
    conflicts: [],
    ask: [],
    errors: [],
    attachments: { downloaded: 0, uploaded: 0 },
    waiting: [],
    saving: [],
    skipped: [],
  };
}

/** What the first sync of a device will make, which the person confirms. */
export interface FirstSyncPlan {
  /** Notes it will write. */
  notes: number;
  /** Attachments it will download. */
  attachments: number;
  /** About how many bytes those come to. */
  bytes: number;
  /** Notes already in the folders it syncs, which another device synced, that it will take in. */
  existing: number;
  /** Whether it is the device's first sync, rather than that of workspaces chosen later. */
  first: boolean;
  /** The names of the workspaces it syncs for the first time. */
  workspaces: string[];
  /** The folder a note's own version goes to when it differs from its page. */
  conflicts: string;
}

/** How far a sync is. */
export interface SyncProgress {
  phase: "scan" | "list" | "pull" | "push" | "done";
  done: number;
  total: number;
  /** The note it is at, when it is at one. */
  path?: string;
}
