/**
 * What stands between the vault and Neon, found without syncing: the vault's changes a push
 * would send, and Neon's a pull would bring. The panel lists both. Neither changes a note, the
 * index or Neon; the check reads Neon's listing, and the page of a note this device changed in
 * Neon since its last pull, to tell its own change from a teammate's.
 */

/** How a note changed here since the last sync. */
export type LocalKind =
  /** A note Neon does not know, which becomes a page. */
  | "created"
  /** Its text, as Neon reads it. */
  | "changed"
  /** Its name, in the same folder. */
  | "renamed"
  /** Its folder. */
  | "moved"
  /** Deleted: its page goes to the trash, once the grace passes. */
  | "deleted"
  /** Gone without a delete the plugin saw: the sync asks. */
  | "missing"
  /** Moved out of the root folder: it stops syncing, and the sync asks about its page. */
  | "moved-out";

/** A note changed here. */
export interface LocalChange {
  path: string;
  /** Its page, or null for a note Neon does not know. */
  pageId: string | null;
  kinds: LocalKind[];
  /** For a rename or a move, where the note was. */
  from?: string;
  /** For a delete still within its grace, which an undo cancels. */
  pending?: boolean;
  /**
   * For a delete the next sync asks about before it trashes anything: one of many at once, one
   * deleted with its folder, or one of a page with sub-pages.
   */
  asks?: "many" | "folder" | "sub-pages";
}

/** The vault's changes, as the next sync would find them. */
export interface LocalChanges {
  /** True before this device's first sync, which sends nothing. */
  fresh: boolean;
  changes: LocalChange[];
}

/** How a page changed in Neon since this device last pulled it. */
export type IncomingKind =
  | "created"
  | "changed"
  | "renamed"
  | "moved"
  | "trashed"
  /** Out of reach: in a teamspace the person left, or gone for good. */
  | "removed";

/** A page changed in Neon. */
export interface IncomingChange {
  pageId: string;
  workspaceId: string;
  title: string;
  /** Its note, where it has one, or where a pull would write it. */
  path: string | null;
  kinds: IncomingKind[];
}

/** What a check of Neon found. */
export interface IncomingCheck {
  /** When it ran. */
  at: number;
  changes: IncomingChange[];
  /** What it could not list. */
  errors: string[];
}

/** Changes in the order the panel lists them: by path, those without one last, by title. */
export function byPath<T extends { path: string | null; title?: string }>(a: T, b: T): number {
  const left = a.path ?? `\uffff${a.title ?? ""}`;
  const right = b.path ?? `\uffff${b.title ?? ""}`;
  return left < right ? -1 : left > right ? 1 : 0;
}
