/**
 * One sync, from start to end.
 *
 * 1. **Take in the vault.** The events written down since the last sync are applied to the
 *    index: renames and moves give notes their new paths, a note moved out of the root folder
 *    stops syncing and is offered for the trash, and a delete whose grace passed is to be
 *    trashed. A scan of the root folder then finds notes moved while Obsidian was closed, by
 *    their text, notes missing, which go to the ask list, new notes, and the notes changed since
 *    their base, compared as Neon reads them.
 * 2. **List Neon.** Each workspace's pages, changed since the last listing, or all of them the
 *    first time and whenever the listing says it is complete. A device's first sync counts what
 *    it will make and asks first.
 * 3. **Pull.** Pages trashed or out of reach go to Obsidian's trash, a note changed here kept in
 *    the conflicts folder first. Renames and moves apply both ways: one made here waits for the
 *    push, and one made on both sides takes Neon's. Each page's note goes where the tree puts
 *    it, names kept apart with suffixes that stay. Pages whose content moved are read, their
 *    attachments downloaded, and written into notes not changed here, open ones through the
 *    editor. Notes whose links name a page moved are written again from their base.
 * 4. **Push.** New notes become pages, parents first, each request written down with its key
 *    before it is sent so a retry makes no second page. Renames and moves go to Neon. Notes
 *    changed here go to Neon's merge with their base, their new attachments uploaded first, and
 *    the merged page comes back into the note. Without a usable base the note's version goes to
 *    the conflicts folder and Neon's takes its place. Deletes whose grace passed trash their
 *    pages, but for a page with sub-pages, which asks.
 *
 * A sync of some notes and folders alone, "Sync this only", does the same for the pages whose
 * notes are in them, or that a pull would put in them, and leaves the rest as it is for the next
 * sync of everything: their events stay written down, and the listing's cursor stays where it
 * was, so that sync lists every change since the last one.
 *
 * The base of a note is never newer than its text: a crash between writing a note and saving
 * the index leaves the old base, and merging a note on an older base is safe, as Neon counts a
 * change the page already has once.
 */

import { NeonApiError } from "../api/errors";
import type { EditedPage, Page, PageMarkdown, Place } from "../api/types";
import { stripBlockIds, type Dialect, type LineBreaks } from "../codec";
import { fileKind, fileRefs, nameWithExtension } from "./attachments";
import type { SyncApi, SyncSettings } from "./engine";
import { sha256 } from "./hash";
import { alike } from "./likeness";
import type { BaseStore, FileRecord, MemoryIndex, PageRecord, ParentKey } from "./index-store";
import type { LinkResolver } from "./links";
import { hiddenByOpenComment, pullNote, pushNote, sameAsBase, type NoteCodec } from "./notes";
import type { OwnOps } from "./own-ops";
import {
  assignNames,
  fileWithSuffix,
  isNote,
  joinPath,
  nameKey,
  nameOf,
  parentOf,
  safeFileName,
  safeName,
  stemOf,
  titleFromName,
  within,
} from "./paths";
import { layout, remotePage, spaceFolders, syncable, type KeptNote } from "./remote";
import {
  emptyResult,
  type FirstSyncPlan,
  type SavingNote,
  type SyncMode,
  type SyncProgress,
  type SyncResult,
} from "./result";
import type {
  AskItem,
  Inflight,
  LocalEvent,
  RemotePage,
  SyncState,
  WorkspaceRecord,
} from "./state";
import {
  byPath,
  type IncomingChange,
  type IncomingKind,
  type LocalChange,
  type LocalKind,
} from "./status";
import { mergeTexts, textChanges } from "./text-diff";
import { size } from "./summary";
import { busy, editorText, walk, type OpenNote, type VaultAdapter } from "./vault";

export interface RunContext {
  api: SyncApi;
  vault: VaultAdapter;
  resolver: LinkResolver;
  bases: BaseStore;
  settings: SyncSettings;
  dialect: Dialect;
  lineBreaks: LineBreaks;
  person: string;
  state: SyncState;
  index: MemoryIndex;
  own: OwnOps;
  now: () => number;
  newRef: () => string;
  sleep: (ms: number) => Promise<void>;
  grace: number;
  confirm: (plan: FirstSyncPlan) => Promise<boolean>;
  progress: (progress: SyncProgress) => void;
  save: () => Promise<void>;
  /** The notes and folders to sync, or null for everything. */
  scope: readonly string[] | null;
  /** For a look at the vault: what the last look found, by page, to read again only what changed. */
  looks?: Map<string, LookEntry>;
}

/** What a look at the vault found of a note, kept for the next look while the note stays. */
export interface LookEntry {
  path: string;
  size: number;
  mtime: number;
  /** The record's stamp and revision it was compared with. */
  stamp: string;
  revision: string;
  note: NoteState;
}

/** A create written down before it is sent. */
type CreateRequest = Extract<Inflight, { kind: "create" }>;

/** A merge written down as it is sent. */
type MergeRequest = Extract<Inflight, { kind: "merge" }>;

/** How a synced note stands against its base. */
export type NoteState =
  | { kind: "clean"; text: string }
  | { kind: "dirty"; text: string }
  /** It holds an older text the sync wrote: a backup or a stale editor brought it back. */
  | { kind: "stale"; text: string }
  /** It changed, and its base is gone. */
  | { kind: "no-base"; text: string };

/** A workspace's listing, ready to apply. */
interface Listed {
  workspace: WorkspaceRecord;
  previous: WorkspaceRecord | null;
  cursor: string;
  /** Whether the listing holds every page, so a page it lacks is gone. */
  complete: boolean;
}

/** A local rename or move to send: the place the note's path says. */
interface PlaceChange {
  id: string;
  /** The title to send, or null to leave it. */
  title: string | null;
  /**
   * Where to move the page, or null to leave it; `folder` for a folder whose page the push
   * makes first, which is read from the note's path then.
   */
  parent: ParentKey | "folder" | null;
}

/** How many reads of Neon run at once. */
const READS_AT_ONCE = 4;

/** How many times a request that may succeed later is sent before the sync gives up on it. */
const ATTEMPTS = 5;

/** A create written down this long ago may have outlived its key, which Neon keeps a day. */
const KEY_LIFETIME = 20 * 60 * 60 * 1000;

/** How many pairs of a missing note and a new one a sync weighs for one edited and moved. */
const ALIKE_PAIRS = 2_000;

/** How many older texts of a note are known again, and by how many hex digits of each. */
const OLDER_TEXTS = 10;
const OLDER_DIGITS = 16;

/** How much older than the sync's last write of it a note's file may seem, clocks being clocks. */
const TIME_SLACK = 2_000;

/** More deletes than this in one sync, or within a minute, ask before any is trashed. */
export const MASS_DELETE = 3;

/** What a note read while Obsidian writes it gives: no text that is surely the note's. */
const BUSY = Symbol("busy");

async function pool<T>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await work(item);
    }
  });
  await Promise.all(workers);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function placeOf(parent: ParentKey): Place {
  if (parent === "private") return { private: true };
  if (parent.startsWith("teamspace:")) return { teamspace_id: parent.slice("teamspace:".length) };
  return { parent_id: parent.slice("page:".length) };
}

/** A text with its line endings as `\n`. */
function lf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export class Run {
  private readonly result: SyncResult;
  private readonly codec: NoteCodec;
  private readonly root: string;
  /** The notes as the scan found them, by page id. */
  private readonly notes = new Map<string, NoteState>();
  /** Notes in the root folder Neon does not know, by path. */
  private readonly unknown = new Set<string>();
  /** Synced notes Obsidian was writing as the scan found them, by page id: the next sync's. */
  private readonly busy = new Set<string>();
  /** The notes left alone, by path, as Obsidian was writing them. */
  private readonly writing = new Set<string>();
  /** The notes left alone, by path, as the vault stayed too busy to tell whether it saved them. */
  private readonly crowded = new Set<string>();
  /** Synced pages whose notes were deleted and whose grace passed. */
  private readonly toTrash = new Set<string>();
  /**
   * Notes Neon does not know that hold the text of a missing note, which could not be told
   * apart: none becomes a page while the question about the missing notes is open.
   */
  private readonly unsure = new Set<string>();
  /** The folders of the workspaces this sync syncs. */
  private readonly syncing = new Set<string>();
  /** The folders of the workspaces this sync syncs for the first time. */
  private readonly firstTime = new Set<string>();
  /** The notes of creates sent without an answer that the person deleted, their grace passed. */
  private readonly createDeletes = new Set<string>();
  /** Synced pages whose notes were deleted, their grace passed or not, and where from. */
  private readonly gone = new Set<string>();
  private readonly deletedFrom = new Map<string, string>();
  /** Markdown read in this sync, by page id. */
  private readonly read = new Map<string, PageMarkdown>();
  /** Pages whose notes moved, or were made, in this sync. */
  private readonly moved = new Set<string>();
  /** Attachments downloaded in this sync, by URL. */
  private readonly downloaded = new Set<string>();
  /**
   * The bases to drop once a save names what replaced them, by page: the revision to keep, or
   * null for none. Dropped before, a crash would leave a saved index naming a base that is gone.
   */
  private readonly pruning = new Map<string, string | null>();
  private mode: SyncMode = "sync";
  /** The notes and folders to sync, or null for everything; they follow a rename this sync makes. */
  private scope: string[] | null;

  constructor(private readonly ctx: RunContext) {
    this.result = emptyResult("sync");
    this.root = ctx.settings.root;
    this.scope = ctx.scope === null ? null : [...ctx.scope];
    this.codec = {
      dialect: ctx.dialect,
      lineBreaks: ctx.lineBreaks,
      index: ctx.index,
      resolver: ctx.resolver,
    };
  }

  private get pulls(): boolean {
    return this.mode !== "push";
  }

  private get pushes(): boolean {
    return this.mode !== "pull";
  }

  /** Whether a path is in what this sync syncs. */
  private inScope(path: string | null | undefined): boolean {
    if (this.scope === null) return true;
    if (path === null || path === undefined) return false;
    return this.scope.some((entry) => within(path, entry));
  }

  /** Adds a path to what this sync syncs. */
  private widen(path: string): void {
    if (this.scope !== null && !this.inScope(path)) this.scope.push(path);
  }

  /** Whether a synced note is in what this sync syncs, where it is now or where it was. */
  private recordInScope(record: PageRecord): boolean {
    return this.inScope(record.path) || this.inScope(record.syncedPath);
  }

  async execute(mode: SyncMode): Promise<SyncResult> {
    this.mode = mode;
    this.result.mode = mode;
    const { state } = this.ctx;
    const fresh = state.lastSync === null;

    this.ctx.progress({ phase: "list", done: 0, total: this.ctx.settings.workspaces.length });
    let listed = await this.list();
    if (listed.length === 0 && this.result.errors.length > 0) {
      this.result.ran = false;
      return await this.finish();
    }

    // A workspace newly chosen waits for a sync of everything, and is never first pushed to.
    if (this.scope !== null) listed = listed.filter((entry) => entry.previous !== null);
    if (this.mode === "push") {
      for (const entry of listed.filter((other) => other.previous === null))
        this.error(`Pull or sync once to bring ${entry.workspace.name} in; a push leaves it.`);
      listed = listed.filter((entry) => entry.previous !== null);
    }

    // The first sync of a device, or of a workspace newly chosen, counts what it will make and
    // asks first.
    const newcomers = fresh ? listed : listed.filter((entry) => entry.previous === null);
    if (newcomers.length > 0) {
      const plan = await this.plan(newcomers, fresh);
      if (!(await this.ctx.confirm(plan))) {
        if (fresh || newcomers.length === listed.length) {
          this.result.ran = false;
          return await this.finish();
        }
        listed = listed.filter((entry) => !newcomers.includes(entry));
        this.result.skipped = newcomers.map((entry) => entry.workspace.name);
      }
    }
    // A workspace synced for the first time is taken in as a device's first sync is: what is
    // in its folder already is matched with its pages, and nothing is sent to it.
    for (const entry of listed)
      if (entry.previous === null) this.firstTime.add(joinPath(this.root, entry.workspace.folder));
    // The folders of the workspaces this sync syncs: one left out, or not yet synced in a push,
    // has nothing written in it.
    for (const entry of listed) this.syncing.add(joinPath(this.root, entry.workspace.folder));

    // The workspaces as this listing has them, for the paths of notes.
    for (const entry of listed) this.putWorkspace(entry.workspace);

    this.ctx.progress({ phase: "scan", done: 0, total: 1 });
    await this.intake(fresh);

    for (const entry of listed) {
      try {
        await this.syncWorkspace(entry, fresh || entry.previous === null);
        // The cursor moves on once every page's changes are in.
        if (this.pulls && this.scope === null) {
          entry.workspace.cursor = entry.cursor;
          this.putWorkspace(entry.workspace);
        }
      } catch (error) {
        // The plugin stopped: nothing more is done, or saved.
        if (error instanceof Error && error.name === "SyncStopped") throw error;
        this.error(`Could not sync ${entry.workspace.name}: ${messageOf(error)}`, {
          ...(error instanceof NeonApiError ? { code: error.code } : {}),
        });
      }
      await this.save();
    }
    // Workspaces no longer chosen keep their notes, which no longer sync.
    state.workspaces = state.workspaces.filter((workspace) =>
      this.ctx.settings.workspaces.includes(workspace.id),
    );
    if (
      this.scope === null &&
      (this.result.errors.length === 0 || this.result.pulled.length + this.result.pushed.length > 0)
    )
      state.lastSync = this.ctx.now();
    return await this.finish();
  }

  private async finish(): Promise<SyncResult> {
    const { state, index } = this.ctx;
    // An item about a page that no longer syncs, or whose note came back, is settled.
    state.ask = state.ask.filter((item) => {
      if (item.kind === "moved-out") return true;
      if (item.kind === "unmatched") return state.unmatched.includes(item.path);
      const record = index.page(item.pageId);
      return record !== null && (item.kind !== "missing" || record.path === item.path);
    });
    // The sub-pages a trash would take with it, as Neon has them now.
    state.ask = state.ask.map((item) => this.withSubPages(item));
    this.result.ask = [...state.ask];
    this.result.waiting = [...new Set(this.result.waiting)];
    this.result.saving = await this.savingNotes();
    this.ctx.progress({ phase: "done", done: 1, total: 1 });
    return this.result;
  }

  /** The notes waiting as Obsidian was writing them, each with why, as the panel tells it. */
  private async savingNotes(): Promise<SavingNote[]> {
    const { vault } = this.ctx;
    const notes: SavingNote[] = [];
    for (const path of this.result.waiting) {
      if (!this.writing.has(path)) {
        if (this.crowded.has(path)) notes.push({ path, why: "busy" });
        continue;
      }
      const unsure = (await vault.unsure?.(path)) === true;
      notes.push({ path, why: unsure ? "marked" : "saving" });
    }
    return notes;
  }

  /** Saves the state, then drops the bases it no longer names. */
  private async save(): Promise<void> {
    await this.ctx.save();
    const pruning = [...this.pruning];
    this.pruning.clear();
    for (const [id, keep] of pruning) await this.ctx.bases.prune(id, keep);
  }

  /** Drops a page's bases but the one at `keep`, or all of them, at the next save. */
  private prune(id: string, keep: string | null): void {
    this.pruning.set(id, keep);
  }

  private error(
    message: string,
    extra: { path?: string; pageId?: string; code?: string } = {},
  ): void {
    this.result.errors.push({ message, ...extra });
  }

  private putWorkspace(workspace: WorkspaceRecord): void {
    const { state } = this.ctx;
    state.workspaces = [
      ...state.workspaces.filter((entry) => entry.id !== workspace.id),
      workspace,
    ];
  }

  /** Puts a question on the ask list: one for each page. */
  private ask(item: AskItem): void {
    const { state } = this.ctx;
    if (state.ask.some((entry) => entry.pageId === item.pageId)) return;
    state.ask.push(this.withSubPages(item));
  }

  /** An item, with how many sub-pages its page has when it has any. */
  private withSubPages(item: AskItem): AskItem {
    if (item.kind === "unmatched") return item;
    const { subPages: _, ...rest } = item;
    const count = this.subPages(item.pageId);
    return count > 0 ? { ...rest, subPages: count } : rest;
  }

  /** How many sub-pages a page has in Neon, as the listings tell, which trashing it trashes. */
  private subPages(id: string): number {
    let count = 0;
    for (const workspace of this.ctx.state.workspaces)
      for (const page of Object.values(workspace.pages))
        if (page.parent === `page:${id}` && !page.trashed) count += 1;
    return count;
  }

  /** Sends a request again while Neon answers that it may succeed later. */
  private async retry<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await request();
      } catch (error) {
        // One that got no answer in time may still be under way: sent again beside it, a
        // large file would go twice at once, on a line already too slow for it. The next sync
        // sends it again.
        const again =
          error instanceof NeonApiError &&
          error.code !== "timed_out" &&
          (error.transient || error.code === "client_ref_in_progress") &&
          attempt < ATTEMPTS;
        if (!again) throw error;
        const wait = error.retryAfter !== null ? error.retryAfter * 1000 : 500 * 2 ** attempt;
        await this.ctx.sleep(Math.min(wait, 30_000));
      }
    }
  }

  // Listing.

  /** Each chosen workspace's pages, as a listing gives them, applied to what was held. */
  private async list(): Promise<Listed[]> {
    const { api, settings, state, person } = this.ctx;
    let summaries;
    try {
      summaries = await this.retry(() => api.workspaces());
    } catch (error) {
      this.error(`Could not list the workspaces: ${messageOf(error)}`);
      return [];
    }
    const chosen = settings.workspaces.flatMap((id) => {
      const summary = summaries.find((entry) => entry.id === id);
      if (summary === undefined) {
        const name = state.workspaces.find((workspace) => workspace.id === id)?.name ?? id;
        // Change access is the OAuth connection's; a token is pasted anew.
        this.error(
          settings.signIn === "token"
            ? `Neon no longer lets this connection reach ${name}. Paste a token that reaches it in Settings → Neon Teamspace, or turn it off there.`
            : `Neon no longer lets this connection reach ${name}. Give it access again with Change access, or turn it off in Settings → Neon Teamspace.`,
        );
        return [];
      }
      return [summary];
    });
    // Each workspace keeps its folder while its name stays; two of one name get suffixes.
    const folders = assignNames(
      chosen.map((summary) => {
        const previous = state.workspaces.find((entry) => entry.id === summary.id);
        return {
          id: summary.id,
          title: summary.name,
          keep: previous !== undefined && previous.name === summary.name ? previous.folder : null,
        };
      }),
      [],
    );
    const listed: Listed[] = [];
    let done = 0;
    for (const summary of chosen) {
      const previous = state.workspaces.find((entry) => entry.id === summary.id) ?? null;
      try {
        const teamspaces = await this.retry(() => api.teamspaces(summary.id));
        const spaces = spaceFolders(teamspaces, previous, settings.attachments);
        let incremental = previous?.cursor ?? null;
        const since = incremental;
        let listing = await this.retry(() =>
          api.workspacePages(summary.id, since === null ? {} : { changedSince: since }),
        ).catch((error: unknown) => {
          // A cursor the server no longer takes: the whole listing instead.
          if (since !== null && error instanceof NeonApiError && error.status === 400) return null;
          throw error;
        });
        if (listing === null) {
          incremental = null;
          listing = await this.retry(() => api.workspacePages(summary.id));
        }
        const complete = incremental === null || listing.complete;
        const pages: Record<string, RemotePage> = complete ? {} : { ...(previous?.pages ?? {}) };
        for (const entry of listing.pages) {
          const page = remotePage(entry, person);
          if (page === null) delete pages[entry.id];
          else pages[entry.id] = page;
        }
        listed.push({
          workspace: {
            id: summary.id,
            name: summary.name,
            slug: summary.slug,
            folder: folders.get(summary.id)!,
            privateFolder: spaces.privateFolder,
            teamspaces: spaces.teamspaces,
            cursor: previous?.cursor ?? null,
            pages,
          },
          previous,
          cursor: listing.cursor,
          complete,
        });
      } catch (error) {
        // A workspace out of reach is left as it is: never a reason to delete its notes.
        this.error(`Could not list ${summary.name}: ${messageOf(error)}`, {
          ...(error instanceof NeonApiError ? { code: error.code } : {}),
        });
      }
      done += 1;
      this.ctx.progress({ phase: "list", done, total: chosen.length });
    }
    return listed;
  }

  /** What a device's first sync will make: every page's note and attachment, read first. */
  private async plan(listed: Listed[], first: boolean): Promise<FirstSyncPlan> {
    const { api, vault } = this.ctx;
    const ids = listed.flatMap((entry) =>
      Object.values(entry.workspace.pages)
        .filter(
          (page) => syncable(page, entry.workspace) && !this.ctx.state.unlinked.includes(page.id),
        )
        .map((page) => page.id),
    );
    let done = 0;
    await pool(ids, READS_AT_ONCE, async (id) => {
      await this.markdown(id).catch(() => null);
      done += 1;
      this.ctx.progress({ phase: "pull", done, total: ids.length });
    });
    const urls = new Set<string>();
    let bytes = 0;
    for (const page of this.read.values()) {
      bytes += page.markdown.length;
      for (const ref of fileRefs(page.markdown)) urls.add(ref.url);
    }
    await pool([...urls], READS_AT_ONCE, async (url) => {
      const info = await api.fileInfo(url).catch(() => null);
      bytes += info?.size ?? 0;
    });
    // The notes in the folders it syncs: all of the root at a device's first sync, else those of
    // the workspaces it syncs for the first time.
    const folders = first
      ? [this.root]
      : listed.map((entry) => joinPath(this.root, entry.workspace.folder));
    let existing = 0;
    for (const folder of folders)
      existing += (await walk(vault, folder)).files.filter(isNote).length;
    return {
      notes: ids.length,
      attachments: urls.size,
      bytes,
      existing,
      first,
      workspaces: listed.map((entry) => entry.workspace.name),
      conflicts: joinPath(parentOf(this.root), `${nameOf(this.root)} conflicts`),
    };
  }

  /** A page's markdown, read once in a sync. */
  private async markdown(id: string): Promise<PageMarkdown> {
    const known = this.read.get(id);
    if (known !== undefined) return known;
    const page = await this.retry(() => this.ctx.api.pageMarkdown(id));
    this.read.set(id, page);
    return page;
  }

  // Taking in the vault.

  /**
   * The note's text: an open editor's, saved or not, or the file's, as it is too while the
   * editor has not loaded the note; null when no file is at the path. `BUSY` while Obsidian
   * writes the note, when neither is surely the note's.
   */
  private async readNote(path: string): Promise<string | null | typeof BUSY> {
    const { vault } = this.ctx;
    const open = vault.openNote(path);
    if (this.isBusy(path, open)) return BUSY;
    const typed = open === null ? null : await editorText(vault, path, open);
    if (typed !== null) return typed;
    const text = await vault.read(path);
    // Begun while the file was read, a write may leave what was read behind.
    return this.isBusy(path, vault.openNote(path)) ? BUSY : text;
  }

  /** Whether Obsidian is writing a note now; it is noted, to tell why the note waits. */
  private isBusy(path: string, open: OpenNote | null): boolean {
    if (!busy(this.ctx.vault, path, open)) return false;
    this.writing.add(path);
    return true;
  }

  /**
   * Writes a note: through the editor when one has it open, by the changes alone, else into the
   * file. With `expected`, only over that text; false when the note changed since. Nothing is
   * written into a note whose editor has not loaded it yet, or that Obsidian is writing, through
   * the editor or into the file under it: false, as for a note that changed, and the next sync
   * writes it.
   */
  private async writeNote(path: string, text: string, expected?: string | null): Promise<boolean> {
    const { vault, own } = this.ctx;
    const open = vault.openNote(path);
    if (this.isBusy(path, open)) return false;
    if (open !== null) {
      // Only where no note is: a note open in an editor is one.
      if (expected === null) return false;
      const current = await editorText(vault, path, open);
      // Not loaded yet, or changed since: the changes are worked out on the text it has now.
      if (current === null || open.text() !== current) return false;
      if (expected !== undefined && current !== expected) return false;
      // Begun meanwhile, a save may drop what goes into the editor now.
      if (this.isBusy(path, open)) return false;
      return open.apply(textChanges(current, text));
    }
    const exists = await vault.exists(path);
    // A save of the note's, as of a tab closed while the vault was busy, may wait to write it,
    // unmarked: this write waits for it. Nothing comes between the wait and the write.
    if (exists && !(await this.settled(path))) return false;
    // Begun meanwhile, a write would put its own text over this one.
    if (this.isBusy(path, vault.openNote(path))) return false;
    if (!exists) own.create(path);
    return vault.write(path, text, expected);
  }

  /**
   * Waits until no save of a note that Obsidian began can come after a write into its file made
   * now; false, the note noted as such, when the vault stayed too busy to tell.
   */
  private async settled(path: string): Promise<boolean> {
    if ((await this.ctx.vault.settle?.(path)) !== false) return true;
    this.crowded.add(path);
    return false;
  }

  private async intake(fresh: boolean): Promise<void> {
    const { state, index, vault } = this.ctx;
    const now = this.ctx.now();
    // Deletes still in their grace stay, for their timers to confirm, and so do those of notes
    // this sync leaves alone, or does not push, for the next sync of everything.
    const events = state.events;
    state.events = events.filter(
      (event) =>
        event.kind === "delete" &&
        (event.confirmed
          ? !this.inScope(event.path) || !this.pushes
          : now - event.at < this.ctx.grace),
    );
    // The pages whose notes were deleted: replayed in order, a note renamed onto a deleted
    // note's path takes the path, and the deleted note's page stays deleted.
    const deleteOf = (event: Extract<LocalEvent, { kind: "delete" }>): string | null =>
      event.pageId ?? index.pageAt(event.path)?.id ?? null;
    // A delete whose grace passed with no confirmation, as the plugin stopped in it, is one the
    // plugin did not see through: its note may yet be found moved, by its text.
    const unsure = new Set<string>();
    for (const event of events) {
      if (event.kind !== "delete") continue;
      const id = deleteOf(event);
      if (id !== null) {
        this.gone.add(id);
        this.deletedFrom.set(id, event.path);
        if (!event.confirmed && now - event.at >= this.ctx.grace) unsure.add(id);
        else unsure.delete(id);
      }
    }
    const confirmed = new Set<string>();
    for (const event of events) {
      if (event.kind === "rename") this.applyRename(event.from, event.to);
      else if (event.confirmed && this.inScope(event.path) && this.pushes) {
        const id = deleteOf(event);
        if (id !== null) confirmed.add(id);
        else if (event.create === true) this.createDeletes.add(event.path);
      }
    }

    const { files } = await walk(vault, this.root);
    const present = new Set(files);
    // A note deleted, and a file at its path now with another text, as one renamed onto it
    // while Obsidian was closed: the file is another note, and the deleted note's record leaves
    // it the path. One with the deleted note's text, or that reads as it edited, is the note
    // put back, whose page stays; unless it is the very text of another note gone from its path.
    const elsewhere = new Set(
      index
        .pages()
        .filter((record) => !present.has(record.path) && !this.gone.has(record.id))
        .map((record) => record.stamp),
    );
    for (const id of [...this.gone]) {
      const record = index.page(id);
      if (record === null || !present.has(record.path)) continue;
      const text = await vault.read(record.path);
      if (text === null) continue;
      const stamp = await sha256(text);
      if (stamp === record.stamp) continue;
      const base = await this.ctx.bases.get(record.id, record.revision);
      if (!elsewhere.has(stamp) && base !== null && alike(base, text)) {
        this.gone.delete(id);
        confirmed.delete(id);
        this.deletedFrom.delete(id);
        continue;
      }
      this.stepAside(record);
    }
    // A note the person put back settles the question about it.
    state.ask = state.ask.filter(
      (item) => item.kind === "moved-out" || item.kind === "unmatched" || !present.has(item.path),
    );
    const attachmentFolders = state.workspaces.map((workspace) =>
      joinPath(this.root, workspace.folder, this.ctx.settings.attachments),
    );
    const notes = files.filter(
      (path) => isNote(path) && !attachmentFolders.some((folder) => within(path, folder)),
    );
    const unindexed = new Set(notes.filter((path) => index.pageAt(path) === null));
    if (unindexed.size > 0) await this.reattach(unindexed);

    // Notes not where the index has them: moved while Obsidian was closed, or gone. One the
    // person deleted is gone: a move Obsidian saw as a delete was found as its note was made.
    const missing = index
      .pages()
      .filter(
        (record) =>
          !present.has(record.path) && (!this.gone.has(record.id) || unsure.has(record.id)),
      );
    if (missing.length > 0 && unindexed.size > 0) {
      for (const [record, found] of await this.pairMoved(missing, unindexed)) {
        unindexed.delete(found);
        this.applyRename(record.path, found);
      }
    }
    const waiting = new Set(
      state.events.flatMap((event) => {
        if (event.kind !== "delete") return [];
        const id = deleteOf(event);
        return id === null ? [] : [id];
      }),
    );
    for (const record of index.pages()) {
      if (present.has(record.path) || !within(record.path, this.root)) continue;
      // A deleted note's record may have stepped aside for a note renamed onto its path: the
      // path it was deleted from tells whether this sync syncs it.
      if (!this.inScope(record.path) && !this.inScope(this.deletedFrom.get(record.id))) continue;
      if (confirmed.has(record.id)) this.toTrash.add(record.id);
      else if (waiting.has(record.id)) continue;
      else this.ask({ kind: "missing", pageId: record.id, path: record.path, title: record.title });
    }
    // A folder deleted, or many notes at once, trash nothing without asking: each is asked
    // about, a page with sub-pages as such.
    const flagged = (flag: "many" | "folder", id?: string): boolean =>
      events.some(
        (event) =>
          event.kind === "delete" &&
          event[flag] === true &&
          (id === undefined ? confirmed.has(deleteOf(event) ?? "") : deleteOf(event) === id) &&
          confirmed.has(deleteOf(event) ?? ""),
      );
    if (this.toTrash.size > MASS_DELETE || flagged("many") || flagged("folder")) {
      for (const id of this.toTrash) {
        const record = index.page(id)!;
        const item = { pageId: id, path: record.path, title: record.title };
        if (this.subPages(id) > 0) this.ask({ kind: "deleted-parent", ...item });
        else this.ask({ kind: "deleted", ...item, why: flagged("folder", id) ? "folder" : "many" });
      }
      this.toTrash.clear();
    }
    await this.followUnmatched(unindexed);
    for (const path of unindexed) this.unknown.add(path);
    // A note left unmatched that is gone, or synced now, is settled.
    state.unmatched = state.unmatched.filter((path) => unindexed.has(path));

    // Folders holding notes without a note of their own get one, to become their page.
    if (this.pushes && !fresh) {
      // New notes, and notes the person moved, into folders that have no page yet.
      const placed = index
        .pages()
        .filter((record) => record.path !== record.syncedPath && present.has(record.path))
        .map((record) => record.path);
      for (const path of [...this.unknown, ...placed]) {
        if (!this.inScope(path)) continue;
        // A workspace synced for the first time sends nothing yet: no folder notes either; nor
        // does one this sync leaves out.
        if ([...this.firstTime].some((folder) => within(path, folder))) continue;
        if (![...this.syncing].some((folder) => within(path, folder))) continue;
        const parts = path.slice(this.root.length + 1).split("/");
        for (let depth = 3; depth < parts.length; depth += 1) {
          const folder = joinPath(this.root, ...parts.slice(0, depth));
          const folderNote = `${folder}.md`;
          // A new note's folder's page is made with it, whatever else this sync leaves.
          if (this.unknown.has(folderNote)) {
            this.widen(folderNote);
            continue;
          }
          if (present.has(folderNote)) continue;
          // A folder with a page already, its note synced or not, needs none.
          if (this.folderPage(folder) !== null) continue;
          this.ctx.own.create(folderNote);
          await vault.write(folderNote, "", null);
          present.add(folderNote);
          this.unknown.add(folderNote);
          this.widen(folderNote);
        }
      }
    }

    // Attachments changed in the vault since they synced: their notes send them again.
    const changedFiles = await this.changedFiles();
    // How each synced note stands against its base. A look reads again only the notes changed
    // since the last look, and those open in an editor.
    const looks = this.ctx.looks;
    // A note Obsidian is writing is left for the next sync, and listed as waiting for it.
    const leave = (record: PageRecord): void => {
      this.busy.add(record.id);
      this.result.waiting.push(record.path);
    };
    for (const record of index.pages()) {
      if (!present.has(record.path)) continue;
      const open = vault.openNote(record.path);
      if (this.isBusy(record.path, open)) {
        leave(record);
        continue;
      }
      const stat = looks === undefined || open !== null ? null : await vault.stat(record.path);
      const seen = stat === null ? undefined : looks?.get(record.id);
      let note: NoteState;
      if (
        seen !== undefined &&
        stat !== null &&
        seen.path === record.path &&
        seen.size === stat.size &&
        seen.mtime === stat.mtime &&
        seen.stamp === record.stamp &&
        seen.revision === record.revision
      ) {
        note = seen.note;
      } else {
        const text = await this.readNote(record.path);
        if (text === BUSY) {
          leave(record);
          continue;
        }
        if (text === null) continue;
        note = await this.classify(record, text);
        if (stat !== null)
          looks?.set(record.id, {
            path: record.path,
            size: stat.size,
            mtime: stat.mtime,
            stamp: record.stamp,
            revision: record.revision,
            note,
          });
      }
      // A file whose upload went without an answer is sent again, with its key, by a merge,
      // and so is one changed in the vault since it synced.
      const uploading =
        changedFiles.has(record.id) ||
        state.inflight.some((entry) => entry.kind === "upload" && entry.pageId === record.id);
      this.notes.set(
        record.id,
        note.kind === "clean" && uploading ? { ...note, kind: "dirty" } : note,
      );
    }
  }

  /**
   * Notes left unmatched, followed where a rename no event told of took them, by their text:
   * one gone from its path is the one note Neon does not know that holds it now. Their texts
   * are taken again, for the next sync to follow them by.
   */
  private async followUnmatched(unindexed: ReadonlySet<string>): Promise<void> {
    const { state, vault } = this.ctx;
    const stamps = { ...(state.unmatchedStamps ?? {}) };
    const texts = new Map<string, string>();
    const stampOf = async (path: string): Promise<string | null> => {
      const known = texts.get(path);
      if (known !== undefined) return known;
      const text = await vault.read(path);
      if (text === null) return null;
      const stamp = await sha256(text);
      texts.set(path, stamp);
      return stamp;
    };
    const gone = state.unmatched.filter((path) => !unindexed.has(path));
    if (gone.length > 0) {
      const free = [...unindexed].filter((path) => !state.unmatched.includes(path));
      for (const from of gone) {
        const stamp = stamps[from];
        if (stamp === undefined) continue;
        const found: string[] = [];
        for (const path of free) if ((await stampOf(path)) === stamp) found.push(path);
        if (found.length !== 1) continue;
        const to = found[0]!;
        state.unmatched = state.unmatched.map((path) => (path === from ? to : path));
        for (const item of state.ask)
          if (item.kind === "unmatched" && item.path === from) item.path = to;
        delete stamps[from];
        free.splice(free.indexOf(to), 1);
      }
    }
    const kept: Record<string, string> = {};
    for (const path of state.unmatched) {
      const stamp = unindexed.has(path) ? await stampOf(path) : null;
      if (stamp !== null) kept[path] = stamp;
    }
    state.unmatchedStamps = kept;
  }

  /**
   * Notes moved out of the root folder and back where no event told of it, by Finder or while
   * Obsidian was closed: found by their text, or as the one note that reads as theirs edited,
   * once gone from where they were moved out to, and syncing again as they did. A note there
   * still is another one, a copy.
   */
  private async reattach(unindexed: Set<string>): Promise<void> {
    const { state, index, vault } = this.ctx;
    for (const entry of [...state.detached]) {
      const { record } = entry;
      if (index.page(record.id) !== null || (await vault.exists(entry.path))) continue;
      let found: string[] = [];
      const texts = new Map<string, string>();
      for (const path of unindexed) {
        const text = await vault.read(path);
        if (text === null) continue;
        texts.set(path, text);
        if (
          (await sha256(text)) === record.stamp &&
          (text.trim() !== "" || stemOf(path) === stemOf(record.path))
        )
          found.push(path);
      }
      // Edited since: the one note that reads as it, as its base has it.
      if (found.length === 0) {
        const base = await this.ctx.bases.get(record.id, record.revision);
        if (base !== null)
          found = [...texts].filter(([, text]) => alike(base, text)).map(([path]) => path);
      }
      if (found.length !== 1) continue;
      const path = found[0]!;
      unindexed.delete(path);
      index.putPage({ ...record, path });
      state.unlinked = state.unlinked.filter((id) => id !== record.id);
      state.ask = state.ask.filter(
        (item) => !(item.kind === "moved-out" && item.pageId === record.id),
      );
      state.detached = state.detached.filter((other) => other !== entry);
    }
  }

  /**
   * The notes missing from where the index has them, each paired with a note Neon does not
   * know that holds the same text: one moved while Obsidian was closed. A pair is made only
   * when neither side could be paired with another, the same name deciding between notes of one
   * text; an empty note pairs by its name alone. A note that could be one of several stays
   * unpaired, and is not made a page while the question about the missing ones is open.
   */
  private async pairMoved(
    missing: readonly PageRecord[],
    unindexed: ReadonlySet<string>,
  ): Promise<Array<[PageRecord, string]>> {
    const notes: Array<{ path: string; text: string; stamp: string; empty: boolean }> = [];
    for (const path of unindexed) {
      const text = await this.ctx.vault.read(path);
      if (text !== null)
        notes.push({ path, text, stamp: await sha256(text), empty: text.trim() === "" });
    }
    const candidates = (record: PageRecord): string[] => {
      const same = notes.filter((note) => note.stamp === record.stamp);
      // Each could be the missing note: none is made a page while that is unsure.
      for (const note of same) this.unsure.add(note.path);
      const named = same.filter((note) => stemOf(note.path) === stemOf(record.path));
      // Empty notes are alike: only the name tells them apart.
      if (same.some((note) => note.empty)) return named.map((note) => note.path);
      return (same.length > 1 ? named : same).map((note) => note.path);
    };
    const choices = new Map(missing.map((record) => [record.id, candidates(record)]));
    const pairs: Array<[PageRecord, string]> = [];
    for (const record of missing) {
      const found = choices.get(record.id)!;
      if (found.length !== 1) continue;
      const rivals = missing.filter((other) => choices.get(other.id)!.includes(found[0]!));
      if (rivals.length === 1) pairs.push([record, found[0]!]);
    }
    // Then notes renamed and edited while Obsidian was closed: one alone reads as the missing
    // note edited, most of its words kept in their order, and is read so by no other.
    const exact = new Set([...choices.values()].flat());
    const records = missing.filter((record) => choices.get(record.id)!.length === 0);
    const left = notes.filter((note) => !note.empty && !exact.has(note.path));
    if (records.length > 0 && records.length * left.length <= ALIKE_PAIRS) {
      const alikes = new Map<string, string[]>();
      for (const record of records) {
        const base = await this.ctx.bases.get(record.id, record.revision);
        const found =
          base === null ? [] : left.filter((note) => alike(base, note.text)).map((n) => n.path);
        alikes.set(record.id, found);
        for (const path of found) this.unsure.add(path);
      }
      for (const record of records) {
        const found = alikes.get(record.id)!;
        if (found.length !== 1) continue;
        const rivals = records.filter((other) => alikes.get(other.id)!.includes(found[0]!));
        if (rivals.length === 1) pairs.push([record, found[0]!]);
      }
    }
    for (const [, path] of pairs) this.unsure.delete(path);
    return pairs;
  }

  /**
   * The pages whose attachments changed in the vault since they synced, told by each file's
   * size and time, then its hash: their copies are marked changed, to be uploaded anew.
   */
  private async changedFiles(): Promise<Set<string>> {
    const { index, vault } = this.ctx;
    const pages = new Set<string>();
    const byPath = new Map<string, FileRecord[]>();
    for (const file of index.files()) {
      if (file.changed === true) {
        pages.add(file.pageId);
        continue;
      }
      byPath.set(file.path, [...(byPath.get(file.path) ?? []), file]);
    }
    for (const [path, records] of byPath) {
      const stat = await vault.stat(path);
      if (stat === null) continue;
      const known = records.find(
        (record) => record.size !== undefined && record.mtime !== undefined,
      );
      if (known !== undefined && known.size === stat.size && known.mtime === stat.mtime) continue;
      let changed = false;
      if (known !== undefined) {
        const bytes = await vault.readBinary(path);
        changed = bytes !== null && (await sha256(bytes)) !== known.sha256;
      }
      for (const record of records) {
        index.putFile(
          changed
            ? { ...record, changed: true }
            : { ...record, size: stat.size, mtime: stat.mtime },
        );
        if (changed) pages.add(record.pageId);
      }
    }
    return pages;
  }

  /** Whether a note changed since its base, and how. */
  private async classify(record: PageRecord, text: string): Promise<NoteState> {
    const stamp = await sha256(text);
    if (stamp === record.stamp) return { kind: "clean", text };
    const base = await this.ctx.bases.get(record.id, record.revision);
    if (base === null) return { kind: "no-base", text };
    if (record.previousStamps.some((entry) => stamp.startsWith(entry)))
      return { kind: "stale", text };
    // A file older than the sync's last write of it, changed: a backup put back with its time.
    if (record.syncedAt !== undefined && this.ctx.vault.openNote(record.path) === null) {
      const stat = await this.ctx.vault.stat(record.path);
      if (stat !== null && stat.mtime < record.syncedAt - TIME_SLACK)
        return { kind: "stale", text };
    }
    const pushed = pushNote(this.codec, text, base, record.path, record.id);
    if (sameAsBase(pushed, base)) {
      // A change Neon does not see, as to front matter or comments: the note is clean as it is.
      this.ctx.index.putPage({ ...record, stamp, syncedAt: this.ctx.now() });
      return { kind: "clean", text };
    }
    // A sync cut short after it wrote the note, before it saved the index: the note is as a
    // newer base it kept, which is the note's base from now on, and not a change to send.
    for (const revision of await this.ctx.bases.revisions(record.id)) {
      if (revision === record.revision) continue;
      const newer = await this.ctx.bases.get(record.id, revision);
      if (newer === null) continue;
      if (!sameAsBase(pushNote(this.codec, text, newer, record.path, record.id), newer)) continue;
      this.ctx.index.putPage({
        ...record,
        revision,
        contentSeq: null,
        stamp,
        syncedAt: this.ctx.now(),
      });
      this.prune(record.id, revision);
      return { kind: "clean", text };
    }
    return { kind: "dirty", text };
  }

  /** A deleted note's record leaves its path to whatever note is there now. */
  private stepAside(record: PageRecord): void {
    const aside = joinPath(
      parentOf(record.path),
      `${stemOf(record.path)} (deleted ${record.id.slice(-8)}).md`,
    );
    this.ctx.index.putPage({ ...record, path: aside, syncedPath: aside });
  }

  /**
   * Applies a rename or move the vault told of, of a note or a folder of them; `ours` for one
   * the sync made itself.
   */
  private applyRename(from: string, to: string, ours = false): void {
    const { index, state } = this.ctx;
    // Notes moved out of the root folder before: followed outside, and syncing again as they
    // did once back in.
    for (const entry of [...state.detached]) {
      if (!within(entry.path, from)) continue;
      const path = `${to}${entry.path.slice(from.length)}`;
      const { id } = entry.record;
      if (
        within(path, this.root) &&
        isNote(path) &&
        index.pageAt(path) === null &&
        index.page(id) === null
      ) {
        index.putPage({ ...entry.record, path });
        state.unlinked = state.unlinked.filter((other) => other !== id);
        state.ask = state.ask.filter((item) => !(item.kind === "moved-out" && item.pageId === id));
        state.detached = state.detached.filter((other) => other !== entry);
        continue;
      }
      entry.path = path;
      for (const item of state.ask)
        if (item.kind === "moved-out" && item.pageId === id) item.path = path;
    }
    const moves: Array<[PageRecord, string]> = [];
    for (const record of index.pages()) {
      if (record.path === from) moves.push([record, to]);
      else if (within(record.path, from) && record.path !== from)
        moves.push([record, `${to}${record.path.slice(from.length)}`]);
    }
    for (const [record, path] of moves) {
      if (!within(path, this.root) || !isNote(path)) {
        // Out of the root folder: it stops syncing, and the person may trash the page. Its
        // record is kept aside, for the note to sync again should it come back.
        index.removePage(record.id);
        if (!state.unlinked.includes(record.id)) state.unlinked.push(record.id);
        state.detached = [
          ...state.detached.filter((entry) => entry.record.id !== record.id),
          { record, path },
        ];
        this.ask({ kind: "moved-out", pageId: record.id, path, title: record.title });
        continue;
      }
      const holder = index.pageAt(path);
      if (holder !== null && holder.id !== record.id) {
        if (!this.gone.has(holder.id)) continue;
        // The note there was deleted: its page stays deleted, and the note renamed onto its
        // path is the note's own page's.
        this.stepAside(holder);
      }
      index.putPage({ ...record, path });
    }
    for (const file of index.files()) {
      if (file.path === from) index.putFile({ ...file, path: to });
      else if (within(file.path, from))
        index.putFile({ ...file, path: `${to}${file.path.slice(from.length)}` });
    }
    this.moveInflight(from, to, ours);
    // Notes left unmatched follow too, with their questions.
    const moved = (path: string): string =>
      within(path, from) ? `${to}${path.slice(from.length)}` : path;
    state.unmatched = state.unmatched.map(moved);
    for (const item of state.ask) if (item.kind === "unmatched") item.path = moved(item.path);
  }

  /**
   * Requests written down and not yet answered follow their note or file. A move the person
   * made keeps where a create's note was, to send as a rename or move once the page is made;
   * one the sync made is Neon's, and moves that too.
   */
  private moveInflight(from: string, to: string, ours: boolean): void {
    const { state } = this.ctx;
    const moved = (path: string): string | null =>
      within(path, from) ? `${to}${path.slice(from.length)}` : null;
    for (const entry of state.inflight) {
      const path = moved(entry.path);
      if (path === null) continue;
      if (entry.kind === "create") {
        if (!ours) entry.origin ??= entry.path;
        else if (entry.origin !== undefined) entry.origin = moved(entry.origin) ?? entry.origin;
      }
      entry.path = path;
    }
  }

  // Pulling and pushing a workspace.

  private async syncWorkspace(entry: Listed, fresh: boolean): Promise<void> {
    const { workspace } = entry;
    const { index } = this.ctx;
    const records = (): PageRecord[] =>
      index.pages().filter((record) => record.workspaceId === workspace.id);

    if (this.pulls) await this.renameContainers(entry);

    // Pages trashed, gone or out of reach.
    if (this.pulls) {
      for (const record of records()) {
        if (!this.recordInScope(record)) continue;
        const remote = workspace.pages[record.id];
        if (remote !== undefined && syncable(remote, workspace)) continue;
        if (remote === undefined && !entry.complete) continue;
        await this.trashNote(record, remote === undefined ? "gone" : "trashed");
      }
    }

    // Creates a sync before sent without an answer: their pages, made or not, bind to their
    // notes first, so none is pulled as a second note. Those still waiting hold their pages back.
    if (this.pushes && !fresh) await this.settleCreates(workspace);
    const held = this.heldBack(workspace);

    // Renames and moves, both ways: a title and a place each go the way they changed, and
    // where both sides changed one apart, Neon's stands.
    const keep = new Map<string, KeptNote>();
    const placeChanges: PlaceChange[] = [];
    for (const record of records()) {
      const remote = workspace.pages[record.id];
      if (remote === undefined || record.path === record.syncedPath) continue;
      // A note gone since is on the ask list, or deleted: there is nothing to rename.
      if (!this.notes.has(record.id)) continue;
      const local = this.placeOf(record.path, record);
      if (local === null) {
        // Somewhere no page can be, such as a renamed space's folder: Neon's place stands.
        if (!this.pulls) keep.set(record.id, { parent: null, path: record.path, name: null });
        continue;
      }
      if (local.parent === null) {
        // Into a folder whose page the push makes first: the move waits for it. A title Neon
        // gave the page meanwhile, where the person kept its name, names the note there.
        const titleHere = local.title !== record.title;
        let path = record.path;
        if (this.pulls && !titleHere && remote.title !== record.title) {
          const named = joinPath(parentOf(record.path), `${safeName(remote.title)}.md`);
          const free =
            nameKey(named) === nameKey(record.path) ||
            (!(await this.ctx.vault.exists(named)) &&
              !this.unknown.has(named) &&
              index.pageAt(named) === null);
          if (free) path = named;
        }
        keep.set(record.id, { parent: null, path, name: null });
        if (!this.recordInScope(record)) continue;
        placeChanges.push({
          id: record.id,
          title: titleHere ? local.title : null,
          parent: "folder",
        });
        continue;
      }
      const titleHere = local.title !== record.title;
      const parentHere = local.parent !== record.parent;
      const titleThere = this.pulls && remote.title !== record.title;
      const parentThere = this.pulls && remote.parent !== record.parent;
      // A note this sync leaves alone keeps its name, for the next sync of everything to send.
      const chosen = this.recordInScope(record);
      if (
        chosen &&
        ((titleHere && titleThere && local.title !== remote.title) ||
          (parentHere && parentThere && local.parent !== remote.parent))
      ) {
        this.result.conflicts.push({
          kind: "copy",
          pageId: record.id,
          path: record.path,
          reason: "renamed-both",
        });
      }
      const sendTitle = titleHere && !titleThere;
      const sendParent = parentHere && !parentThere;
      if (!titleHere && !parentHere) {
        // Renamed here without a change Neon would see: the name stays as the person gave it,
        // unless Neon renamed or moved the page meanwhile.
        index.putPage({ ...record, syncedPath: record.path });
        if (!titleThere && !parentThere) {
          keep.set(record.id, {
            parent: local.parent,
            path: record.path,
            name: stemOf(record.path),
          });
        }
        continue;
      }
      if (!sendTitle && !sendParent) continue;
      keep.set(record.id, {
        parent: sendParent ? local.parent : "neon",
        path: record.path,
        name: sendTitle ? stemOf(record.path) : null,
      });
      if (!chosen) continue;
      placeChanges.push({
        id: record.id,
        title: sendTitle ? local.title : null,
        parent: sendParent ? local.parent : null,
      });
    }

    // New pages whose notes are here already: another device's, or this device's before its index.
    if (this.pulls) await this.adopt(workspace, keep, fresh, held);

    if (this.pulls) {
      const laid = layout({
        root: this.root,
        workspace,
        record: (id) => index.page(id),
        kept: keep,
        taken: (folder) =>
          [...this.unknown].filter((path) => parentOf(path) === folder).map(stemOf),
      });
      const sending = new Set(placeChanges.map((change) => change.id));
      // The pages this sync pulls: those whose notes are in what it syncs, or that it would put
      // there; every page in a sync of everything.
      const picked = (id: string): boolean => {
        if (held.has(id) || this.busy.has(id)) return false;
        if (this.scope === null) return true;
        const record = index.page(id);
        return (record !== null && this.recordInScope(record)) || this.inScope(laid.notes.get(id));
      };
      const order = laid.order.filter(picked);
      await this.moveNotes(order, laid.notes, sending, picked);
      // The notes are where Neon has their pages now: that is the place the next sync compares
      // a rename or move made here with. A title or place made here and not yet sent keeps the
      // old, and so does a note this sync leaves alone.
      const changes = new Map(placeChanges.map((change) => [change.id, change]));
      for (const record of records()) {
        const remote = workspace.pages[record.id];
        if (remote === undefined || !picked(record.id)) continue;
        const change = changes.get(record.id);
        const title = change === undefined || change.title === null ? remote.title : record.title;
        const parent =
          change === undefined || change.parent === null ? remote.parent : record.parent;
        if (record.parent !== parent || record.title !== title)
          index.putPage({ ...record, parent, title });
      }
      await this.pullContent(workspace, order, laid.notes);
      await this.refreshLinks(workspace);
      await this.save();
    }

    if (this.pushes && fresh) {
      // A device's first sync takes Neon in and sends nothing: notes Neon does not know wait.
    } else if (this.pushes) {
      await this.createPages(workspace);
      await this.pushPlaces(workspace, placeChanges);
      await this.mergeNotes(workspace);
      await this.trashPages(workspace);
    } else {
      for (const record of records()) {
        if (this.notes.get(record.id)?.kind === "dirty" && this.recordInScope(record))
          this.result.waiting.push(record.path);
      }
    }
  }

  /** Renames the folders of a workspace and its spaces whose names changed in Neon. */
  private async renameContainers(entry: Listed): Promise<void> {
    const { previous, workspace } = entry;
    if (previous === null) return;
    const moves: Array<[string, string]> = [];
    const oldBase = joinPath(this.root, previous.folder);
    const newBase = joinPath(this.root, workspace.folder);
    if (oldBase !== newBase) moves.push([oldBase, newBase]);
    const spaceMoves: Array<[string, string]> = [];
    if (previous.privateFolder !== workspace.privateFolder)
      spaceMoves.push([previous.privateFolder, workspace.privateFolder]);
    for (const teamspace of workspace.teamspaces) {
      const before = previous.teamspaces.find((entry) => entry.id === teamspace.id);
      if (before !== undefined && before.folder !== teamspace.folder)
        spaceMoves.push([before.folder, teamspace.folder]);
    }
    for (const [from, to] of spaceMoves)
      moves.push([joinPath(newBase, from), joinPath(newBase, to)]);
    for (const [from, to] of moves) {
      if (!(await this.ctx.vault.exists(from)) || (await this.ctx.vault.exists(to))) continue;
      this.ctx.own.renameFolder(from, to);
      await this.ctx.vault.rename(from, to);
      this.applyRename(from, to, true);
      for (const record of this.ctx.index.pages()) {
        if (within(record.path, to)) {
          // Where it was, for links written before, as in a note changed meanwhile.
          const before = `${from}${record.path.slice(to.length)}`;
          this.ctx.index.putPage({
            ...record,
            syncedPath: record.path,
            formerPaths: [before, ...record.formerPaths.filter((path) => path !== before)].slice(
              0,
              5,
            ),
          });
          this.moved.add(record.id);
        }
      }
      for (const path of [...this.unknown]) {
        if (within(path, from)) {
          this.unknown.delete(path);
          this.unknown.add(`${to}${path.slice(from.length)}`);
        }
      }
      this.scope =
        this.scope?.map((path) =>
          within(path, from) ? `${to}${path.slice(from.length)}` : path,
        ) ?? null;
    }
  }

  /**
   * Where a note's path puts its page: the workspace, the page or space above, and the title
   * its name gives. The parent is null when a folder on the way has no page yet.
   */
  private placeOf(
    path: string,
    record: PageRecord | null,
  ): { workspaceId: string; parent: ParentKey | null; title: string } | null {
    if (!within(path, this.root) || !isNote(path)) return null;
    const parts = path.slice(this.root.length + 1).split("/");
    if (parts.length < 3) return null;
    const workspace = this.ctx.state.workspaces.find((entry) => entry.folder === parts[0]);
    if (workspace === undefined) return null;
    let parent: ParentKey | null;
    if (parts[1] === workspace.privateFolder) parent = "private";
    else {
      const teamspace = workspace.teamspaces.find((entry) => entry.folder === parts[1]);
      if (teamspace === undefined) return null;
      parent = `teamspace:${teamspace.id}`;
    }
    if (record !== null && parentOf(path) === parentOf(record.syncedPath)) {
      // Renamed where it was: under the same page, whatever happened to that page's note.
      parent = record.parent;
    } else {
      for (let depth = 2; depth < parts.length - 1; depth += 1) {
        parent = this.folderPage(joinPath(this.root, ...parts.slice(0, depth + 1)));
        if (parent === null) break;
      }
    }
    const stem = stemOf(path);
    return {
      workspaceId: workspace.id,
      parent,
      title: record === null ? stem : titleFromName(stem, record.title),
    };
  }

  /**
   * The page whose sub-pages a folder holds: the page of the note beside it, or, when that note
   * no longer syncs, the page the notes the sync put in the folder are under. Null for none.
   */
  private folderPage(folder: string): ParentKey | null {
    const { index } = this.ctx;
    const beside = index.pageAt(`${folder}.md`);
    if (beside !== null) return `page:${beside.id}`;
    const inside = index
      .pages()
      .find(
        (record) => parentOf(record.syncedPath) === folder && record.parent.startsWith("page:"),
      );
    return inside?.parent ?? null;
  }

  /** Takes in notes already where new pages go, when they hold what the page does. */
  private async adopt(
    workspace: WorkspaceRecord,
    keep: ReadonlyMap<string, KeptNote>,
    fresh: boolean,
    held: ReadonlySet<string>,
  ): Promise<void> {
    if (this.unknown.size === 0) return;
    const { index, vault } = this.ctx;
    const ideal = layout({
      root: this.root,
      workspace,
      record: (id) => index.page(id),
      kept: keep,
      taken: () => [],
    });
    for (const id of ideal.order) {
      const path = ideal.notes.get(id)!;
      if (
        index.page(id) !== null ||
        held.has(id) ||
        !this.unknown.has(path) ||
        !this.inScope(path) ||
        this.ctx.state.unlinked.includes(id)
      )
        continue;
      const remote = workspace.pages[id]!;
      const text = await vault.read(path);
      if (text === null) continue;
      let page: PageMarkdown;
      try {
        page = await this.markdown(id);
      } catch {
        continue;
      }
      const pushed = pushNote(this.codec, text, page.markdown, path, id);
      // Empty notes are alike: after a device's first sync, an empty note where a new empty page
      // goes is the person's own, made as the page was.
      if (sameAsBase(pushed, page.markdown) && (fresh || text.trim() !== "")) {
        this.unknown.delete(path);
        index.putPage(this.newRecord(id, workspace.id, remote, path, page, await sha256(text)));
        await this.ctx.bases.put(id, page.revision, page.markdown);
        this.notes.set(id, { kind: "clean", text });
      } else if (fresh) {
        // This device had no record of the folder: its version is kept, and Neon's taken.
        const copy = await this.conflictCopy(path, text);
        this.unknown.delete(path);
        this.ctx.own.delete(path);
        await vault.trash(path);
        this.result.conflicts.push({ kind: "copy", pageId: id, path, copy, reason: "no-base" });
      }
    }
    if (fresh) await this.matchElsewhere(workspace, held);
  }

  /**
   * A device with no record of the folder: the notes not where a page goes that hold what a
   * page does, one Neon renamed or moved since, are taken in where they are, for the layout to
   * move. A note that could be one of several pages, or a page one of several notes, is not.
   * The others wait for the person, who says whether to make pages of them: each may be another
   * device's note of a page Neon renamed, moved or trashed since, or one never synced.
   */
  private async matchElsewhere(
    workspace: WorkspaceRecord,
    held: ReadonlySet<string>,
  ): Promise<void> {
    const { index, state, vault } = this.ctx;
    const folder = joinPath(this.root, workspace.folder);
    const left = [...this.unknown].filter((path) => within(path, folder) && this.inScope(path));
    if (left.length === 0) return;
    const byBody = new Map<string, string[]>();
    for (const page of Object.values(workspace.pages)) {
      if (!syncable(page, workspace) || index.page(page.id) !== null || held.has(page.id)) continue;
      if (state.unlinked.includes(page.id)) continue;
      const read = this.read.get(page.id);
      if (read === undefined) continue;
      const body = stripBlockIds(read.markdown.replace(/\r\n?/g, "\n")).body;
      if (body.trim() === "") continue;
      byBody.set(body, [...(byBody.get(body) ?? []), page.id]);
    }
    const texts = new Map<string, string>();
    const found = new Map<string, string[]>();
    for (const path of left) {
      const text = await vault.read(path);
      if (text === null) continue;
      texts.set(path, text);
      const ids = (byBody.get(pushNote(this.codec, text, null, path, "")) ?? []).filter((id) => {
        const markdown = this.read.get(id)!.markdown;
        return sameAsBase(pushNote(this.codec, text, markdown, path, id), markdown);
      });
      found.set(path, ids);
    }
    for (const [path, ids] of found) {
      if (ids.length !== 1) continue;
      const id = ids[0]!;
      if ([...found.values()].filter((other) => other.includes(id)).length !== 1) continue;
      const remote = workspace.pages[id]!;
      const page = this.read.get(id)!;
      const text = texts.get(path)!;
      const stem = stemOf(path);
      // Named as the note is: where Neon renamed the page since, the pull renames the note.
      index.putPage({
        ...this.newRecord(id, workspace.id, remote, path, page, await sha256(text)),
        title: safeName(remote.title) === stem ? remote.title : stem,
      });
      await this.ctx.bases.put(id, page.revision, page.markdown);
      this.notes.set(id, { kind: "clean", text });
      this.unknown.delete(path);
    }
    for (const path of left) {
      if (!this.unknown.has(path)) continue;
      if (!state.unmatched.includes(path)) state.unmatched.push(path);
      const text = texts.get(path);
      if (text !== undefined)
        state.unmatchedStamps = { ...state.unmatchedStamps, [path]: await sha256(text) };
      this.ask({ kind: "unmatched", pageId: `note:${path}`, path, title: stemOf(path) });
    }
  }

  private newRecord(
    id: string,
    workspaceId: string,
    remote: RemotePage,
    path: string,
    page: PageMarkdown,
    stamp: string,
  ): PageRecord {
    return {
      id,
      workspaceId,
      kind: remote.kind,
      path,
      syncedPath: path,
      title: remote.title,
      parent: remote.parent,
      access: remote.access,
      revision: page.revision,
      contentSeq: remote.contentSeq,
      stamp,
      previousStamps: [],
      formerPaths: [],
      syncedAt: this.ctx.now(),
    };
  }

  /** Moves notes to where the tree puts them, parents first; never one of a page not `picked`. */
  private async moveNotes(
    order: readonly string[],
    notes: Map<string, string>,
    pending: ReadonlySet<string>,
    picked: (id: string) => boolean,
  ): Promise<void> {
    const { index, vault, own } = this.ctx;
    const left = new Set<string>();
    for (const id of order) {
      const record = index.page(id);
      const target = notes.get(id);
      if (record === null || target === undefined || record.path === target) continue;
      if (!(await vault.exists(record.path))) {
        // A missing note stays on the ask list where it was.
        continue;
      }
      const occupant = index.pageAt(target);
      // A note this sync leaves alone is in the way: the sync of everything moves both.
      if (occupant !== null && occupant.id !== id && !picked(occupant.id)) continue;
      if (occupant !== null && occupant.id !== id) {
        // Another page's note is there and moves later: out of the way first.
        const aside = joinPath(
          parentOf(target),
          `${stemOf(target)} (moving ${occupant.id.slice(-8)}).md`,
        );
        own.rename(occupant.path, aside);
        await vault.rename(occupant.path, aside);
        index.putPage({ ...occupant, path: aside, syncedPath: aside });
      } else if (
        occupant === null &&
        (await vault.exists(target)) &&
        nameKey(target) !== nameKey(record.path)
      ) {
        this.error(`A file is in the way of ${target}; the note stays at ${record.path}.`, {
          path: record.path,
          pageId: id,
        });
        continue;
      }
      const from = record.path;
      // Notes the sync does not write from Neon, the person's own outside the root folder among
      // them, whose links name this note: written again to name it where it goes.
      const linkers = (vault.linkersOf?.(from) ?? []).filter(
        (path) => index.pageAt(path) === null && path !== from,
      );
      if (nameKey(from) === nameKey(target)) {
        // Only the case changes: through another name, for systems that ignore case.
        const between = joinPath(parentOf(target), `${stemOf(target)} (renaming).md`);
        own.rename(from, between);
        await vault.rename(from, between);
        own.rename(between, target);
        await vault.rename(between, target);
      } else {
        own.rename(from, target);
        await vault.rename(from, target);
      }
      for (const linker of linkers) {
        try {
          await vault.relink?.(linker, from, target);
        } catch (error) {
          if (error instanceof Error && error.name === "SyncStopped") throw error;
          this.error(`Could not update the links in ${linker}: ${messageOf(error)}`, {
            path: linker,
          });
        }
      }
      index.putPage({
        ...record,
        path: target,
        // A rename made here and not yet sent stays one, wherever its folder went.
        syncedPath: pending.has(id) ? record.syncedPath : target,
        formerPaths: [from, ...record.formerPaths.filter((path) => path !== from)].slice(0, 5),
      });
      this.moved.add(id);
      this.result.pulled.push({
        pageId: id,
        path: target,
        kind: parentOf(from) === parentOf(target) ? "renamed" : "moved",
        from,
      });
      left.add(from.slice(0, -3));
      await this.carryNewNotes(from.slice(0, -3), target.slice(0, -3), notes);
    }
    // The folders notes left, deepest first, once every note moved.
    for (const folder of [...left].sort((a, b) => b.length - a.length))
      await this.dropEmptyFolder(folder);
  }

  /**
   * Moves the notes the person made in a page's folder, its sub-pages to be, to the page's new
   * folder, as Neon moved or renamed it: without them, they would have no page above them. One
   * whose new place is taken stays.
   */
  private async carryNewNotes(from: string, to: string, notes: Map<string, string>): Promise<void> {
    if (nameKey(from) === nameKey(to)) return;
    const { vault, own } = this.ctx;
    const taken = new Set(notes.values());
    for (const path of [...this.unknown]) {
      if (!within(path, from) || path === from) continue;
      const moved = `${to}${path.slice(from.length)}`;
      if (taken.has(moved) || (await vault.exists(moved))) continue;
      own.rename(path, moved);
      await vault.rename(path, moved);
      this.moveInflight(path, moved, true);
      this.unknown.delete(path);
      this.unknown.add(moved);
      if (this.scope !== null)
        this.scope = this.scope.map((entry) => (entry === path ? moved : entry));
    }
  }

  /** Trashes a folder the sync made for sub-pages once nothing is left in it. */
  private async dropEmptyFolder(folder: string): Promise<void> {
    const { vault, own } = this.ctx;
    if (!within(folder, this.root) || folder === this.root) return;
    const listing = await vault.list(folder);
    if (listing === null || listing.files.length > 0 || listing.folders.length > 0) return;
    own.delete(folder);
    await vault.trash(folder);
  }

  /** Writes the content of pages new to the vault or changed in Neon into their notes. */
  private async pullContent(
    workspace: WorkspaceRecord,
    order: readonly string[],
    notes: Map<string, string>,
  ): Promise<void> {
    const { index, state } = this.ctx;
    const todo = order.filter((id) => !state.unlinked.includes(id));
    // The pages to read, read a few at once.
    const reads = todo.filter((id) => {
      const record = index.page(id);
      const remote = workspace.pages[id]!;
      const note = this.notes.get(id);
      if (record === null) return true;
      if (note === undefined) return false;
      return (
        record.contentSeq !== remote.contentSeq || note.kind === "no-base" || note.kind === "stale"
      );
    });
    let done = 0;
    await pool(reads, READS_AT_ONCE, async (id) => {
      await this.markdown(id).catch(() => null);
      done += 1;
      this.ctx.progress({ phase: "pull", done, total: reads.length });
    });
    for (const id of todo) {
      const remote = workspace.pages[id]!;
      const record = index.page(id);
      const path = notes.get(id)!;
      try {
        if (record === null) await this.pullNew(workspace, id, remote, path);
        else if (reads.includes(id)) await this.pullChanged(workspace, record, remote);
        else if (record.access !== remote.access)
          index.putPage({ ...record, access: remote.access });
      } catch (error) {
        this.error(`Could not pull ${path}: ${messageOf(error)}`, {
          path,
          pageId: id,
          ...(error instanceof NeonApiError ? { code: error.code } : {}),
        });
      }
    }
  }

  private async pullNew(
    workspace: WorkspaceRecord,
    id: string,
    remote: RemotePage,
    path: string,
  ): Promise<void> {
    const page = await this.markdown(id);
    await this.download(workspace, id, page.markdown);
    const note = pullNote(this.codec, page.markdown, null, path, id);
    if (!(await this.writeNote(path, note, null))) {
      this.error(`A note appeared at ${path} while the sync wrote it; it is left as it is.`, {
        path,
        pageId: id,
      });
      return;
    }
    await this.ctx.bases.put(id, page.revision, page.markdown);
    this.ctx.index.putPage(
      this.newRecord(id, workspace.id, remote, path, page, await sha256(note)),
    );
    this.notes.set(id, { kind: "clean", text: note });
    this.moved.add(id);
    this.result.pulled.push({ pageId: id, path, kind: "created" });
  }

  private async pullChanged(
    workspace: WorkspaceRecord,
    record: PageRecord,
    remote: RemotePage,
  ): Promise<void> {
    const { index } = this.ctx;
    const page = await this.markdown(record.id);
    const note = this.notes.get(record.id)!;
    const fresh = await this.download(workspace, record.id, page.markdown);
    if (page.revision === record.revision && note.kind === "clean") {
      index.putPage({ ...record, contentSeq: remote.contentSeq, access: remote.access });
      if (fresh > 0) await this.rewriteFromBase(index.page(record.id)!, note.text);
      return;
    }
    if (note.kind === "dirty") {
      // Changed on both sides: the push merges it, which brings Neon's changes too.
      if (!this.pushes) this.result.waiting.push(record.path);
      return;
    }
    const text = pullNote(this.codec, page.markdown, note.text, record.path, record.id);
    if (note.kind === "no-base" || note.kind === "stale") {
      const pushed = pushNote(this.codec, note.text, page.markdown, record.path, record.id);
      if (!sameAsBase(pushed, page.markdown)) {
        const copy = await this.conflictCopy(record.path, note.text);
        this.result.conflicts.push({
          kind: "copy",
          pageId: record.id,
          path: record.path,
          copy,
          reason: note.kind === "stale" ? "stale" : "no-base",
          ...(note.kind === "stale" ? { written: text } : {}),
        });
      }
    }
    if (!(await this.writeNote(record.path, text, note.text))) {
      // Typed in meanwhile: Neon's change waits, with the note's, for the next sync.
      this.result.waiting.push(record.path);
      return;
    }
    await this.ctx.bases.put(record.id, page.revision, page.markdown);
    this.prune(record.id, page.revision);
    const stamp = await sha256(text);
    index.putPage({
      ...record,
      revision: page.revision,
      contentSeq: remote.contentSeq,
      access: remote.access,
      stamp,
      syncedAt: this.ctx.now(),
      // The text before Neon's change: should it come back, it would undo that change.
      previousStamps:
        text === note.text ? record.previousStamps : await this.older(record, note.text, stamp),
    });
    this.notes.set(record.id, { kind: "clean", text });
    if (text !== note.text)
      this.result.pulled.push({ pageId: record.id, path: record.path, kind: "updated" });
  }

  /** The record's older texts, with `text` added as the newest, the last ten of them. */
  private async older(record: PageRecord, text: string, current: string): Promise<string[]> {
    const before = (await sha256(text)).slice(0, OLDER_DIGITS);
    return [before, ...record.previousStamps.filter((entry) => !entry.startsWith(before))]
      .filter((entry) => !current.startsWith(entry))
      .slice(0, OLDER_TEXTS);
  }

  /** Writes a clean note again from its base, for links whose targets moved. */
  private async rewriteFromBase(record: PageRecord, text: string): Promise<void> {
    const base = await this.ctx.bases.get(record.id, record.revision);
    if (base === null) return;
    const note = pullNote(this.codec, base, text, record.path, record.id);
    if (note === text || !(await this.writeNote(record.path, note, text))) return;
    const stamp = await sha256(note);
    this.ctx.index.putPage({ ...record, stamp, syncedAt: this.ctx.now() });
    this.notes.set(record.id, { kind: "clean", text: note });
  }

  /** Writes clean notes again whose links name pages or files that moved in this sync. */
  private async refreshLinks(workspace: WorkspaceRecord): Promise<void> {
    if (this.moved.size === 0 && this.downloaded.size === 0) return;
    const { index } = this.ctx;
    const needles = [...[...this.moved].map((id) => `page:${id}`), ...this.downloaded];
    for (const record of index.pages()) {
      if (record.workspaceId !== workspace.id) continue;
      const note = this.notes.get(record.id);
      if (note?.kind !== "clean") continue;
      const base = await this.ctx.bases.get(record.id, record.revision);
      if (base === null || !needles.some((needle) => base.includes(needle))) continue;
      await this.rewriteFromBase(record, note.text);
    }
  }

  /** Downloads the files a page shows that the vault lacks; how many it downloaded. */
  private async download(
    workspace: WorkspaceRecord,
    pageId: string,
    markdown: string,
  ): Promise<number> {
    const { api, vault, index, own } = this.ctx;
    let count = 0;
    const { maxFileBytes, strictFileSizes } = this.ctx.settings;
    for (const ref of fileRefs(markdown)) {
      const known = index.file(ref.url);
      if (known !== null && (await vault.exists(known.path))) continue;
      try {
        const info = await this.retry(() => api.fileInfo(ref.url)).catch(() => null);
        const name = safeFileName(
          nameWithExtension(info?.name ?? ref.name, info?.contentType ?? undefined),
        );
        // Too large for this device, or of a size it cannot tell: the link stays as Neon has it.
        const length = info?.size ?? null;
        if (
          maxFileBytes !== undefined &&
          (length === null ? strictFileSizes === true : length > maxFileBytes)
        ) {
          this.error(
            `Left ${name}${length === null ? "" : ` (${size(length)})`} out: it may be larger than this device downloads, ${size(maxFileBytes)}.`,
            { pageId },
          );
          continue;
        }
        const bytes = await this.retry(() => api.downloadFile(ref.url, info?.size ?? null));
        const digest = await sha256(bytes);
        const folder = joinPath(this.root, workspace.folder, this.ctx.settings.attachments);
        let path = "";
        for (let n = 1; ; n += 1) {
          const candidate = joinPath(folder, fileWithSuffix(name, n));
          if (!(await vault.exists(candidate))) {
            own.create(candidate);
            await vault.writeBinary(candidate, bytes);
            path = candidate;
            count += 1;
            this.result.attachments.downloaded += 1;
            break;
          }
          // A file of another size is another file: it is not read.
          if (info?.size != null && (await vault.stat(candidate))?.size !== info.size) continue;
          const existing = await vault.readBinary(candidate);
          if (existing !== null && (await sha256(existing)) === digest) {
            path = candidate;
            break;
          }
        }
        const stat = await vault.stat(path);
        index.putFile({
          url: ref.url,
          pageId,
          path,
          sha256: digest,
          downloaded: true,
          ...(stat === null ? {} : { size: stat.size, mtime: stat.mtime }),
        });
        this.downloaded.add(ref.url);
      } catch (error) {
        this.error(`Could not download ${ref.name}: ${messageOf(error)}`, { pageId });
      }
    }
    return count;
  }

  /** Keeps a note's own version in the conflicts folder beside the root; its path. */
  private async conflictCopy(path: string, text: string): Promise<string> {
    const { vault } = this.ctx;
    const date = new Date(this.ctx.now());
    const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}`;
    const folder = joinPath(parentOf(this.root), `${nameOf(this.root)} conflicts`);
    for (let n = 1; ; n += 1) {
      const candidate = joinPath(folder, `${fileWithSuffix(`${stemOf(path)} (${stamp})`, n)}.md`);
      if (await vault.exists(candidate)) continue;
      this.ctx.own.create(candidate);
      await vault.write(candidate, text, null);
      return candidate;
    }
  }

  /** Sends a note to the trash for a page trashed or gone, its changes kept first. */
  private async trashNote(record: PageRecord, reason: "trashed" | "gone"): Promise<void> {
    const { vault, index, own } = this.ctx;
    // Not read, as Obsidian was writing it: the note and its record stay for the next sync.
    if (this.busy.has(record.id)) return;
    const note = this.notes.get(record.id);
    if (note !== undefined) {
      let copy: string | undefined;
      if (note.kind === "dirty" || note.kind === "no-base") {
        copy = await this.conflictCopy(record.path, note.text);
        this.result.conflicts.push({
          kind: "copy",
          pageId: record.id,
          path: record.path,
          copy,
          reason,
        });
      }
      own.delete(record.path);
      await vault.trash(record.path);
      await this.dropEmptyFolder(record.path.slice(0, -3));
      this.result.pulled.push({ pageId: record.id, path: record.path, kind: "trashed" });
    }
    index.removePage(record.id);
    this.notes.delete(record.id);
    this.toTrash.delete(record.id);
    this.prune(record.id, null);
  }

  // Pushing.

  /** Makes a page for each new note of the workspace, parents first. */
  private async createPages(workspace: WorkspaceRecord): Promise<void> {
    const { state, vault } = this.ctx;
    const base = joinPath(this.root, workspace.folder);
    const paths = [...this.unknown]
      .filter((path) => within(path, base) && this.inScope(path))
      .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
    // Creates sent before and still not answered, their notes here or gone, wait for the next
    // sync, which settles them first.
    const waiting = new Set(
      state.inflight.flatMap((entry) => (entry.kind === "create" ? [entry.path] : [])),
    );
    // Level by level, parents first: a level's creates are written down, and saved once,
    // before any is sent, so a retry after a crash sends each again with its key.
    const levels = new Map<number, string[]>();
    for (const path of paths) {
      const depth = path.split("/").length;
      levels.set(depth, [...(levels.get(depth) ?? []), path]);
    }
    for (const level of levels.values()) {
      const requests: CreateRequest[] = [];
      for (const path of level) {
        if (waiting.has(path)) continue;
        if (this.unsure.has(path)) {
          this.result.waiting.push(path);
          continue;
        }
        // A note matched with no page by a device with no record of it waits for the person.
        if (state.unmatched.includes(path)) continue;
        const place = this.placeOf(path, null);
        if (place === null || place.parent === null) {
          this.error(
            `${path} is not in a teamspace's folder or under a page, so it has no place in Neon.`,
            { path },
          );
          continue;
        }
        const text = await vault.read(path);
        if (text === null) continue;
        const request: CreateRequest = {
          kind: "create",
          ref: this.ctx.newRef(),
          path,
          workspaceId: workspace.id,
          place: placeOf(place.parent),
          title: place.title,
          // Links to files not uploaded yet go as they are; a merge sends them once they are.
          markdown: pushNote(this.codec, text, null, path, "", new Set<string>()),
          at: this.ctx.now(),
        };
        state.inflight.push(request);
        requests.push(request);
      }
      if (requests.length === 0) continue;
      await this.save();
      for (const request of requests) {
        this.ctx.progress({ phase: "push", done: 0, total: paths.length, path: request.path });
        try {
          await this.createPage(workspace, request);
          this.unknown.delete(request.path);
        } catch (error) {
          this.error(`Could not make a page of ${request.path}: ${messageOf(error)}`, {
            path: request.path,
            ...(error instanceof NeonApiError ? { code: error.code } : {}),
          });
        }
      }
    }
  }

  /** Sends a create written down, and binds the page it made to its note. */
  private async createPage(workspace: WorkspaceRecord, request: CreateRequest): Promise<void> {
    const parent = placeParent(request.place);
    const made = await this.sendCreate(request);
    const remote: RemotePage = {
      id: made.id,
      kind: made.kind,
      parent,
      space: parent.startsWith("page:")
        ? (workspace.pages[parent.slice(5)]?.space ?? parent)
        : parent,
      position: made.position ?? "",
      title: made.title,
      access: made.access,
      // Made just now: as the request made it.
      contentSeq: 0,
      trashed: false,
    };
    await this.bindCreate(workspace, request, remote);
  }

  /**
   * Sends a create written down before, with its key: Neon makes the page once, however many
   * times it is sent. A definite refusal forgets the request; anything else may have made the
   * page, so the request stays written down, to be sent again with its key.
   */
  private async sendCreate(request: CreateRequest): Promise<Page> {
    const { api, state } = this.ctx;
    try {
      return await this.retry(() =>
        api.createPage(request.workspaceId, request.place, {
          title: request.title,
          ...(request.markdown === "" ? {} : { markdown: request.markdown }),
          client_ref: request.ref,
        }),
      );
    } catch (error) {
      if (refused(error)) state.inflight = state.inflight.filter((entry) => entry !== request);
      throw error;
    }
  }

  /**
   * Binds the page a create made to its note, wherever the note is now. Its base is the page
   * as Neon has it when that is still as the create made it; when Neon changed it since, the
   * note takes Neon's version if it still holds what was sent, and else its version goes to the
   * conflicts folder, as with no base. A note Obsidian is writing is bound by the next sync,
   * which sends the create again with its key.
   */
  private async bindCreate(
    workspace: WorkspaceRecord,
    request: CreateRequest,
    remote: RemotePage,
  ): Promise<void> {
    const { api, state, index, bases, vault } = this.ctx;
    const path = request.path;
    const known = index.page(remote.id);
    if (known !== null) {
      // A sync before pulled the page as Neon's, which moved or renamed it before the create
      // was answered: its note is that page's. The note the request was made from is kept as a
      // copy, and goes, rather than making the page twice.
      const read = await this.readNote(path);
      if (read === BUSY) {
        this.result.waiting.push(path);
        return;
      }
      const text = read ?? "";
      const copy = await this.conflictCopy(path, text);
      this.ctx.own.delete(path);
      await vault.trash(path);
      this.unknown.delete(path);
      state.inflight = state.inflight.filter((entry) => entry !== request);
      this.result.conflicts.push({
        kind: "copy",
        pageId: remote.id,
        path: known.path,
        copy,
        reason: "no-base",
      });
      return;
    }
    const page = await this.retry(() => api.pageMarkdown(remote.id));
    this.read.set(remote.id, page);
    workspace.pages[remote.id] = workspace.pages[remote.id] ?? remote;
    const read = await this.readNote(path);
    if (read === BUSY) {
      this.result.waiting.push(path);
      return;
    }
    const text = read ?? "";
    const record: PageRecord = {
      ...this.newRecord(remote.id, workspace.id, remote, path, page, await sha256(text)),
      // A rename or move made since the request was written down is the person's, to send.
      syncedPath: request.origin ?? path,
      parent: placeParent(request.place),
      title: request.title,
      contentSeq: null,
    };
    index.putPage(record);
    this.unknown.delete(path);
    state.inflight = state.inflight.filter((entry) => entry !== request);
    this.result.pushed.push({ pageId: remote.id, path, kind: "created" });
    const asMade = remote.contentSeq === 0;
    const missing = new Set<string>();
    const asSent = pushNote(this.codec, text, null, path, "", missing) === request.markdown;
    if (asSent && missing.size === 0) {
      // The note holds what was sent: it takes what Neon made of it.
      const note = pullNote(this.codec, page.markdown, text, path, remote.id);
      if (note === text || (await this.writeNote(path, note, text))) {
        await bases.put(remote.id, page.revision, page.markdown);
        index.putPage({ ...record, stamp: await sha256(note), syncedAt: this.ctx.now() });
        this.notes.set(remote.id, { kind: "clean", text: note });
        return;
      }
    }
    // Changed since it was sent, or its files wait for an upload: a merge sends the rest, on the
    // page as the create made it. With no such base, the merge keeps the note as a conflict. Its
    // stamp is Neon's version's, so that a sync that leaves it is followed by one that sends it.
    if (asMade) await bases.put(remote.id, page.revision, page.markdown);
    // The note was not written: its time tells nothing.
    const { syncedAt: _, ...unwritten } = record;
    index.putPage({
      ...unwritten,
      stamp: await sha256(pullNote(this.codec, page.markdown, text, path, remote.id)),
    });
    this.notes.set(remote.id, { kind: "dirty", text });
  }

  /**
   * Settles the creates of the workspace a sync before sent without an answer, before the
   * listing's new pages are laid out: each is sent again with its key, which answers the page
   * it made, and binds that page to its note. One whose key may be forgotten finds its page in
   * the listing instead, by title and place.
   */
  private async settleCreates(workspace: WorkspaceRecord): Promise<void> {
    const { state, vault } = this.ctx;
    const requests = state.inflight.filter(
      (entry): entry is CreateRequest =>
        entry.kind === "create" && entry.workspaceId === workspace.id,
    );
    for (const request of requests) {
      // Followed first, wherever this sync syncs: a note moved into it is still the request's.
      if (!this.unknown.has(request.path) && !(await vault.exists(request.path))) {
        // Deleted moments ago: it waits for its delete's grace.
        const deleting = state.events.some(
          (event) =>
            event.kind === "delete" && event.create === true && event.path === request.path,
        );
        if (deleting) continue;
        if (!this.createDeletes.has(request.path)) await this.findMoved(request);
      }
      if (!this.inScope(request.path)) continue;
      const here = this.unknown.has(request.path);
      try {
        const remote = await this.madeBy(workspace, request);
        if (remote === null) continue;
        if (here) await this.bindCreate(workspace, request, remote);
        else if (this.createDeletes.has(request.path))
          await this.trashMade(workspace, request, remote);
        else if (!within(request.path, this.root))
          await this.detachMade(workspace, request, remote);
        else await this.orphan(workspace, request, remote);
      } catch (error) {
        this.error(`Could not make a page of ${request.path}: ${messageOf(error)}`, {
          path: request.path,
          ...(error instanceof NeonApiError ? { code: error.code } : {}),
        });
      }
    }
  }

  /**
   * The page a create sent without an answer made: sent again with its key, which Neon answers
   * as it did the first time, making it now if it never did. A key Neon may have forgotten is
   * not sent: the page is the one listed with the create's title and place that holds what it
   * sent, when one alone does; else none was made, the request is forgotten, and null is given.
   */
  private async madeBy(
    workspace: WorkspaceRecord,
    request: CreateRequest,
  ): Promise<RemotePage | null> {
    const { state, index } = this.ctx;
    if (this.ctx.now() - request.at > KEY_LIFETIME) {
      const holding: RemotePage[] = [];
      // An empty page is any empty page: none is taken for the create's. One that holds what
      // the create sent is its page, wherever a teammate moved it, or whatever they named it.
      if (request.markdown.trim() !== "") {
        for (const page of Object.values(workspace.pages)) {
          if (page.trashed || page.kind !== "page" || index.page(page.id) !== null) continue;
          const read = await this.markdown(page.id).catch(() => null);
          if (read !== null && sameAsBase(request.markdown, read.markdown)) holding.push(page);
        }
      }
      if (holding.length === 1) return holding[0]!;
      state.inflight = state.inflight.filter((entry) => entry !== request);
      return null;
    }
    const made = await this.sendCreate(request);
    const listed = workspace.pages[made.id];
    return {
      id: made.id,
      kind: made.kind,
      parent: listed?.parent ?? placeParent(request.place),
      space: listed?.space ?? placeParent(request.place),
      position: made.position ?? "",
      title: made.title,
      access: made.access,
      // Not listed, its content is taken as changed since: no base is guessed.
      contentSeq: listed?.contentSeq ?? -1,
      trashed: false,
    };
  }

  /** The page of a create whose note the person deleted goes to the trash, as the note's would. */
  private async trashMade(
    workspace: WorkspaceRecord,
    request: CreateRequest,
    remote: RemotePage,
  ): Promise<void> {
    const { api, state } = this.ctx;
    try {
      await this.retry(() => api.trashPage(remote.id));
    } catch (error) {
      if (!(error instanceof NeonApiError) || (error.status !== 403 && error.status !== 404))
        throw error;
    }
    state.inflight = state.inflight.filter((entry) => entry !== request);
    workspace.pages[remote.id] = { ...(workspace.pages[remote.id] ?? remote), trashed: true };
    this.result.pushed.push({ pageId: remote.id, path: request.path, kind: "trashed" });
  }

  /**
   * The page of a create whose note is gone, with no delete Obsidian saw, nor a note that can
   * only be it: synced as a page whose note is missing, which the person is asked about, as any.
   */
  private async orphan(
    workspace: WorkspaceRecord,
    request: CreateRequest,
    remote: RemotePage,
  ): Promise<void> {
    const { api, state, index, bases } = this.ctx;
    const path = request.path;
    if (index.page(remote.id) !== null || index.pageAt(path) !== null) {
      state.inflight = state.inflight.filter((entry) => entry !== request);
      return;
    }
    const page = await this.retry(() => api.pageMarkdown(remote.id));
    this.read.set(remote.id, page);
    workspace.pages[remote.id] = workspace.pages[remote.id] ?? remote;
    const note = pullNote(this.codec, page.markdown, null, path, remote.id);
    index.putPage({
      ...this.newRecord(remote.id, workspace.id, remote, path, page, await sha256(note)),
      syncedPath: request.origin ?? path,
      parent: placeParent(request.place),
      title: request.title,
      contentSeq: null,
    });
    await bases.put(remote.id, page.revision, page.markdown);
    state.inflight = state.inflight.filter((entry) => entry !== request);
    this.ask({ kind: "missing", pageId: remote.id, path, title: request.title });
  }

  /**
   * The page of a create whose note the person moved out of the root folder: as a synced
   * note's moved out, it no longer syncs, and the person is asked whether to trash it.
   */
  private async detachMade(
    workspace: WorkspaceRecord,
    request: CreateRequest,
    remote: RemotePage,
  ): Promise<void> {
    const { api, state, bases, vault } = this.ctx;
    const page = await this.retry(() => api.pageMarkdown(remote.id));
    workspace.pages[remote.id] = workspace.pages[remote.id] ?? remote;
    await bases.put(remote.id, page.revision, page.markdown);
    const origin = request.origin ?? request.path;
    // Should the note come back, it is found by the text it holds now.
    const text = (await vault.read(request.path)) ?? "";
    const record = {
      ...this.newRecord(remote.id, workspace.id, remote, origin, page, await sha256(text)),
      parent: placeParent(request.place),
      title: request.title,
      contentSeq: null,
    };
    state.inflight = state.inflight.filter((entry) => entry !== request);
    if (!state.unlinked.includes(remote.id)) state.unlinked.push(remote.id);
    state.detached = [
      ...state.detached.filter((entry) => entry.record.id !== remote.id),
      { record, path: request.path },
    ];
    this.ask({ kind: "moved-out", pageId: remote.id, path: request.path, title: request.title });
  }

  /**
   * A note whose create waits for its answer, moved while Obsidian was closed: found by what
   * it holds, or, edited since, by reading as it, when one note alone does; an empty one by
   * being the one empty new note in its folder. One of several that could be it waits.
   */
  private async findMoved(request: CreateRequest): Promise<void> {
    const { state, vault } = this.ctx;
    const claimed = new Set(
      state.inflight.flatMap((entry) => (entry.kind === "create" ? [entry.path] : [])),
    );
    const free = [...this.unknown].filter(
      (path) => !claimed.has(path) && !state.unmatched.includes(path),
    );
    const texts = new Map<string, string>();
    for (const path of free) {
      const text = await vault.read(path);
      if (text !== null) texts.set(path, text);
    }
    let found: string[];
    if (request.markdown.trim() === "") {
      found = free.filter(
        (path) => parentOf(path) === parentOf(request.path) && texts.get(path)?.trim() === "",
      );
    } else {
      found = free.filter(
        (path) =>
          texts.has(path) &&
          pushNote(this.codec, texts.get(path)!, null, path, "") === request.markdown,
      );
      if (found.length === 0)
        found = free.filter((path) => texts.has(path) && alike(request.markdown, texts.get(path)!));
    }
    if (found.length !== 1) {
      // Each could be the note: none is made a page while the question about it is open.
      for (const path of found) this.unsure.add(path);
      return;
    }
    request.origin = request.origin ?? request.path;
    request.path = found[0]!;
  }

  /** The pages of the listing a create still waiting for its answer may have made. */
  private heldBack(workspace: WorkspaceRecord): Set<string> {
    const { state, index } = this.ctx;
    const held = new Set<string>();
    for (const entry of state.inflight) {
      if (entry.kind !== "create" || entry.workspaceId !== workspace.id) continue;
      const parent = placeParent(entry.place);
      for (const page of Object.values(workspace.pages)) {
        if (page.title === entry.title && page.parent === parent && index.page(page.id) === null)
          held.add(page.id);
      }
    }
    return held;
  }

  /** Sends the renames and moves made here, and moves a note back when Neon refuses. */
  private async pushPlaces(
    workspace: WorkspaceRecord,
    changes: readonly PlaceChange[],
  ): Promise<void> {
    const { api, index, vault, own } = this.ctx;
    for (const change of changes) {
      const record = index.page(change.id);
      if (record === null) continue;
      let parent = change.parent;
      if (parent === "folder") {
        const local = this.placeOf(record.path, record);
        if (local === null || local.parent === null) continue;
        parent = local.parent === record.parent ? null : local.parent;
      }
      const remote = workspace.pages[record.id];
      // The move Neon took, when the rename after it failed.
      let moved: ParentKey | null = null;
      try {
        if (parent !== null) {
          const target = parent;
          if (this.placeOf(record.path, record)?.workspaceId !== workspace.id) {
            throw new NeonApiError(400, "invalid_input", "A page moves within its workspace only.");
          }
          await this.retry(() => api.movePage(record.id, placeOf(target)));
          moved = target;
        }
        const title = change.title;
        if (title !== null) await this.retry(() => api.renamePage(record.id, title));
        // What was not sent is as Neon has it, once the pull put the note there.
        const now = {
          parent: parent ?? (this.pulls && remote !== undefined ? remote.parent : record.parent),
          title: title ?? (this.pulls && remote !== undefined ? remote.title : record.title),
        };
        index.putPage({ ...record, ...now, syncedPath: record.path });
        if (remote !== undefined) workspace.pages[record.id] = { ...remote, ...now };
        if (parent === null && title === null) continue;
        this.result.pushed.push({
          pageId: record.id,
          path: record.path,
          kind: parent !== null ? "moved" : "renamed",
        });
      } catch (error) {
        const code = error instanceof NeonApiError ? { code: error.code } : {};
        if (!refused(error)) {
          // No answer, or one that may change: the note stays where the person put it, for the
          // next sync to send again. A move Neon took is not sent twice.
          if (moved !== null) {
            index.putPage({ ...record, parent: moved });
            if (remote !== undefined) workspace.pages[record.id] = { ...remote, parent: moved };
          }
          this.error(
            `Could not send the move of ${record.path}: ${messageOf(error)}. The next sync sends it again.`,
            { path: record.path, pageId: record.id, ...code },
          );
          continue;
        }
        // Neon refused: the note goes back where it was.
        let back = record.syncedPath;
        if ((await vault.exists(back)) || index.pageAt(back) !== null) back = record.path;
        if (back !== record.path && (await vault.exists(record.path))) {
          own.rename(record.path, back);
          await vault.rename(record.path, back);
        }
        // Neon's place is the one to compare with from now on; the next sync puts the note there.
        const neons =
          this.pulls && remote !== undefined ? { parent: remote.parent, title: remote.title } : {};
        index.putPage({
          ...record,
          ...neons,
          ...(moved === null ? {} : { parent: moved }),
          path: back,
          syncedPath: back,
        });
        this.error(
          `Neon did not take the move of ${record.path}: ${messageOf(error)}. The note is back at ${back}.`,
          { path: back, pageId: record.id, ...code },
        );
      }
    }
  }

  /** Merges each note changed here into its page. */
  private async mergeNotes(workspace: WorkspaceRecord): Promise<void> {
    const { index, state, bases } = this.ctx;
    // A merge without an answer whose page no longer syncs, or whose base is gone since, as a
    // pull took the page's changes in, is settled: Neon's page holds what it did.
    for (const entry of [...state.inflight]) {
      if (entry.kind !== "merge") continue;
      const record = index.page(entry.pageId);
      if (record !== null && record.workspaceId !== workspace.id) continue;
      if (record === null || (await bases.get(entry.pageId, entry.revision)) === null)
        state.inflight = state.inflight.filter((other) => other !== entry);
    }
    const ids = index
      .pages()
      .filter(
        (record) =>
          record.workspaceId === workspace.id &&
          this.notes.get(record.id)?.kind === "dirty" &&
          this.recordInScope(record),
      )
      .map((record) => record.id);
    let done = 0;
    for (const id of ids) {
      const record = index.page(id);
      if (record === null) continue;
      this.ctx.progress({ phase: "push", done, total: ids.length, path: record.path });
      try {
        await this.mergeNote(workspace, record);
      } catch (error) {
        this.error(`Could not push ${record.path}: ${messageOf(error)}`, {
          path: record.path,
          pageId: id,
          ...(error instanceof NeonApiError ? { code: error.code } : {}),
        });
      }
      done += 1;
    }
  }

  private async mergeNote(workspace: WorkspaceRecord, record: PageRecord): Promise<void> {
    const { api, index, bases } = this.ctx;
    const text = await this.readNote(record.path);
    if (text === null) return;
    if (text === BUSY) {
      this.result.waiting.push(record.path);
      return;
    }
    const base = await bases.get(record.id, record.revision);
    if (base === null) {
      await this.takeNeons(workspace, record, text, "no-base");
      return;
    }
    // A comment left open hides the rest of the note: sent so, the merge would take what it
    // hides out of the page. The note waits until it is closed.
    if (hiddenByOpenComment(this.codec, text, base, record.path, record.id).length > 0) {
      this.result.waiting.push(record.path);
      this.error(
        `${nameOf(record.path)} has a comment, %% or <!--, that is never closed, which hides the rest of the note from Neon. Close it to send the note.`,
        { path: record.path, pageId: record.id, code: "comment_open" },
      );
      return;
    }
    const missing = new Set<string>();
    pushNote(this.codec, text, base, record.path, record.id, missing);
    // An upload not answered for a file the note no longer shows is not sent again.
    this.ctx.state.inflight = this.ctx.state.inflight.filter(
      (entry) => entry.kind !== "upload" || entry.pageId !== record.id || missing.has(entry.path),
    );
    if (missing.size > 0 && !(await this.upload(record, missing))) {
      // The merge waits for the file, for the next sync, which sends its upload again: sent
      // without it, the link would go to Neon as text, and come back into the note as such.
      this.result.waiting.push(record.path);
      this.error(
        `${nameOf(record.path)} waits for its files to upload; the next sync sends it with them. To send its text now, take the links to them out.`,
        { path: record.path, pageId: record.id, code: "waiting_for_files" },
      );
      return;
    }
    const pushed = pushNote(this.codec, text, base, record.path, record.id);
    const { state } = this.ctx;
    const pending = state.inflight.find(
      (entry): entry is MergeRequest => entry.kind === "merge" && entry.pageId === record.id,
    );
    if (sameAsBase(pushed, base) && pending === undefined) {
      index.putPage({ ...record, stamp: await sha256(text), syncedAt: this.ctx.now() });
      return;
    }
    let sent = { base, revision: record.revision };
    let answer: EditedPage;
    try {
      const pendingBase =
        pending === undefined ? null : await bases.get(record.id, pending.revision);
      if (pending !== undefined && pendingBase !== null) {
        // The merge sent before, whose answer was lost: sent again as it was, Neon answers it.
        const first = await this.sendMerge(record, pending, pendingBase);
        if (pending.from === pushed) {
          answer = first;
          sent = { base: pendingBase, revision: pending.revision };
        } else {
          // The note changed since: what changed goes on the page as that merge left it.
          const left = this.mergedPage(first);
          const onto =
            left === null
              ? null
              : mergeTexts(pending.from, pushed, stripBlockIds(lf(left.markdown)).body);
          if (left !== null && onto !== null) {
            await bases.put(record.id, left.revision, left.markdown);
            sent = { base: left.markdown, revision: left.revision };
            answer = await this.sendMerge(record, this.recordMerge(record, sent, onto, pushed));
          } else
            answer = await this.sendMerge(record, this.recordMerge(record, sent, pushed, pushed));
        }
      } else {
        if (pending !== undefined) this.forgetMerge(pending);
        answer = await this.sendMerge(record, this.recordMerge(record, sent, pushed, pushed));
      }
    } catch (error) {
      if (error instanceof NeonApiError) {
        if (error.code === "base_unrelated")
          return this.takeNeons(workspace, record, text, "base-unrelated");
        if (error.status === 403) return this.takeNeons(workspace, record, text, "view-only");
        if (error.status === 404) return this.takeNeons(workspace, record, text, "gone");
      }
      throw error;
    }
    const markdown =
      answer.markdown ?? (await this.retry(() => api.pageMarkdown(record.id))).markdown;
    const revision = answer.markdown_revision ?? answer.revision ?? sent.revision;
    const results = answer.results[0];
    this.result.pushed.push({
      pageId: record.id,
      path: record.path,
      kind: "merged",
      blocks: {
        changed: results?.changed?.length ?? results?.replaced ?? 0,
        added: results?.added.length ?? 0,
        removed: results?.removed ?? 0,
        moved: results?.moved?.length ?? 0,
      },
    });
    for (const conflict of results?.conflicts ?? []) {
      this.result.conflicts.push({
        kind: "block",
        pageId: record.id,
        path: record.path,
        conflict: conflict.kind,
        blockId: conflict.block_id,
        threadId: conflict.thread_id ?? null,
      });
    }
    await bases.put(record.id, revision, markdown);
    if (revision === record.revision && revision === sent.revision) {
      // Neon's page is as it was: the note differs in its writing alone, which stays.
      index.putPage({ ...record, stamp: await sha256(text), syncedAt: this.ctx.now() });
      this.notes.set(record.id, { kind: "clean", text });
      return;
    }
    // The merged page comes back into the note. When the person typed meanwhile, Neon's changes
    // go in around what they typed, which the next sync sends; when both touched the same lines,
    // the note keeps its base, and the next sync merges it again, which changes nothing twice.
    await this.download(workspace, record.id, markdown);
    const note = pullNote(this.codec, markdown, text, record.path, record.id);
    const current = await this.readNote(record.path);
    const merged =
      current === null || current === BUSY
        ? null
        : current === text
          ? note
          : mergeTexts(text, current, note);
    if (
      current === null ||
      current === BUSY ||
      merged === null ||
      !(await this.writeNote(record.path, merged, current))
    ) {
      this.result.waiting.push(record.path);
      return;
    }
    if (merged !== note) this.result.waiting.push(record.path);
    const stamp = await sha256(note);
    index.putPage({
      ...record,
      revision,
      // The page's content changed, to a number Neon's answer does not give: the next listing's.
      contentSeq: null,
      stamp,
      syncedAt: this.ctx.now(),
      // Only a merge that brought Neon's changes in makes the text sent an older copy: going
      // back on the person's own change is theirs to do.
      previousStamps: note === text ? record.previousStamps : await this.older(record, text, stamp),
    });
    this.prune(record.id, revision);
    this.notes.set(
      record.id,
      merged === note ? { kind: "clean", text: note } : { kind: "dirty", text: merged },
    );
  }

  /**
   * A merge written down before it is sent, kept in the state, saved with the next save, until
   * Neon answers it or refuses it for good.
   */
  private recordMerge(
    record: PageRecord,
    sent: { base: string; revision: string },
    markdown: string,
    from: string,
  ): MergeRequest {
    const request: MergeRequest = {
      kind: "merge",
      ref: this.ctx.newRef(),
      pageId: record.id,
      path: record.path,
      revision: sent.revision,
      markdown,
      from,
      at: this.ctx.now(),
    };
    this.ctx.state.inflight.push(request);
    return request;
  }

  private forgetMerge(request: MergeRequest): void {
    this.ctx.state.inflight = this.ctx.state.inflight.filter((entry) => entry !== request);
  }

  /**
   * Sends a merge with its key, on its base: the base given, or the one it was written down
   * with. An answer, or a refusal for good, settles it; one that may come later keeps it.
   */
  private async sendMerge(
    record: PageRecord,
    request: MergeRequest,
    base?: string,
  ): Promise<EditedPage> {
    const { api, bases } = this.ctx;
    const on = base ?? (await bases.get(record.id, request.revision));
    if (on === null) {
      this.forgetMerge(request);
      throw new Error("Its base is gone; the next sync merges it again.");
    }
    try {
      const answer = await this.retry(() =>
        api.editMarkdown(record.id, {
          operations: [{ op: "merge", base: on, markdown: request.markdown }],
          client_ref: request.ref,
        }),
      );
      this.forgetMerge(request);
      return answer;
    } catch (error) {
      if (refused(error)) this.forgetMerge(request);
      throw error;
    }
  }

  /** The page as a merge's answer left it, with its revision; null when it does not tell. */
  private mergedPage(answer: EditedPage): { markdown: string; revision: string } | null {
    const revision = answer.markdown_revision ?? answer.revision ?? null;
    if (answer.markdown === undefined || answer.markdown === null || revision === null) return null;
    return { markdown: answer.markdown, revision };
  }

  /** The note's version goes to the conflicts folder, and Neon's takes its place. */
  private async takeNeons(
    workspace: WorkspaceRecord,
    record: PageRecord,
    text: string,
    reason: "no-base" | "base-unrelated" | "view-only" | "gone",
  ): Promise<void> {
    const { api, index, bases } = this.ctx;
    let page: PageMarkdown;
    try {
      page = await this.retry(() => api.pageMarkdown(record.id));
    } catch (error) {
      if (error instanceof NeonApiError && error.status === 404) {
        // Gone, or out of reach: the note goes to the trash, its text kept first.
        this.notes.set(record.id, { kind: "dirty", text });
        await this.trashNote(record, "gone");
        return;
      }
      throw error;
    }
    await this.download(workspace, record.id, page.markdown);
    // The note as it is now, typed in or not, is what the copy keeps.
    const read = await this.readNote(record.path);
    if (read === BUSY) {
      this.result.waiting.push(record.path);
      return;
    }
    const latest = read ?? text;
    const copy = await this.conflictCopy(record.path, latest);
    this.result.conflicts.push({
      kind: "copy",
      pageId: record.id,
      path: record.path,
      copy,
      reason,
    });
    const note = pullNote(this.codec, page.markdown, latest, record.path, record.id);
    if (!(await this.writeNote(record.path, note, latest))) {
      this.result.waiting.push(record.path);
      return;
    }
    await bases.put(record.id, page.revision, page.markdown);
    this.prune(record.id, page.revision);
    const stamp = await sha256(note);
    index.putPage({
      ...record,
      revision: page.revision,
      stamp,
      contentSeq: null,
      syncedAt: this.ctx.now(),
    });
    this.notes.set(record.id, { kind: "clean", text: note });
  }

  /**
   * Uploads local files a note links to that its page has no copy of in Neon yet; false when
   * one went without an answer, to be sent again with its key.
   */
  private async upload(record: PageRecord, paths: ReadonlySet<string>): Promise<boolean> {
    const { api, vault, state, index } = this.ctx;
    let answered = true;
    const { maxFileBytes } = this.ctx.settings;
    // The uploads to send, each written down with its key, all saved once before any goes.
    const sending: Array<{
      path: string;
      stat: { size: number; mtime: number } | null;
      entry: Extract<Inflight, { kind: "upload" }>;
    }> = [];
    let added = false;
    for (const path of paths) {
      const name = nameOf(path);
      // Too large for this device, or for Neon at this size before: not read.
      const stat = await vault.stat(path);
      const length = stat?.size ?? null;
      if (length === null) continue;
      if (maxFileBytes !== undefined && length > maxFileBytes) {
        this.error(
          `Left ${name} (${size(length)}) out: it is larger than this device uploads, ${size(maxFileBytes)}.`,
          { path, pageId: record.id },
        );
        continue;
      }
      if (state.tooLarge.some((entry) => entry.path === path && entry.size === length)) {
        this.error(`Left ${name} (${size(length)}) out: Neon takes no file this large.`, {
          path,
          pageId: record.id,
          code: "file_too_large",
        });
        continue;
      }
      let entry = state.inflight.find(
        (item): item is Extract<Inflight, { kind: "upload" }> =>
          item.kind === "upload" && item.pageId === record.id && item.path === path,
      );
      if (entry === undefined) {
        entry = {
          kind: "upload",
          ref: this.ctx.newRef(),
          pageId: record.id,
          path,
          name,
          fileKind: fileKind(path),
          at: this.ctx.now(),
        };
        state.inflight.push(entry);
        added = true;
      }
      sending.push({ path, stat, entry });
    }
    if (added) await this.save();
    for (const { path, stat, entry: written } of sending) {
      let entry = written;
      const bytes = await vault.readBinary(path);
      if (bytes === null) continue;
      const send = async (item: Extract<Inflight, { kind: "upload" }>) =>
        this.retry(() =>
          api.uploadFile(record.id, { name: item.name, bytes }, item.fileKind, item.ref),
        );
      let uploaded;
      try {
        uploaded = await send(entry);
      } catch (error) {
        if (!(error instanceof NeonApiError)) throw error;
        // A type the kind does not take goes as a file; a file changed since its first try, anew.
        if (
          (error.status === 415 && entry.fileKind !== "file") ||
          error.code === "client_ref_reused"
        ) {
          const again: Extract<Inflight, { kind: "upload" }> = {
            ...entry,
            ref: this.ctx.newRef(),
            fileKind: error.status === 415 ? "file" : entry.fileKind,
          };
          state.inflight = state.inflight.map((item) => (item === entry ? again : item));
          await this.save();
          entry = again;
          uploaded = await send(again);
        } else {
          // Refused for good: the next sync starts afresh. Anything else may have stored the
          // file, so the request stays written down, to be sent again with its key.
          if (refused(error)) {
            state.inflight = state.inflight.filter((item) => item !== entry);
            // A file changed since it synced, refused: the page keeps the copy it has.
            for (const old of index.filesAt(path))
              if (old.pageId === record.id && old.changed === true)
                index.putFile({
                  ...old,
                  changed: false,
                  ...(stat === null ? {} : { size: stat.size, mtime: stat.mtime }),
                });
          } else answered = false;
          // Too large: not read again while it stays this size.
          if (error.status === 413)
            state.tooLarge = [
              ...state.tooLarge.filter((item) => item.path !== path),
              { path, size: bytes.byteLength },
            ];
          this.error(`Could not upload ${path}: ${error.message}`, {
            path,
            pageId: record.id,
            code: error.code,
          });
          continue;
        }
      }
      index.putFile({
        url: uploaded.url,
        pageId: record.id,
        path,
        sha256: uploaded.sha256,
        downloaded: false,
        ...(stat === null ? {} : { size: stat.size, mtime: stat.mtime }),
      });
      state.inflight = state.inflight.filter((item) => item !== entry);
      this.result.attachments.uploaded += 1;
    }
    return answered;
  }

  /** Trashes the pages of notes deleted here, once their grace passed; a parent asks first. */
  private async trashPages(workspace: WorkspaceRecord): Promise<void> {
    const { api, index } = this.ctx;
    // Which pages have sub-pages is decided before any is trashed, which would hide them.
    const parents = new Set(
      [...this.toTrash].filter((id) =>
        Object.values(workspace.pages).some(
          (page) => page.parent === `page:${id}` && !page.trashed,
        ),
      ),
    );
    for (const id of [...this.toTrash]) {
      const record = index.page(id);
      if (record === null || record.workspaceId !== workspace.id) continue;
      if (parents.has(id)) {
        this.ask({ kind: "deleted-parent", pageId: id, path: record.path, title: record.title });
        continue;
      }
      try {
        await this.retry(() => api.trashPage(id));
      } catch (error) {
        if (!(error instanceof NeonApiError) || (error.status !== 403 && error.status !== 404)) {
          this.error(`Could not trash ${record.title} in Neon: ${messageOf(error)}`, {
            path: record.path,
            pageId: id,
          });
          continue;
        }
      }
      index.removePage(id);
      this.prune(id, null);
      const remote = workspace.pages[id];
      if (remote !== undefined) workspace.pages[id] = { ...remote, trashed: true };
      this.toTrash.delete(id);
      this.result.pushed.push({ pageId: id, path: record.path, kind: "trashed" });
    }
  }

  // Looking without syncing, on copies of the state and the index.

  /** The vault's changes as a sync would find them, written nowhere. */
  async preview(): Promise<LocalChange[]> {
    // A pull's look at the vault, which makes no page notes for new folders.
    this.mode = "pull";
    const { state, index } = this.ctx;
    const asked = new Set(state.ask.map((item) => item.pageId));
    await this.intake(false);
    const changes: LocalChange[] = [];
    for (const record of index.pages()) {
      if (this.toTrash.has(record.id)) {
        changes.push({
          path: this.deletedFrom.get(record.id) ?? record.path,
          pageId: record.id,
          kinds: ["deleted"],
        });
        continue;
      }
      const note = this.notes.get(record.id);
      if (note === undefined) continue;
      const kinds: LocalKind[] = [];
      if (note.kind === "dirty" || note.kind === "no-base") kinds.push("changed");
      const placed = record.path !== record.syncedPath;
      if (placed)
        kinds.push(parentOf(record.path) === parentOf(record.syncedPath) ? "renamed" : "moved");
      if (kinds.length === 0) continue;
      changes.push({
        path: record.path,
        pageId: record.id,
        kinds,
        ...(placed ? { from: record.syncedPath } : {}),
      });
    }
    // Deletes a pull leaves for the next push: those in their grace, and those past it. A page
    // with sub-pages, a folder's notes, and more than three past their grace, or within a minute,
    // ask first, as the sync would.
    const deletes = state.events.filter((event) => event.kind === "delete");
    const confirmedCount = deletes.filter(
      (event) => event.kind === "delete" && event.confirmed,
    ).length;
    for (const event of deletes) {
      if (event.kind !== "delete") continue;
      const pageId = event.pageId ?? index.pageAt(event.path)?.id ?? null;
      // Trashed at the next sync, or put back since: listed as such above.
      if (pageId !== null && (this.toTrash.has(pageId) || !this.gone.has(pageId))) continue;
      const asks =
        pageId !== null && this.subPages(pageId) > 0
          ? "sub-pages"
          : event.folder === true
            ? "folder"
            : event.many === true || (event.confirmed && confirmedCount > MASS_DELETE)
              ? "many"
              : null;
      changes.push({
        path: event.path,
        pageId,
        kinds: ["deleted"],
        ...(event.confirmed ? {} : { pending: true }),
        ...(asks === null ? {} : { asks }),
      });
    }
    for (const item of state.ask) {
      if (asked.has(item.pageId) || item.kind === "unmatched") continue;
      const kind: LocalKind =
        item.kind === "moved-out" ? "moved-out" : item.kind === "missing" ? "missing" : "deleted";
      changes.push({
        path: item.path,
        pageId: item.pageId,
        kinds: [kind],
        ...(kind === "deleted"
          ? {
              asks:
                item.kind === "deleted-parent"
                  ? ("sub-pages" as const)
                  : item.kind === "deleted" && item.why === "folder"
                    ? ("folder" as const)
                    : ("many" as const),
            }
          : {}),
      });
    }
    for (const path of this.unknown)
      if (!state.unmatched.includes(path)) changes.push({ path, pageId: null, kinds: ["created"] });
    return changes.sort(byPath);
  }

  /** Neon's changes since this device last pulled, from a listing, pulled nowhere. */
  async incoming(): Promise<{ changes: IncomingChange[]; errors: string[] }> {
    this.mode = "pull";
    const { index, state } = this.ctx;
    const listed = await this.list();
    const changes: IncomingChange[] = [];
    // Pages this device changed in Neon since it last read their number: theirs or another's?
    const unsure: Array<{ change: IncomingChange; record: PageRecord }> = [];
    for (const { workspace, complete } of listed) {
      const laid = layout({
        root: this.root,
        workspace,
        record: (id) => index.page(id),
        kept: new Map(),
        taken: () => [],
      });
      const change = (
        page: { id: string; title: string },
        path: string | null,
        kinds: IncomingKind[],
      ): IncomingChange => ({
        pageId: page.id,
        workspaceId: workspace.id,
        title: page.title,
        path,
        kinds,
      });
      for (const page of Object.values(workspace.pages)) {
        if (state.unlinked.includes(page.id)) continue;
        const record = index.page(page.id);
        if (!syncable(page, workspace)) {
          if (record !== null)
            changes.push(change(page, record.path, [page.trashed ? "trashed" : "removed"]));
          continue;
        }
        if (record === null) {
          changes.push(change(page, laid.notes.get(page.id) ?? null, ["created"]));
          continue;
        }
        const kinds: IncomingKind[] = [];
        if (page.contentSeq !== record.contentSeq) kinds.push("changed");
        if (page.title !== record.title) kinds.push("renamed");
        if (page.parent !== record.parent) kinds.push("moved");
        if (kinds.length === 0) continue;
        const found = change(page, record.path, kinds);
        if (record.contentSeq === null && kinds.includes("changed"))
          unsure.push({ change: found, record });
        changes.push(found);
      }
      if (complete) {
        for (const record of index.pages()) {
          if (record.workspaceId === workspace.id && workspace.pages[record.id] === undefined)
            changes.push(change(record, record.path, ["removed"]));
        }
      }
    }
    // The page as this device last sent it is no change to bring back.
    await pool(unsure, READS_AT_ONCE, async ({ change, record }) => {
      const page = await this.retry(() => this.ctx.api.pageMarkdown(record.id)).catch(() => null);
      if (page !== null && page.revision === record.revision)
        change.kinds = change.kinds.filter((kind) => kind !== "changed");
    });
    return {
      changes: changes.filter((entry) => entry.kinds.length > 0).sort(byPath),
      errors: this.result.errors.map((error) => error.message),
    };
  }
}

/**
 * Whether Neon refused a request for good, as invalid, forbidden, gone or in conflict, rather
 * than not answering or answering in a way that may change: a lost answer, a timeout, a rate
 * limit, an ended sign-in or a server error may have done the work, or may do it when sent
 * again.
 */
export function refused(error: unknown): boolean {
  if (!(error instanceof NeonApiError)) return false;
  if (error.code === "client_ref_in_progress") return false;
  // A request refused for its sign-in was never looked at: it may go through once signed in.
  if (error.status === 401 || error.status === 408 || error.status === 429) return false;
  return error.status >= 400 && error.status < 500;
}

/** The parent a place names. */
function placeParent(place: Place): ParentKey {
  if ("parent_id" in place) return `page:${place.parent_id}`;
  if ("teamspace_id" in place) return `teamspace:${place.teamspace_id}`;
  return "private";
}
