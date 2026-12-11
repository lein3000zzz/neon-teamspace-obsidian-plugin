/**
 * The state the panel and the status bar show, and the actions they run: a sync, a check of
 * Neon, a look at the vault, an answer to the ask list. One controller serves every panel the
 * workspace opens, and the status bar. Nothing runs on its own: a sync only when the person
 * asks, a check of Neon when they open the panel or ask for one, and a look at the vault, which
 * reads notes and asks Neon nothing, while a panel is open. Nothing here touches Obsidian.
 */

import type { AskChoice, SyncEngine } from "../sync/engine";
import type { SyncMode, SyncProgress, SyncResult } from "../sync/result";
import type { AskItem, StoredConflict } from "../sync/state";
import type { IncomingCheck, LocalChanges } from "../sync/status";
import { resultText } from "../sync/summary";

/** The engine's calls the controller makes: `SyncEngine`'s, or a fake's in the tests. */
export type EngineView = Pick<
  SyncEngine,
  | "lastSync"
  | "blocker"
  | "canConnect"
  | "sync"
  | "localChanges"
  | "check"
  | "conflicts"
  | "dismissConflict"
  | "acceptStale"
  | "askList"
  | "resolve"
>;

export interface PanelState {
  /** What keeps a sync from running, or null. */
  blocker: string | null;
  /** Whether connecting through the browser would let it run. */
  connectable: boolean;
  /** The sync running now. */
  running: { mode: SyncMode; scope: readonly string[] | null } | null;
  progress: SyncProgress | null;
  /** When the last sync of everything ended. */
  lastSync: number | null;
  /** What the last sync from here did, and when it ended. */
  last: { at: number; result: SyncResult } | null;
  /** The vault's changes, as last looked at; null before the first look. */
  local: LocalChanges | null;
  localError: string | null;
  /** Neon's changes, as last checked; null before the first check. */
  incoming: IncomingCheck | null;
  checking: boolean;
  checkError: string | null;
  conflicts: StoredConflict[];
  ask: AskItem[];
  /** The page whose question is being answered. */
  resolving: string | null;
}

/** What changed: the progress alone, which a panel draws quickly, or anything. */
export type Change = "progress" | "all";

export interface ControllerOptions {
  /** Tells the person something, as a notice. */
  notify: (message: string) => void;
  now: () => number;
}

export function initialState(): PanelState {
  return {
    blocker: null,
    connectable: false,
    running: null,
    progress: null,
    lastSync: null,
    last: null,
    local: null,
    localError: null,
    incoming: null,
    checking: false,
    checkError: null,
    conflicts: [],
    ask: [],
    resolving: null,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SyncController {
  state: PanelState = initialState();
  private readonly listeners = new Set<(change: Change) => void>();
  /** The open panels, each with whether it is shown now. */
  private readonly panels = new Set<{ shown: () => boolean }>();
  /** Whether the vault changed while no panel was shown, for a look once one is. */
  private stale = false;
  /** The look at the vault running now, and whether another was asked for meanwhile. */
  private looking: Promise<void> | null = null;
  private lookAgain = false;

  constructor(
    private readonly engine: EngineView,
    private readonly options: ControllerOptions,
  ) {}

  /** Calls `listener` on every change, until the function it gives back is called. */
  subscribe(listener: (change: Change) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * A panel opens: it hears every change, and the vault is looked at while it is open. The
   * function given back closes it.
   */
  attach(listener: (change: Change) => void, shown: () => boolean = () => true): () => void {
    const unsubscribe = this.subscribe(listener);
    const panel = { shown };
    this.panels.add(panel);
    void this.refresh(true);
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      this.panels.delete(panel);
      unsubscribe();
    };
  }

  /** Whether a panel is open, shown or behind another tab. */
  get open(): boolean {
    return this.panels.size > 0;
  }

  /** Whether a panel is shown now. */
  get shown(): boolean {
    return [...this.panels].some((panel) => panel.shown());
  }

  /**
   * The vault changed: whether to look at it, as a panel shows its changes now. With none shown,
   * the look waits for one to be.
   */
  vaultChanged(): boolean {
    if (!this.open) return false;
    if (this.shown) return true;
    this.stale = true;
    return false;
  }

  /** A panel may have come into view: it looks at the vault if it changed meanwhile. */
  revealed(): void {
    if (!this.stale || !this.shown) return;
    this.stale = false;
    void this.look();
  }

  private set(patch: Partial<PanelState>, change: Change = "all"): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener(change);
  }

  /**
   * Reads again what costs nothing to read: the ask list, the conflicts, when the last sync
   * was, and what keeps a sync from running; and, while a panel is open or when `local` says
   * so, the vault's changes.
   */
  async refresh(local = this.open): Promise<void> {
    const [conflicts, ask] = await Promise.all([
      this.engine.conflicts().catch(() => this.state.conflicts),
      this.engine.askList().catch(() => this.state.ask),
    ]);
    this.set({
      conflicts,
      ask,
      blocker: this.engine.blocker(),
      connectable: this.engine.canConnect(),
      lastSync: this.engine.lastSync,
    });
    if (local) await this.look();
  }

  /** Looks at the vault's changes; one look at a time, another after it when asked meanwhile. */
  look(): Promise<void> {
    if (this.looking !== null) {
      this.lookAgain = true;
      return this.looking;
    }
    const run = async (): Promise<void> => {
      do {
        this.lookAgain = false;
        // A sync running changes the vault: the look waits for its end, which looks again.
        if (this.state.running !== null) return;
        try {
          const local = await this.engine.localChanges();
          this.set({ local, localError: null });
        } catch (error) {
          this.set({ localError: messageOf(error) });
        }
      } while (this.lookAgain);
    };
    this.looking = run().finally(() => {
      this.looking = null;
    });
    return this.looking;
  }

  /** The engine tells how far its sync is. */
  progress(progress: SyncProgress): void {
    if (this.state.running === null) return;
    this.set({ progress }, "progress");
  }

  /**
   * Syncs, both ways or one, everything or the notes and folders in `scope`, and tells the
   * person what it did. A sync asked for while one runs waits for that one's end instead.
   */
  async sync(mode: SyncMode, scope: readonly string[] | null = null): Promise<SyncResult | null> {
    if (this.state.running !== null) {
      this.options.notify("A sync is running. Wait for it to end.");
      return null;
    }
    this.set({ running: { mode, scope }, progress: null });
    let result: SyncResult | null = null;
    try {
      result = await this.engine.sync(mode, scope);
      this.options.notify(resultText(result));
    } catch (error) {
      this.options.notify(`Could not sync: ${messageOf(error)}`);
    } finally {
      this.set({
        running: null,
        progress: null,
        ...(result === null ? {} : { last: { at: this.options.now(), result } }),
      });
    }
    await this.refresh();
    // A check shown before the sync is out of date now.
    if (this.state.incoming !== null && this.open && this.state.blocker === null)
      await this.check();
    return result;
  }

  /** Lists Neon's changes since the last pull, without pulling them. */
  async check(): Promise<void> {
    if (this.state.checking) return;
    const blocker = this.engine.blocker();
    if (blocker !== null) {
      this.set({ blocker, checkError: null });
      return;
    }
    this.set({ checking: true, checkError: null });
    try {
      const incoming = await this.engine.check();
      this.set({ incoming, checking: false });
    } catch (error) {
      this.set({ checking: false, checkError: messageOf(error) });
    }
  }

  /** Does what the person chose for an item of the ask list. */
  async resolve(item: AskItem, choice: AskChoice): Promise<void> {
    if (this.state.resolving !== null || this.state.running !== null) return;
    this.set({ resolving: item.pageId });
    try {
      await this.engine.resolve(item, choice);
    } catch (error) {
      this.options.notify(`Could not do that: ${messageOf(error)}`);
    } finally {
      this.set({ resolving: null });
    }
    await this.refresh();
  }

  /** Forgets a conflict the person dealt with. */
  /** Sends the person's version an older-text conflict kept, at the next sync. */
  async acceptStale(id: string): Promise<void> {
    try {
      await this.engine.acceptStale(id);
      this.options.notify("Your version is back in the note. The next sync sends it.");
    } catch (error) {
      this.options.notify(`Could not do that: ${messageOf(error)}`);
    }
    await this.refresh();
  }

  async dismiss(id: string): Promise<void> {
    await this.engine.dismissConflict(id);
    await this.refresh(false);
  }
}
