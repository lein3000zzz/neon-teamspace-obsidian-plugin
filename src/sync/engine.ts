/**
 * The sync engine: it pulls the chosen workspaces' pages into the root folder and pushes the
 * vault's changes back, when the person asks, as `run.ts` sets out: everything, or some notes
 * and folders alone. Between syncs it listens to the vault's events, as the plugin passes them
 * on, and writes them down for the next sync: a rename, a move, a delete, which it trashes in
 * Neon at that sync once a grace has passed with no undo. It also tells, without syncing, what
 * a sync would send and what it would bring, and keeps the conflicts syncs found until the
 * person dismisses them. It touches Obsidian only through the vault adapter and the link
 * resolver.
 */

import type { NeonClient } from "../api/client";
import { NeonApiError } from "../api/errors";
import { DIALECTS, dialectOf, type Dialect, type LineBreaks } from "../codec";
import { sha256 } from "./hash";
import { alike } from "./likeness";
import { MemoryIndex, type BaseStore, type PageRecord } from "./index-store";
import type { LinkResolver } from "./links";
import { OwnOps } from "./own-ops";
import { pullNote } from "./notes";
import { mergeTexts, textChanges } from "./text-diff";
import { isNote, stemOf, within } from "./paths";
import {
  emptyResult,
  type FirstSyncPlan,
  type SyncMode,
  type SyncProgress,
  type SyncResult,
} from "./result";
import { MASS_DELETE, Run, type LookEntry } from "./run";
import {
  emptyState,
  keepConflicts,
  type AskItem,
  type LocalEvent,
  type StateStore,
  type StoredConflict,
  type SyncState,
} from "./state";
import type { IncomingCheck, LocalChanges } from "./status";
import { busy, editorText, type VaultAdapter } from "./vault";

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
  /**
   * The largest attachment this device uploads or downloads, as a phone holds each whole in
   * memory; none when unset.
   */
  maxFileBytes?: number;
  /** Whether a download of unknown size is left out too, as on a phone. */
  strictFileSizes?: boolean;
  /** How this device signs in, for what to say when Neon refuses it. */
  signIn?: "oauth" | "token";
  /** Whether Neon ended this device's OAuth sign-in, which it held. */
  signedOut?: boolean;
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
  /**
   * Settles once the vault may be read: its files listed, and each editor shown holding its
   * note. In Obsidian, once the layout is ready. A sync, a look at the vault and an answer wait
   * for it; nothing does when it is not given.
   */
  vaultReady?: () => Promise<void>;
  /**
   * The mark of the last sync of everything, which every device of the vault shares through
   * its `data.json`: one this device did not leave tells that another synced the vault since.
   */
  mark?: SyncMark;
}

/** The mark a sync of everything leaves where every device of the vault reads it. */
export interface SyncMark {
  read(): string | null;
  write(mark: string): Promise<void>;
}

/** The ten seconds a live delete waits. */
export const DELETE_GRACE = 10_000;

const OLDER_SERVER =
  "This Neon Teamspace server is older than 0.2.3, which syncing needs. Ask its owner to update it.";

const NOT_CONNECTED = "Connect to Neon in Settings → Neon Teamspace.";

const SIGN_IN_ENDED =
  "Neon ended this device's sign-in. Connect again in Settings → Neon Teamspace.";

/** Why Neon did not tell whom the connection acts as, in words, with what to do. */
export function whoamiProblem(error: unknown, settings: SyncSettings): string {
  if (!(error instanceof NeonApiError)) return `Neon refused the sync: ${messageOf(error)}`;
  if (error.status === 0) {
    const reason = error.message.replace(/^Neon did not answer: /, "");
    return `Could not reach ${settings.server} (${reason}). Check the address in Settings → Neon Teamspace, and your network.`;
  }
  if (error.status === 401 || error.code === "signed_out") {
    return settings.signIn === "token"
      ? "Neon refused the API token: it is unknown, revoked or expired. Paste a new one in Settings → Neon Teamspace."
      : SIGN_IN_ENDED;
  }
  return `Neon refused the sync: ${error.message}`;
}

/** A sync, or an answer, cut short as the plugin unloaded. */
export class SyncStopped extends Error {
  constructor() {
    super("The plugin stopped during the sync. Sync again once it is back.");
    this.name = "SyncStopped";
  }
}

/** The vault's methods that change it, or an open note. */
const VAULT_CHANGES: ReadonlyArray<keyof VaultAdapter> = [
  "write",
  "writeBinary",
  "createFolder",
  "rename",
  "trash",
  "openNote",
  "relink",
];

/** How many deleted notes a note made is weighed against, to tell one edited and moved. */
const ALIKE_AT_MOST = 20;

/** How often a burst of vault events is saved while it lasts. */
const EVENT_SAVE_DELAY = 1_000;

/** What tells a list of events changed: their number, those confirmed, many or a folder's, and the last. */
function eventsMark(events: readonly LocalEvent[]): string {
  let confirmed = 0;
  let many = 0;
  let folder = 0;
  for (const event of events) {
    if (event.kind !== "delete") continue;
    if (event.confirmed) confirmed += 1;
    if (event.many === true) many += 1;
    if (event.folder === true) folder += 1;
  }
  const last = events[events.length - 1];
  const tail =
    last === undefined ? "" : last.kind === "rename" ? `${last.from}>${last.to}` : last.path;
  return `${events.length} ${confirmed} ${many} ${folder} ${last?.at ?? 0} ${tail}`;
}

/** Where each synced note is now: its path by page id, and its page by path. */
interface CurrentPaths {
  byId: Map<string, string>;
  byPath: Map<string, string>;
  /** The pages whose notes last synced with a text, by its stamp. */
  byStamp: Map<string, string[]>;
}

/** The minute in which more than `MASS_DELETE` deletes ask first. */
const MASS_WINDOW = 60_000;

const NEWER_DIALECT =
  "The server writes a newer kind of markdown than this version of the plugin reads. Update the plugin to sync.";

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
  /** What the last look at the vault found of each note, to read again only what changed. */
  private readonly looks = new Map<string, LookEntry>();
  /** Where each synced note is now, kept up as events come; null to work it out again. */
  private paths: CurrentPaths | null = null;
  /** The save armed for the events written down, which a burst of them shares. */
  private eventSave: number | null = null;
  /** Whether events came since the last save of them. */
  private eventsWaiting = false;
  /** Whether the plugin unloaded: nothing runs or is written from then on. */
  private stopped = false;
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
    this.paths = null;
  }

  /** Whether a sync runs now. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** Waits until the vault may be read, as `vaultReady` tells. */
  private async vaultReady(): Promise<void> {
    await this.options.vaultReady?.();
  }

  /** When the last sync of everything ended, or null before the first, as far as loaded. */
  get lastSync(): number | null {
    return this.state?.lastSync ?? null;
  }

  /** What keeps a sync from running now, in words, or null when nothing does. */
  blocker(): string | null {
    const settings = this.options.settings();
    if (!settings.syncs)
      return "To sync from this device, turn on 'This device syncs with Neon' in Settings → Neon Teamspace.";
    if (this.options.api() === null) {
      if (settings.signedOut === true) return SIGN_IN_ENDED;
      return settings.signIn === "token"
        ? "Paste an API token in Settings → Neon Teamspace to connect to Neon."
        : NOT_CONNECTED;
    }
    if (settings.workspaces.length === 0)
      return "Choose the workspaces to sync in Settings → Neon Teamspace.";
    return null;
  }

  /** Whether connecting through the browser is what keeps a sync from running. */
  canConnect(): boolean {
    const settings = this.options.settings();
    return settings.syncs && this.options.api() === null && settings.signIn !== "token";
  }

  /** The workspaces this device synced, with their names as it last listed them. */
  async knownWorkspaces(): Promise<Array<{ id: string; name: string }>> {
    await this.load();
    return this.state!.workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name }));
  }

  /** The ask list as it stands. */
  async askList(): Promise<AskItem[]> {
    await this.load();
    return [...this.state!.ask];
  }

  /** Saves the state, one save after another. */
  save(): Promise<void> {
    const state = this.state;
    // Once stopped, another instance may own the state: this one writes it no more.
    if (state === null || this.stopped) return Promise.resolve();
    state.index = this.index.snapshot();
    const snapshot = JSON.parse(JSON.stringify(state)) as SyncState;
    this.saving = this.saving.then(
      () => this.options.states.save(snapshot),
      () => this.options.states.save(snapshot),
    );
    return this.saving;
  }

  /**
   * Syncs: both ways, or one; everything, or the notes and folders in `scope` alone. A sync
   * asked for while one runs gets that one's result.
   */
  sync(mode: SyncMode = "sync", scope: readonly string[] | null = null): Promise<SyncResult> {
    if (this.running !== null) return this.running;
    // A sync moves notes and takes the events in: where each note is, is worked out again.
    this.paths = null;
    const running = this.runSync(mode, scope).finally(() => {
      this.running = null;
      this.paths = null;
      this.own.endRun();
    });
    this.running = running;
    return running;
  }

  private async runSync(mode: SyncMode, chosen: readonly string[] | null): Promise<SyncResult> {
    this.flushEvents();
    const settings = this.options.settings();
    const result = emptyResult(mode);
    const stop = (message: string): SyncResult => {
      result.ran = false;
      result.errors.push({ message });
      return result;
    };
    const blocked = this.blocker();
    if (blocked !== null) return stop(blocked);
    // As Obsidian starts, its editors are empty a moment before they show their notes.
    await this.vaultReady();
    if (this.stopped) return stop(new SyncStopped().message);
    const api = this.options.api()!;
    // The root folder, or a folder holding it, is everything.
    const scope =
      chosen === null || chosen.some((path) => within(settings.root, path))
        ? null
        : chosen.filter((path) => within(path, settings.root));
    if (scope !== null && scope.length === 0)
      return stop(`Choose notes or folders in ${settings.root} to sync.`);
    await this.load();
    let person: string;
    let dialect: Dialect;
    try {
      ({ person, dialect } = await this.whoami(api));
    } catch (error) {
      return stop(messageOf(error));
    }
    this.dialect = dialect;
    let state = this.state!;
    // Another device synced the vault since this one last did, through a tool that carries the
    // vault: what this device knows of the notes is out of date, and it takes the folder in
    // afresh, as a device's first sync does, sending nothing until then.
    const shared = this.options.mark?.read() ?? null;
    const another = state.lastSync !== null && shared !== null && shared !== state.mark;
    if (
      another ||
      state.server !== settings.server ||
      state.person !== person ||
      state.root !== settings.root
    ) {
      // Another server, person, folder or device: this device starts over, its events with it.
      const fresh = emptyState(settings.server, person, settings.root);
      fresh.events = state.server === "" ? state.events : [];
      state = fresh;
      this.state = state;
      this.index = new MemoryIndex();
      this.paths = null;
    }
    if (scope !== null && state.lastSync === null)
      return stop("Sync everything once before syncing some notes alone.");
    // A device's first sync takes Neon's pages in, which a push never does.
    if (mode === "push" && state.lastSync === null)
      return stop("Sync or pull once before pushing: the first sync brings Neon's pages in.");
    if (!(await this.options.claimRoot())) {
      return stop(
        `The folder ${settings.root} is not empty. Neon's pages go in an empty or new folder the first time; choose another.`,
      );
    }
    this.own.clear();
    const run = new Run({
      api: this.guarded(api),
      vault: this.guarded(this.options.vault, VAULT_CHANGES),
      resolver: this.options.links,
      bases: this.guarded(this.options.bases, ["put", "prune"]),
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
      scope,
    });
    let done: SyncResult;
    try {
      done = await run.execute(mode);
    } catch (error) {
      if (error instanceof SyncStopped) return stop(error.message);
      throw error;
    }
    if (this.stopped) return stop(new SyncStopped().message);
    // The notes are as this sync left them: the next look reads them again.
    this.looks.clear();
    state.dialect = dialect;
    state.conflicts = keepConflicts(state.conflicts, done.conflicts, this.now());
    // A sync of everything leaves its mark, for another device to tell it synced since.
    const marked = scope === null && done.ran && state.lastSync !== null && this.options.mark;
    if (marked) state.mark = randomRef();
    await this.save();
    if (marked && state.mark !== undefined) await this.options.mark!.write(state.mark);
    return done;
  }

  /**
   * Whom the connection acts as, and the markdown its server writes; a sync or a check stops
   * with the reason, in words, when Neon cannot be reached, ended the sign-in, refused the
   * token, or does not answer as Neon does.
   */
  private async whoami(api: SyncApi): Promise<{ person: string; dialect: Dialect }> {
    const settings = this.options.settings();
    let whoami: Awaited<ReturnType<SyncApi["whoami"]>> | null;
    try {
      whoami = await api.whoami();
    } catch (error) {
      throw new Error(whoamiProblem(error, settings), { cause: error });
    }
    if (typeof whoami?.identity?.id !== "string")
      throw new Error(`${settings.server} does not answer as a Neon Teamspace server.`);
    // Neon tells its markdown from 0.2.3, which brought the routes a sync needs.
    if (whoami.markdown_dialect === undefined) throw new Error(OLDER_SERVER);
    const dialect = dialectOf(whoami.markdown_dialect);
    if (dialect === null) throw new Error(NEWER_DIALECT);
    return { person: whoami.identity.id, dialect };
  }

  /** A run over copies of the state and the index, to look with: it changes neither. */
  private lookingRun(api: SyncApi, dialect: Dialect, state: SyncState): Run {
    const copy = JSON.parse(JSON.stringify(state)) as SyncState;
    return new Run({
      api,
      vault: this.options.vault,
      resolver: this.options.links,
      bases: this.options.bases,
      settings: this.options.settings(),
      dialect,
      lineBreaks: this.options.lineBreaks(),
      person: copy.person,
      state: copy,
      index: new MemoryIndex(state === this.state ? this.index.snapshot() : null),
      own: new OwnOps(),
      now: this.now,
      newRef: this.newRef,
      sleep: this.sleep,
      grace: this.options.deleteGrace ?? DELETE_GRACE,
      confirm: () => Promise.resolve(false),
      progress: () => undefined,
      save: () => Promise.resolve(),
      scope: null,
      looks: this.looks,
    });
  }

  /** Whether the state is the one for the settings: this server, and this root folder. */
  private stateFits(state: SyncState): boolean {
    const settings = this.options.settings();
    return state.server === settings.server && state.root === settings.root;
  }

  /**
   * The vault's changes since the last sync, as the next would find them: notes changed,
   * created, renamed, moved, deleted or gone. Nothing is written, and Neon is not asked.
   */
  async localChanges(): Promise<LocalChanges> {
    await this.load();
    await this.vaultReady();
    const state = this.state!;
    if (!this.options.settings().syncs || state.lastSync === null || !this.stateFits(state))
      return { fresh: true, changes: [] };
    const dialect =
      this.dialect ??
      (state.dialect === undefined ? null : dialectOf(state.dialect)) ??
      DIALECTS[DIALECTS.length - 1]!;
    const run = this.lookingRun(OFFLINE, dialect, state);
    return { fresh: false, changes: await run.preview() };
  }

  /**
   * Neon's changes since this device last pulled: pages made, changed, renamed, moved, trashed
   * or out of reach, from a listing of each workspace. Nothing is pulled, and nothing written.
   */
  async check(): Promise<IncomingCheck> {
    const blocked = this.blocker();
    if (blocked !== null) throw new Error(blocked);
    await this.load();
    const api = this.options.api()!;
    const { person, dialect } = await this.whoami(api);
    const settings = this.options.settings();
    const state =
      this.stateFits(this.state!) && this.state!.person === person
        ? this.state!
        : emptyState(settings.server, person, settings.root);
    const found = await this.lookingRun(api, dialect, state).incoming();
    return { at: this.now(), ...found };
  }

  /**
   * The conflicts kept, each with its note's path as it is now. Those whose copy the person
   * deleted are settled, and go. The copies are looked for once the vault is ready: as Obsidian
   * starts, it lists no file yet, and every copy would seem deleted.
   */
  async conflicts(): Promise<StoredConflict[]> {
    await this.load();
    await this.vaultReady();
    const state = this.state!;
    const kept: StoredConflict[] = [];
    const settled = new Set<string>();
    for (const conflict of [...state.conflicts]) {
      if (
        conflict.kind === "copy" &&
        conflict.copy !== undefined &&
        !(await this.options.vault.exists(conflict.copy))
      ) {
        settled.add(conflict.id);
        continue;
      }
      kept.push({ ...conflict, path: this.index.page(conflict.pageId)?.path ?? conflict.path });
    }
    if (settled.size > 0) {
      // Those alone: a sync may have kept others meanwhile.
      state.conflicts = state.conflicts.filter((conflict) => !settled.has(conflict.id));
      await this.save();
    }
    return kept;
  }

  /** Forgets a conflict the person dealt with. */
  async dismissConflict(id: string): Promise<void> {
    await this.load();
    const state = this.state!;
    state.conflicts = state.conflicts.filter((conflict) => conflict.id !== id);
    await this.save();
  }

  /**
   * Sends the person's version kept by a "stale" conflict after all: it is no older copy, but a
   * text they meant. The copy's text goes back into the note, which the next sync merges as any
   * change, and the conflict is settled. The note must still hold what the sync left in it.
   */
  async acceptStale(id: string): Promise<void> {
    if (this.stopped) throw new SyncStopped();
    if (this.running !== null) await this.running.catch(() => undefined);
    await this.load();
    await this.vaultReady();
    if (this.stopped) throw new SyncStopped();
    const state = this.state!;
    const conflict = state.conflicts.find((entry) => entry.id === id);
    if (conflict?.kind !== "copy" || conflict.reason !== "stale" || conflict.copy === undefined)
      throw new Error("Only a copy kept as an older text can be sent.");
    const record = this.index.page(conflict.pageId);
    if (record === null) throw new Error("The note no longer syncs.");
    const { vault } = this.options;
    const text = await vault.read(conflict.copy);
    if (text === null) throw new Error(`Your version is gone from ${conflict.copy}.`);
    const open = vault.openNote(record.path);
    // What goes into a note as Obsidian writes it may never reach the file.
    const saving = new Error(`${record.path} is being saved. Try again in a moment.`);
    if (busy(vault, record.path, open)) throw saving;
    const typed = open === null ? null : await editorText(vault, record.path, open);
    if (open !== null && typed === null)
      throw new Error(`${record.path} is still loading in its editor. Try again in a moment.`);
    const current = typed ?? (await vault.read(record.path));
    const changed = new Error(`${record.path} changed since. Put your version in by hand.`);
    if (current === null) throw changed;
    // The person's version, over the note as the sync wrote it then: what Neon brought, or the
    // person typed, since stays. A conflict kept without that text is sent only over it.
    let next: string | null = text;
    if (conflict.written === undefined) {
      if ((await sha256(current)) !== record.stamp) throw changed;
    } else if (current !== conflict.written) next = mergeTexts(conflict.written, text, current);
    if (next === null) throw changed;
    // It is the person's text from now on, which a sync sends.
    const stamp = await sha256(next);
    // Typed in since it was read: nothing is changed.
    if (open !== null && open.text() !== current) throw changed;
    if (busy(vault, record.path, open)) throw saving;
    this.index.putPage({
      ...record,
      previousStamps: record.previousStamps.filter((entry) => !stamp.startsWith(entry)),
    });
    if (open !== null) {
      if (!open.apply(textChanges(current, next))) throw changed;
    } else if (!(await vault.write(record.path, next, current))) throw changed;
    state.conflicts = state.conflicts.filter((entry) => entry.id !== id);
    this.paths = null;
    await this.save();
  }

  /**
   * Whether a note moved out of the root folder moved since it was asked about: a rename the
   * vault told of, not yet synced, or the note back where it synced, with the text it had.
   */
  private async movedSince(item: Extract<AskItem, { kind: "moved-out" }>): Promise<boolean> {
    const state = this.state!;
    if (state.events.some((event) => event.kind === "rename" && within(item.path, event.from)))
      return true;
    const entry = state.detached.find((other) => other.record.id === item.pageId);
    if (entry === undefined || (await this.options.vault.exists(item.path))) return false;
    const text = await this.options.vault.read(entry.record.path);
    return text !== null && (await sha256(text)) === entry.record.stamp;
  }

  /** The address of a workspace's page in Neon's web app, at a thread or block when given. */
  pageUrl(
    workspaceId: string | null,
    pageId: string,
    at: { thread?: string | null; block?: string | null } = {},
  ): string | null {
    const settings = this.options.settings();
    const workspaces = this.state?.workspaces ?? [];
    const id = workspaceId ?? this.index.page(pageId)?.workspaceId;
    const workspace =
      id === undefined
        ? workspaces.find((entry) => entry.pages[pageId] !== undefined)
        : workspaces.find((entry) => entry.id === id);
    if (workspace?.slug === undefined || settings.server === "") return null;
    const url = `${settings.server}/w/${encodeURIComponent(workspace.slug)}/p/${encodeURIComponent(pageId)}`;
    if (at.thread) return `${url}?comment=${encodeURIComponent(at.thread)}`;
    if (at.block) return `${url}?block=${encodeURIComponent(at.block)}`;
    return url;
  }

  /**
   * Whether an event at a path matters to the sync: in the root folder, a synced file, a file
   * an upload not yet answered sends, or a note moved out of the root folder.
   */
  private concerns(path: string): boolean {
    if (within(path, this.options.settings().root)) return true;
    const state = this.state;
    if (state?.inflight.some((entry) => within(entry.path, path))) return true;
    // A note moved out of the root folder, now or before, is followed wherever it goes.
    if (state?.detached.some((entry) => within(entry.path, path))) return true;
    if (state?.events.some((event) => event.kind === "rename" && within(event.to, path)))
      return true;
    return this.index.hasFileWithin(path);
  }

  /**
   * Where each synced note is now, by page id and by path: the index's paths, with the renames
   * and deletes written down since the last sync applied in order. A deleted note has none.
   * Worked out once, then kept up event by event: a folder moved tells of each of its files,
   * and each event must cost little.
   */
  private currentPaths(): CurrentPaths {
    if (this.paths !== null) return this.paths;
    const paths: CurrentPaths = { byId: new Map(), byPath: new Map(), byStamp: new Map() };
    for (const record of this.index.pages()) {
      paths.byId.set(record.id, record.path);
      paths.byStamp.set(record.stamp, [...(paths.byStamp.get(record.stamp) ?? []), record.id]);
    }
    for (const event of this.state!.events) {
      if (event.kind === "rename") {
        for (const [id, path] of paths.byId)
          if (within(path, event.from))
            paths.byId.set(id, `${event.to}${path.slice(event.from.length)}`);
      } else if (event.pageId !== undefined) paths.byId.delete(event.pageId);
    }
    for (const [id, path] of paths.byId) paths.byPath.set(path, id);
    this.paths = paths;
    return paths;
  }

  /** The synced notes a rename moves, followed in the paths kept. */
  private followRename(from: string, to: string): boolean {
    const paths = this.currentPaths();
    const moves: Array<[string, string, string]> = [];
    const exact = paths.byPath.get(from);
    if (exact !== undefined) moves.push([exact, from, to]);
    else {
      const prefix = `${from}/`;
      for (const [id, path] of paths.byId)
        if (path.startsWith(prefix)) moves.push([id, path, `${to}${path.slice(from.length)}`]);
    }
    for (const [, path] of moves) paths.byPath.delete(path);
    for (const [id, , moved] of moves) {
      paths.byId.set(id, moved);
      paths.byPath.set(moved, id);
    }
    return moves.length > 0;
  }

  /** A synced note deleted, gone from the paths kept. */
  private forgetPath(pageId: string): void {
    const paths = this.currentPaths();
    const path = paths.byId.get(pageId);
    if (path === undefined) return;
    paths.byId.delete(pageId);
    if (paths.byPath.get(path) === pageId) paths.byPath.delete(path);
  }

  /** The vault renamed or moved a file or folder. */
  noteRenamed(from: string, to: string): void {
    if (this.own.isRename(from, to)) return;
    void this.record(async () => {
      if (!this.concerns(from) && !this.concerns(to)) return;
      const state = this.state!;
      // A synced note renamed onto a deleted note's path is that note's page, not the deleted
      // one's, whose delete stands.
      const synced = this.followRename(from, to);
      state.events.push({ kind: "rename", from, to, at: this.now() });
      if (synced) return;
      // The deleted note itself put back where it was deleted from is no delete.
      const text = await this.options.vault.read(to);
      if (text === null) return;
      const stamp = await sha256(text);
      this.cancelDelete((event) => event.path === to && this.deletedRecord(event)?.stamp === stamp);
    });
  }

  /** The record of the note a delete event is of. */
  private deletedRecord(event: Extract<LocalEvent, { kind: "delete" }>): PageRecord | null {
    return event.pageId !== undefined
      ? this.index.page(event.pageId)
      : this.index.pageAt(event.path);
  }

  /**
   * The vault deleted a file or folder. A synced note's page goes to the trash at the next sync,
   * once the grace passes with no undo or recreate; a folder's notes each the same.
   */
  noteDeleted(path: string): void {
    if (this.own.isDelete(path)) return;
    void this.record(() => {
      const state = this.state!;
      const now = this.now();
      const paths = this.currentPaths();
      const exact = paths.byPath.get(path);
      const deleted =
        exact !== undefined
          ? [[exact, path] as const]
          : [...paths.byId].filter(([, current]) => within(current, path));
      // A folder deleted: its notes' deletes, told of before it or after it, ask first.
      const folder = exact === undefined && !isNote(path);
      for (const [pageId, current] of deleted) {
        state.events.push({
          kind: "delete",
          path: current,
          pageId,
          at: now,
          confirmed: false,
          ...(folder ? { folder: true } : {}),
        });
        this.forgetPath(pageId);
        this.armDelete(pageId);
      }
      // A note whose page a create sent without an answer may have made: that page goes too.
      const creates = state.inflight.filter(
        (entry) =>
          entry.kind === "create" &&
          within(entry.path, path) &&
          !state.events.some((event) => event.kind === "delete" && event.path === entry.path),
      );
      for (const entry of creates) {
        state.events.push({
          kind: "delete",
          path: entry.path,
          at: now,
          confirmed: false,
          create: true,
          ...(folder ? { folder: true } : {}),
        });
        this.armDelete(entry.path);
      }
      if (folder) {
        for (const event of state.events)
          if (event.kind === "delete" && within(event.path, path) && now - event.at < MASS_WINDOW)
            event.folder = true;
      }
      // More than three within a minute, kept across a restart: the sync asks about each first.
      state.recentDeletes = [
        ...(state.recentDeletes ?? []).filter((at) => now - at < MASS_WINDOW),
        ...[...deleted, ...creates].map(() => now),
      ];
      if (state.recentDeletes.length > MASS_DELETE) {
        for (const event of state.events)
          if (event.kind === "delete" && now - event.at < MASS_WINDOW) event.many = true;
      }
    });
  }

  /**
   * The vault made a file. A synced note deleted, or gone from where it was, with the same text,
   * or one deleted moments ago that this reads as edited, moved here from outside Obsidian,
   * which tells of a delete and a create: the page follows the note. Else a note made where one
   * was deleted moments ago is that note put back, edited or not, and its delete is cancelled.
   */
  noteCreated(path: string): void {
    if (this.own.isCreate(path)) return;
    void this.record(async () => {
      const state = this.state!;
      const pendingNow = (): Array<Extract<LocalEvent, { kind: "delete" }>> =>
        state.events.filter(
          (event): event is Extract<LocalEvent, { kind: "delete" }> =>
            event.kind === "delete" && !event.confirmed,
        );
      const putBack = (): void => {
        this.cancelDelete((event) => event.path === path);
      };
      if (!isNote(path)) return putBack();
      if (pendingNow().length === 0 && !within(path, this.options.settings().root)) return;
      const text = await this.options.vault.read(path);
      if (text === null) return putBack();
      const stamp = await sha256(text);
      // As they are now: the delete of a move's other half may have come meanwhile.
      const pending = pendingNow();
      const here = pending.filter((event) => event.path === path);
      const empty = text.trim() === "";
      const moveFrom = (from: string, event?: Extract<LocalEvent, { kind: "delete" }>): void => {
        if (event !== undefined) this.cancelDelete((other) => other === event);
        state.events.push({ kind: "rename", from, to: path, at: this.now() });
        this.paths = null;
      };
      // Another note with this very text: an empty one only by its name.
      const others = pending.filter((event) => event.path !== path);
      const same = new Map<string, Extract<LocalEvent, { kind: "delete" }> | undefined>();
      for (const event of others)
        if (this.deletedRecord(event)?.stamp === stamp) same.set(event.path, event);
      for (const from of await this.goneWith(stamp, path))
        if (!same.has(from)) same.set(from, undefined);
      const exact = [...same].filter(([from]) => !empty || stemOf(from) === stemOf(path));
      if (exact.length === 1) return moveFrom(exact[0]![0], exact[0]![1]);
      // Another deleted note, edited: one alone alike, a few at most weighed.
      const alikeOthers: Array<Extract<LocalEvent, { kind: "delete" }>> = [];
      if (!empty && exact.length === 0 && others.length <= ALIKE_AT_MOST) {
        for (const event of others)
          if (await this.alikeDeleted(event, text)) alikeOthers.push(event);
      }
      if (here.length > 0) {
        const own = this.deletedRecord(here[0]!);
        if (
          alikeOthers.length !== 1 ||
          own?.stamp === stamp ||
          (await this.alikeDeleted(here[0]!, text))
        )
          return putBack();
      }
      if (alikeOthers.length === 1) moveFrom(alikeOthers[0]!.path, alikeOthers[0]);
    });
  }

  /**
   * The synced notes, by where they are now, with the text `stamp` names whose file is gone
   * though no delete was told of yet: the vault tells of a move from outside Obsidian as a
   * create and a delete, in either order.
   */
  private async goneWith(stamp: string, path: string): Promise<string[]> {
    const paths = this.currentPaths();
    const found: string[] = [];
    for (const id of paths.byStamp.get(stamp) ?? []) {
      const current = paths.byId.get(id);
      if (current === undefined || current === path) continue;
      if (!(await this.options.vault.exists(current))) found.push(current);
    }
    return found;
  }

  /** Whether a text reads as the deleted note's, as its base has it, edited. */
  private async alikeDeleted(
    event: Extract<LocalEvent, { kind: "delete" }>,
    text: string,
  ): Promise<boolean> {
    if (event.create === true) {
      // A note whose create waits for an answer: what the create sent.
      const request = this.state!.inflight.find(
        (entry) => entry.kind === "create" && entry.path === event.path,
      );
      return (
        request?.kind === "create" &&
        request.markdown.trim() !== "" &&
        alike(request.markdown, text)
      );
    }
    const record = this.deletedRecord(event);
    if (record === null) return false;
    const base = await this.options.bases.get(record.id, record.revision).catch(() => null);
    return base !== null && alike(base, text);
  }

  private async record(change: () => void | Promise<void>): Promise<void> {
    // A device that does not sync keeps no record of the vault's changes.
    if (!this.options.settings().syncs) return;
    await this.load();
    const before = eventsMark(this.state!.events);
    await change();
    // A folder moved tells of each file in it: the events are saved once they stop coming.
    if (eventsMark(this.state!.events) !== before) this.saveSoon();
  }

  /**
   * Saves the events written down: the first of a burst at once, as the app may quit a moment
   * later, and the rest once a second while they come, as a folder moved tells of each file.
   */
  private saveSoon(): void {
    if (this.eventSave !== null) {
      this.eventsWaiting = true;
      return;
    }
    void this.save();
    this.armEventSave();
  }

  private armEventSave(): void {
    this.eventsWaiting = false;
    this.eventSave = this.options.timers.setTimeout(() => {
      this.eventSave = null;
      if (!this.eventsWaiting) return;
      void this.save();
      this.armEventSave();
    }, EVENT_SAVE_DELAY);
  }

  /** Saves the events waiting to be saved now. */
  private flushEvents(): void {
    if (this.eventSave === null) return;
    this.options.timers.clearTimeout(this.eventSave);
    this.eventSave = null;
    if (this.eventsWaiting) void this.save();
    this.eventsWaiting = false;
  }

  /** Confirms the deletes of a page's note, or of a create's, once the grace passes. */
  private armDelete(key: string): void {
    const previous = this.timers.get(key);
    if (previous !== undefined) this.options.timers.clearTimeout(previous);
    const id = this.options.timers.setTimeout(() => {
      this.timers.delete(key);
      void this.record(() => {
        for (const event of this.state!.events) {
          if (event.kind === "delete" && (event.pageId ?? event.path) === key)
            event.confirmed = true;
        }
      });
    }, this.options.deleteGrace ?? DELETE_GRACE);
    this.timers.set(key, id);
  }

  /** Cancels the deletes not yet confirmed that `match` picks; whether there was one. */
  private cancelDelete(
    match: (event: Extract<LocalEvent, { kind: "delete" }>) => boolean,
  ): boolean {
    const state = this.state!;
    const cancelled = state.events.filter(
      (event): event is Extract<LocalEvent, { kind: "delete" }> =>
        event.kind === "delete" && !event.confirmed && match(event),
    );
    if (cancelled.length === 0) return false;
    state.events = state.events.filter((event) => !cancelled.includes(event as never));
    this.paths = null;
    for (const event of cancelled) {
      const key = event.pageId ?? event.path;
      const timer = this.timers.get(key);
      if (timer !== undefined) {
        this.options.timers.clearTimeout(timer);
        this.timers.delete(key);
      }
    }
    return true;
  }

  /** Stops the timers, as the plugin unloads. A delete not yet confirmed asks at the next sync. */
  stop(): void {
    // Events waiting to be saved are, but never the middle of a sync.
    if (this.running === null) this.flushEvents();
    else if (this.eventSave !== null) this.options.timers.clearTimeout(this.eventSave);
    this.eventSave = null;
    this.stopped = true;
    for (const id of this.timers.values()) this.options.timers.clearTimeout(id);
    this.timers.clear();
  }

  /**
   * The object with the methods `changes` names, every method when none are named, refusing to
   * run once the engine stopped: a sync running as the plugin unloads changes nothing after.
   */
  private guarded<T extends object>(target: T, changes?: ReadonlyArray<keyof T>): T {
    return new Proxy(target, {
      get: (object, key, receiver) => {
        const value: unknown = Reflect.get(object, key, receiver);
        if (typeof value !== "function") return value;
        const method = value as (...args: unknown[]) => unknown;
        if (changes !== undefined && !changes.includes(key as keyof T)) return method.bind(object);
        return (...args: unknown[]) => {
          if (this.stopped) throw new SyncStopped();
          return method.apply(object, args);
        };
      },
    });
  }

  /** Does what the person chose for an item of the ask list. */
  async resolve(item: AskItem, choice: AskChoice): Promise<void> {
    if (this.stopped) throw new SyncStopped();
    if (this.running !== null) await this.running.catch(() => undefined);
    await this.load();
    await this.vaultReady();
    if (this.stopped) throw new SyncStopped();
    const state = this.state!;
    const api = this.options.api();
    const drop = (): void => {
      state.ask = state.ask.filter(
        (entry) => !(entry.kind === item.kind && entry.pageId === item.pageId),
      );
    };
    if (item.kind === "unmatched") {
      // Make a page of it, at the next sync, or leave it out of Neon.
      if (choice === "restore")
        state.unmatched = state.unmatched.filter((path) => path !== item.path);
      drop();
      await this.save();
      return;
    }
    if (item.kind === "moved-out" && (await this.movedSince(item))) {
      // Moved back in, or on: the next sync settles the question, or asks it where the note is.
      throw new Error(
        `${item.title === "" ? "The note" : item.title} moved since this question was asked. Sync, and it is settled or asked again.`,
      );
    }
    if (item.kind !== "moved-out") {
      // The question is about a note that is gone. Once it is back, or its page went another way
      // since, the question is settled, and the next sync takes the note as it finds it: neither
      // the index, the bases nor Neon change here.
      const record = this.index.page(item.pageId);
      if (
        record === null ||
        record.path !== item.path ||
        (await this.options.vault.exists(item.path))
      ) {
        drop();
        await this.save();
        return;
      }
    }
    // The bases to drop, once the state saved names what replaced them.
    let prune: string | null | undefined;
    if (choice === "trash") {
      if (api === null) throw new Error(NOT_CONNECTED);
      try {
        await api.trashPage(item.pageId);
      } catch (error) {
        // In the trash already, or gone: either way it is not here any more.
        if (!(error instanceof NeonApiError) || (error.status !== 403 && error.status !== 404))
          throw error;
      }
      this.index.removePage(item.pageId);
      prune = null;
    } else if (choice === "restore" && item.kind === "moved-out") {
      // It syncs again: the next sync brings the page back into the root folder, and the note
      // moved out stays the person's.
      state.unlinked = state.unlinked.filter((id) => id !== item.pageId);
    } else if (choice === "restore") {
      if (api === null) throw new Error(NOT_CONNECTED);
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
        // Only where no note is: a note there is the person's, which the next sync merges.
        if (!(await this.options.vault.write(record.path, note, null)))
          throw new Error(`A note is at ${record.path}; sync to settle it.`);
        await this.options.bases.put(item.pageId, page.revision, page.markdown);
        prune = page.revision;
        this.index.putPage({
          ...record,
          revision: page.revision,
          contentSeq: null,
          stamp: await sha256(note),
          syncedAt: this.now(),
          syncedPath: record.path,
        });
        state.events = state.events.filter(
          (event) =>
            !(
              event.kind === "delete" &&
              (event.pageId === undefined ? event.path === record.path : event.pageId === record.id)
            ),
        );
      }
    } else if (choice === "unlink") {
      this.index.removePage(item.pageId);
      if (!state.unlinked.includes(item.pageId)) state.unlinked.push(item.pageId);
      prune = null;
    }
    if (item.kind === "moved-out") {
      // Answered: the note moved out is the person's from now on.
      state.detached = state.detached.filter((entry) => entry.record.id !== item.pageId);
      prune = null;
    }
    this.paths = null;
    drop();
    await this.save();
    if (prune !== undefined) await this.options.bases.prune(item.pageId, prune);
  }
}

/** A Neon that answers nothing, for looking at the vault alone. */
const OFFLINE = new Proxy(
  {},
  {
    get: () => () => Promise.reject(new Error("Looking at the vault asks Neon nothing.")),
  },
) as SyncApi;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
