/**
 * What one device keeps between syncs, beside the base texts: the index of pages and files,
 * each workspace's pages as Neon last listed them and the cursor to list from, the vault's
 * events not yet synced, the requests sent and not yet answered, the ask list, and the pages
 * the person stopped syncing.
 *
 * It lives in the plugin's folder, in files named after the device, so a vault that another
 * tool carries to other devices never shares it: each device that syncs keeps its own. A save
 * writes the other of two files, `<device>.a.json` and `<device>.b.json`, with a sequence number
 * and a checksum, and a load takes the newer whole one: a crash in the middle of a save leaves
 * the last one whole.
 */

import type { PageAccess, PageKind, Place } from "../api/types";
import { sha256 } from "./hash";
import type { FileRecord, IndexSnapshot, PageRecord, ParentKey } from "./index-store";
import type { SyncConflict } from "./result";

/** A page as Neon's listing last gave it. */
export interface RemotePage {
  id: string;
  kind: PageKind;
  /** The page above it, or its space when it is at the top of it or the page above is hidden. */
  parent: ParentKey;
  /** Its space: its teamspace, or the person's private pages. */
  space: ParentKey;
  position: string;
  title: string;
  access: PageAccess;
  contentSeq: number;
  trashed: boolean;
}

/** A teamspace the person is in, and the folder its pages go in. */
export interface TeamspaceRecord {
  id: string;
  name: string;
  folder: string;
}

/** A workspace that syncs, as this device last synced it. */
export interface WorkspaceRecord {
  id: string;
  name: string;
  /** Its part of the web app's addresses, `/w/<slug>/…`; absent in a state saved before it. */
  slug?: string;
  /** Its folder in the root folder. */
  folder: string;
  /** The folder of the person's private pages in it, `Private` unless a teamspace has that name. */
  privateFolder: string;
  teamspaces: TeamspaceRecord[];
  /** The cursor of the last listing read to its end, for the next to list changes since. */
  cursor: string | null;
  /** Its pages as that listing left them, by id. */
  pages: Record<string, RemotePage>;
}

/** What the vault told of a note while the plugin ran, for the next sync. */
export type LocalEvent =
  | { kind: "rename"; from: string; to: string; at: number }
  /**
   * A synced note deleted; `confirmed` once its grace passed with no undo or recreate. Its page
   * is named, so another note renamed onto its path later is not taken for it.
   */
  | {
      kind: "delete";
      path: string;
      pageId?: string;
      at: number;
      confirmed: boolean;
      /** One of more than three deletes within a minute: it asks first. */
      many?: boolean;
      /** Deleted with its folder: it asks first, however few the folder held. */
      folder?: boolean;
      /**
       * The note of a create sent without an answer, which has no page yet: the page the create
       * made, if it made one, goes to the trash.
       */
      create?: boolean;
    };

/**
 * A request that makes something, written down before it is sent, with the key that makes it
 * safe to send again: a sync after a crash or a lost answer sends the same request again, and
 * Neon answers it as it did the first time instead of making a second page or file.
 */
export type Inflight =
  | {
      kind: "create";
      ref: string;
      /** The note it is made from, where it is now. */
      path: string;
      /** Where the note was when the request was written down, once the person moved it since. */
      origin?: string;
      workspaceId: string;
      place: Place;
      title: string;
      markdown: string;
      at: number;
    }
  | {
      kind: "upload";
      ref: string;
      pageId: string;
      /** The file it uploads. */
      path: string;
      name: string;
      fileKind: "image" | "video" | "audio" | "file";
      at: number;
    }
  | {
      /**
       * A merge sent without an answer: sent again with its key and its very body, Neon answers
       * as it did, or applies it once, rather than taking it for a second edit.
       */
      kind: "merge";
      ref: string;
      pageId: string;
      /** The note it is of, where it is now. */
      path: string;
      /** The revision of the base it was sent with. */
      revision: string;
      /** The markdown it sent. */
      markdown: string;
      /** The note's markdown, on its own base, that it was made from. */
      from: string;
      at: number;
    };

/**
 * What the person is asked about a page the sync will not decide alone. `subPages` counts the
 * page's sub-pages in Neon as the last listing had them, which trashing it would trash too.
 */
export type AskItem =
  /** Its note is gone, without a delete the plugin saw: trash the page, restore the note, or stop syncing it. */
  | { kind: "missing"; pageId: string; path: string; title: string; subPages?: number }
  /** Its note was deleted, and the page has sub-pages, which trashing it would trash too. */
  | { kind: "deleted-parent"; pageId: string; path: string; title: string; subPages?: number }
  /**
   * Its note was deleted with its folder, or as one of more than three notes at once: trash its
   * page? `why` tells which, absent in a state saved before it.
   */
  | {
      kind: "deleted";
      pageId: string;
      path: string;
      title: string;
      why?: "folder" | "many";
      subPages?: number;
    }
  /** Its note was moved out of the root folder, which stops syncing it: trash the page too? */
  | { kind: "moved-out"; pageId: string; path: string; title: string; subPages?: number }
  /**
   * A note a device with no record of the folder found and could match with no page, as one
   * renamed or trashed in Neon since, or one never synced: make a page of it? Its `pageId` is
   * `note:` and its path then, a key alone.
   */
  | { kind: "unmatched"; pageId: string; path: string; title: string };

/** A conflict a sync found, kept until the person dismisses it or deletes its copy. */
export type StoredConflict = SyncConflict & {
  /** The same for the same conflict found again, so it is kept once. */
  id: string;
  /** When the sync found it. */
  at: number;
};

/** Everything a device keeps. */
export interface SyncState {
  version: 1;
  /** The server and the person the state is of: another's needs a state of its own. */
  server: string;
  person: string;
  root: string;
  /** When the last sync of everything ended, or null before the first. */
  lastSync: number | null;
  /** The server's markdown dialect as the last sync found it, for reading notes between syncs. */
  dialect?: number;
  index: IndexSnapshot;
  workspaces: WorkspaceRecord[];
  events: LocalEvent[];
  inflight: Inflight[];
  ask: AskItem[];
  /** The pages the person stopped syncing, whose notes stay as they are. */
  unlinked: string[];
  /**
   * The notes moved out of the root folder, each with its record as it was and where it is
   * now, until the person answers the question about it: one moved back in syncs again as it
   * did, instead of becoming a page of its own.
   */
  detached: Array<{ record: PageRecord; path: string }>;
  /**
   * Notes a device with no record of the folder found and matched with no page: none becomes a
   * page unless the person says so, as it may be another device's note of a page Neon renamed,
   * moved or trashed since.
   */
  unmatched: string[];
  /**
   * The text of each note left unmatched, by its path, as its stamp: a note renamed with no
   * event is followed by it, and stays unmatched.
   */
  unmatchedStamps?: Record<string, string>;
  /** Local files Neon refused as too large, at the size they had: not read again until it changes. */
  tooLarge: Array<{ path: string; size: number }>;
  /** The conflicts found and not yet dismissed, oldest first. */
  conflicts: StoredConflict[];
  /** When the notes deleted in the last minute were, to tell more than three at once. */
  recentDeletes?: number[];
  /** The mark this device's last sync of everything left, for every device of the vault. */
  mark?: string;
}

/** An empty state for a server, a person and a root folder. */
export function emptyState(server: string, person: string, root: string): SyncState {
  return {
    version: 1,
    server,
    person,
    root,
    lastSync: null,
    index: { pages: [], files: [] },
    workspaces: [],
    events: [],
    inflight: [],
    ask: [],
    unlinked: [],
    detached: [],
    unmatched: [],
    tooLarge: [],
    conflicts: [],
  };
}

/** How many conflicts the state keeps: the newest, once there are more. */
export const KEPT_CONFLICTS = 200;

/** The key that tells one conflict from another. */
export function conflictId(conflict: SyncConflict): string {
  return conflict.kind === "block"
    ? `block ${conflict.pageId} ${conflict.blockId}`
    : `copy ${conflict.pageId} ${conflict.copy ?? conflict.reason}`;
}

/** The conflicts kept, with those a sync found added: one of each, the newest last. */
export function keepConflicts(
  kept: readonly StoredConflict[],
  found: readonly SyncConflict[],
  at: number,
): StoredConflict[] {
  const added = found.map((conflict) => ({ ...conflict, id: conflictId(conflict), at }));
  const ids = new Set(added.map((conflict) => conflict.id));
  return [...kept.filter((conflict) => !ids.has(conflict.id)), ...added].slice(-KEPT_CONFLICTS);
}

/** Where the state's files are kept: in Obsidian, a folder of the plugin's own. */
export interface StateFiles {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
}

interface Slot {
  seq: number;
  checksum: string;
  state: SyncState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The state's two files for a device: each save writes the one the last did not. */
export class StateStore {
  private seq = 0;

  constructor(
    private readonly files: StateFiles,
    private readonly device: string,
  ) {}

  private name(slot: 0 | 1): string {
    return `${this.device}.${slot === 0 ? "a" : "b"}.json`;
  }

  private async slot(slot: 0 | 1): Promise<Slot | null> {
    const text = await this.files.read(this.name(slot));
    if (text === null) return null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed) || typeof parsed.seq !== "number" || !isRecord(parsed.state))
        return null;
      const state = parsed.state as unknown as SyncState;
      if (state.version !== 1) return null;
      if (parsed.checksum !== (await sha256(JSON.stringify(state)))) return null;
      return { seq: parsed.seq, checksum: parsed.checksum, state };
    } catch {
      return null;
    }
  }

  /** The state the last whole save left, or null when there is none. */
  async load(): Promise<SyncState | null> {
    const [a, b] = await Promise.all([this.slot(0), this.slot(1)]);
    const newest = a === null ? b : b === null ? a : a.seq >= b.seq ? a : b;
    this.seq = Math.max(a?.seq ?? 0, b?.seq ?? 0);
    return newest === null ? null : withDefaults(newest.state);
  }

  /** Saves the state into the file the last save left alone. */
  async save(state: SyncState): Promise<void> {
    this.seq += 1;
    const body = JSON.stringify(state);
    const text = `{"seq":${this.seq},"checksum":"${await sha256(body)}","state":${body}}`;
    await this.files.write(this.name(this.seq % 2 === 0 ? 1 : 0), text);
  }
}

/** A state from a file, any list it lacks empty. */
function withDefaults(state: SyncState): SyncState {
  return {
    ...emptyState(state.server, state.person, state.root),
    ...state,
    index: {
      pages: (state.index?.pages ?? []).map((page: PageRecord) => ({
        ...page,
        previousStamps: page.previousStamps ?? [],
        formerPaths: page.formerPaths ?? [],
      })),
      files: (state.index?.files ?? []).map((file: FileRecord) => ({ ...file })),
    },
  };
}

/** State files in memory, for the tests. */
export class MemoryStateFiles implements StateFiles {
  readonly texts = new Map<string, string>();

  read(name: string): Promise<string | null> {
    return Promise.resolve(this.texts.get(name) ?? null);
  }

  write(name: string, text: string): Promise<void> {
    this.texts.set(name, text);
    return Promise.resolve();
  }
}
