/**
 * The sync engine: it pulls the chosen workspaces' pages into the root folder and pushes the
 * vault's changes back, when the person asks, as `run.ts` sets out. Between syncs it listens to
 * the vault's events, as the plugin passes them on, and writes them down for the next sync: a
 * rename, a move, a delete, which it trashes in Neon at that sync once a grace has passed with
 * no undo. It touches Obsidian only through the vault adapter and the link resolver.
 */

import type { NeonClient } from "../api/client";
import { NeonApiError } from "../api/errors";
import { dialectOf, type Dialect, type LineBreaks } from "../codec";
import { sha256 } from "./hash";
import { MemoryIndex, type BaseStore } from "./index-store";
import type { LinkResolver } from "./links";
import { OwnOps } from "./own-ops";
import { pullNote } from "./notes";
import { isNote, within } from "./paths";
import {
  emptyResult,
  type FirstSyncPlan,
  type SyncMode,
  type SyncProgress,
  type SyncResult,
} from "./result";
import { Run } from "./run";
import { emptyState, type AskItem, type StateStore, type SyncState } from "./state";
import type { VaultAdapter } from "./vault";

/** The calls a sync makes to Neon: `NeonClient`'s, or a fake's in the tests. */
export type SyncApi = Pick<
  NeonClient,
  | "whoami"
  | "workspaces"
  | "teamspaces"
  | "workspacePages"
  | "pageMarkdown"
  | "editMarkdown"
  | "createPage"
  | "renamePage"
  | "movePage"
  | "trashPage"
  | "restorePage"
  | "uploadFile"
  | "downloadFile"
  | "fileInfo"
>;

/** The settings a sync follows, read as it starts. */
export interface SyncSettings {
  /** The server's address, which the state belongs to. */
  server: string;
  /** The folder Neon's workspaces go in. */
  root: string;
  /** The name of each workspace's attachments folder. */
  attachments: string;
  /** The workspaces to sync. */
  workspaces: string[];
  /** Whether this device syncs with Neon. */
  syncs: boolean;
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export interface EngineOptions {
  /** A client of the server, or null when this device is not connected. */
  api: () => SyncApi | null;
  vault: VaultAdapter;
  links: LinkResolver;
  states: StateStore;
  bases: BaseStore;
  settings: () => SyncSettings;
  lineBreaks: () => LineBreaks;
  /** Connects the root folder, which must be empty the first time; false when it is not. */
  claimRoot: () => Promise<boolean>;
  /** Asks the person to go ahead with a device's first sync. */
  confirmFirstSync: (plan: FirstSyncPlan) => Promise<boolean>;
  onProgress?: (progress: SyncProgress) => void;
  timers: Timers;
  now?: () => number;
  /** A fresh key for a request that must be made once, sent again or not. */
  newRef?: () => string;
  sleep?: (ms: number) => Promise<void>;
  /** How long a deleted note waits for an undo or a recreate before its page is trashed. */
  deleteGrace?: number;
}

/** The ten seconds a live delete waits. */
export const DELETE_GRACE = 10_000;

/** What the person chose for an item of the ask list. */
export type AskChoice = "trash" | "restore" | "unlink" | "keep";

function randomRef(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class SyncEngine {
  readonly own = new OwnOps();
  private state: SyncState | null = null;
  private index = new MemoryIndex();
  private running: Promise<SyncResult> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private readonly timers = new Map<string, number>();
  private readonly now: () => number;
  private readonly newRef: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The server's markdown dialect, as the last sync found it. */
  private dialect: Dialect | null = null;

  constructor(private readonly options: EngineOptions) {
    this.now = options.now ?? Date.now;
    this.newRef = options.newRef ?? randomRef;
    this.sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          options.timers.setTimeout(resolve, ms);
        }));
  }

  /** Reads the state this device saved, once, before the first sync or event. */
  async load(): Promise<void> {
    if (this.state !== null) return;
    const saved = await this.options.states.load();
    const settings = this.options.settings();
    this.state = saved ?? emptyState(settings.server, "", settings.root);
    this.index = new MemoryIndex(this.state.index);
  }

  /** Whether a sync runs now. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** The ask list as it stands. */
  async askList(): Promise<AskItem[]> {
    await this.load();
    return [...this.state!.ask];
  }

  /** Saves the state, one save after another. */
  save(): Promise<void> {
    const state = this.state;
    if (state === null) return Promise.resolve();
    state.index = this.index.snapshot();
    const snapshot = JSON.parse(JSON.stringify(state)) as SyncState;
    this.saving = this.saving.then(
      () => this.options.states.save(snapshot),
      () => this.options.states.save(snapshot),
    );
    return this.saving;
  }

  /** Syncs: both ways, or one. A sync asked for while one runs gets that one's result. */
  sync(mode: SyncMode = "sync"): Promise<SyncResult> {
    if (this.running !== null) return this.running;
    const running = this.runSync(mode).finally(() => {
      this.running = null;
    });
    this.running = running;
    return running;
  }

  private async runSync(mode: SyncMode): Promise<SyncResult> {
    const settings = this.options.settings();
    const result = emptyResult(mode);
    const stop = (message: string): SyncResult => {
      result.ran = false;
      result.errors.push({ message });
      return result;
    };
    if (!settings.syncs)
      return stop("This device does not sync with Neon. Turn syncing on for it first.");
    const api = this.options.api();
    if (api === null) return stop("Connect this device to Neon first.");
    if (settings.workspaces.length === 0) return stop("Choose the workspaces to sync first.");
    await this.load();
    let person: string;
    let dialect: Dialect | null;
    try {
      const whoami = await api.whoami();
      person = whoami.identity.id;
      dialect = dialectOf(whoami.markdown_dialect);
    } catch (error) {
      return stop(`Neon did not answer: ${messageOf(error)}`);
    }
    if (dialect === null) {
      return stop(
        "The server writes a newer kind of markdown than this version of the plugin reads. Update the plugin to sync.",
      );
    }
    this.dialect = dialect;
    let state = this.state!;
    if (
      state.server !== settings.server ||
      state.person !== person ||
      state.root !== settings.root
    ) {
      // Another server, person or folder: this device starts over, its events with it.
      const fresh = emptyState(settings.server, person, settings.root);
      fresh.events = state.server === "" ? state.events : [];
      state = fresh;
      this.state = state;
      this.index = new MemoryIndex();
    }
    if (!(await this.options.claimRoot())) {
      return stop(
        `The folder ${settings.root} is not empty. Neon's pages go in an empty or new folder the first time; choose another.`,
      );
    }
    this.own.clear();
    const run = new Run({
      api,
      vault: this.options.vault,
      resolver: this.options.links,
      bases: this.options.bases,
      settings,
      dialect,
      lineBreaks: this.options.lineBreaks(),
      person,
      state,
      index: this.index,
      own: this.own,
      now: this.now,
      newRef: this.newRef,
      sleep: this.sleep,
      grace: this.options.deleteGrace ?? DELETE_GRACE,
      confirm: this.options.confirmFirstSync,
      progress: this.options.onProgress ?? (() => undefined),
      save: () => this.save(),
    });
    const done = await run.execute(mode);
    await this.save();
    return done;
  }

  /** Whether an event at a path matters to the sync: in the root folder, or a synced file. */
  private concerns(path: string): boolean {
    if (within(path, this.options.settings().root)) return true;
    return this.index.files().some((file) => within(file.path, path));
  }

  /** The vault renamed or moved a file or folder. */
  noteRenamed(from: string, to: string): void {
    if (this.own.isRename(from, to)) return;
    void this.record(() => {
      if (!this.concerns(from) && !this.concerns(to)) return;
      const state = this.state!;
      state.events.push({ kind: "rename", from, to, at: this.now() });
      // A note put back where it was deleted from is no delete.
      this.cancelDelete(to);
    });
  }

  /**
   * The vault deleted a file or folder. A synced note's page goes to the trash at the next sync,
   * once the grace passes with no undo or recreate; a folder's notes each the same.
   */
  noteDeleted(path: string): void {
    if (this.own.isDelete(path)) return;
    void this.record(() => {
      const state = this.state!;
      const notes = this.index
        .pages()
        .filter((record) => record.path === path || within(record.path, path));
      for (const record of notes) {
        state.events.push({ kind: "delete", path: record.path, at: this.now(), confirmed: false });
        this.armDelete(record.path);
      }
    });
  }

  /** The vault made a file: an undo or a recreate of a deleted note cancels its delete. */
  noteCreated(path: string): void {
    if (this.own.isCreate(path)) return;
    void this.record(async () => {
      if (this.cancelDelete(path)) return;
      if (!isNote(path)) return;
      // A note deleted elsewhere and made here with the same text: a move from outside Obsidian.
      const pending = this.state!.events.filter(
        (event) => event.kind === "delete" && !event.confirmed,
      );
      if (pending.length === 0) return;
      const text = await this.options.vault.read(path);
      if (text === null) return;
      const stamp = await sha256(text);
      for (const event of pending) {
        if (event.kind !== "delete") continue;
        if (this.index.pageAt(event.path)?.stamp !== stamp) continue;
        this.cancelDelete(event.path);
        this.state!.events.push({ kind: "rename", from: event.path, to: path, at: this.now() });
        return;
      }
    });
  }

  private async record(change: () => void | Promise<void>): Promise<void> {
    // A device that does not sync keeps no record of the vault's changes.
    if (!this.options.settings().syncs) return;
    await this.load();
    const before = JSON.stringify(this.state!.events);
    await change();
    if (JSON.stringify(this.state!.events) !== before) await this.save();
  }

  private armDelete(path: string): void {
    const previous = this.timers.get(path);
    if (previous !== undefined) this.options.timers.clearTimeout(previous);
    const id = this.options.timers.setTimeout(() => {
      this.timers.delete(path);
      void this.record(() => {
        for (const event of this.state!.events) {
          if (event.kind === "delete" && event.path === path) event.confirmed = true;
        }
      });
    }, this.options.deleteGrace ?? DELETE_GRACE);
    this.timers.set(path, id);
  }

  /** Cancels a delete not yet confirmed; whether there was one. */
  private cancelDelete(path: string): boolean {
    const state = this.state!;
    const before = state.events.length;
    state.events = state.events.filter(
      (event) => !(event.kind === "delete" && event.path === path && !event.confirmed),
    );
    const timer = this.timers.get(path);
    if (timer !== undefined) {
      this.options.timers.clearTimeout(timer);
      this.timers.delete(path);
    }
    return state.events.length !== before;
  }

  /** Stops the timers, as the plugin unloads. A delete not yet confirmed asks at the next sync. */
  stop(): void {
    for (const id of this.timers.values()) this.options.timers.clearTimeout(id);
    this.timers.clear();
  }

  /** Does what the person chose for an item of the ask list. */
  async resolve(item: AskItem, choice: AskChoice): Promise<void> {
    if (this.running !== null) await this.running.catch(() => undefined);
    await this.load();
    const state = this.state!;
    const api = this.options.api();
    const drop = (): void => {
      state.ask = state.ask.filter(
        (entry) => !(entry.kind === item.kind && entry.pageId === item.pageId),
      );
    };
    if (choice === "trash") {
      if (api === null) throw new Error("Connect this device to Neon first.");
      try {
        await api.trashPage(item.pageId);
      } catch (error) {
        // In the trash already, or gone: either way it is not here any more.
        if (!(error instanceof NeonApiError) || (error.status !== 403 && error.status !== 404))
          throw error;
      }
      this.index.removePage(item.pageId);
      await this.options.bases.prune(item.pageId, null);
    } else if (choice === "restore") {
      if (api === null) throw new Error("Connect this device to Neon first.");
      const record = this.index.page(item.pageId);
      if (record !== null) {
        // The note comes back as Neon has the page.
        const dialect = this.dialect ?? dialectOf((await api.whoami()).markdown_dialect);
        if (dialect === null) throw new Error("Update the plugin to read this server's markdown.");
        const page = await api.pageMarkdown(item.pageId);
        const codec = {
          dialect,
          lineBreaks: this.options.lineBreaks(),
          index: this.index,
          resolver: this.options.links,
        };
        const note = pullNote(codec, page.markdown, null, record.path, record.id);
        this.own.create(record.path);
        await this.options.vault.write(record.path, note, null);
        await this.options.bases.put(item.pageId, page.revision, page.markdown);
        await this.options.bases.prune(item.pageId, page.revision);
        this.index.putPage({
          ...record,
          revision: page.revision,
          contentSeq: null,
          stamp: await sha256(note),
          syncedPath: record.path,
        });
        state.events = state.events.filter(
          (event) => !(event.kind === "delete" && event.path === record.path),
        );
      }
    } else if (choice === "unlink") {
      this.index.removePage(item.pageId);
      if (!state.unlinked.includes(item.pageId)) state.unlinked.push(item.pageId);
      await this.options.bases.prune(item.pageId, null);
    }
    drop();
    await this.save();
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
