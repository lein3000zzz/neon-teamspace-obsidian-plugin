import { TFile, type EventRef, type Vault } from "obsidian";

/**
 * How long to wait for the vault's adapter to have nothing left to do, before looking again:
 * as long as Obsidian lets one read or write of a file take.
 */
const PATIENCE = 60_000;

/** How long a sync waits for it, to tell why a note it left alone waits. */
const GLANCE = 2_000;

/**
 * How long a sync waits for it before it writes into a note's file; and, once that was not
 * enough, until it is seen with nothing to do again.
 */
const SETTLE = 10_000;
const MOMENT = 50;

/** The window's timers, which the tests replace. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** A file's mark, outside Obsidian's API: true or false up to 1.12, a count from 1.13. */
function markOf(file: TFile): unknown {
  return (file as unknown as { saving?: unknown }).saving;
}

/** Where, on Obsidian's window, the plugin keeps the files whose mark it judged stale. */
const KEPT = Symbol.for("neon-teamspace.stale-saving-marks");

/**
 * The files whose mark the plugin judged stale since Obsidian started, kept for the plugin's next
 * start, as when it is turned off and on, or updated. A stale mark stays set until Obsidian
 * restarts, and the plugin cannot judge it again: it judges only what it sees happen. Obsidian
 * makes its files anew as it starts, and these go with the old ones.
 */
function keptStale(): WeakSet<TFile> {
  const kept = window as unknown as { [KEPT]?: WeakSet<TFile> };
  kept[KEPT] ??= new WeakSet<TFile>();
  return kept[KEPT];
}

/**
 * Obsidian's mark on each file its vault is writing, `TFile.saving`, outside its API, which the
 * sync reads to leave a note alone while Obsidian writes it.
 *
 * From Obsidian 1.13 the mark counts the writes of the file under way, and is heeded as it is.
 * Up to 1.12 it is true or false: a write sets it, and once done puts back what it found. Two
 * writes of one file that overlap, the second begun before the first is done, leave it set
 * after both: the first puts back false, the second true. Every write after keeps it so, until
 * Obsidian restarts. A plugin that writes a note from the vault's 'modify' event, as one that
 * stamps the note's front matter does, makes the writes overlap.
 *
 * A mark set does not tell a write under way from two that overlapped. A write may set it and
 * wait before it joins the queue of the vault's adapter, which does every read and write of the
 * vault, one at a time: another plugin that holds the adapter's writes back makes it so. So the
 * plugin takes a mark as stale only once it saw two writes of the file overlap. Every write of
 * Obsidian's sets the mark and joins the queue in one step, tells of itself through the vault's
 * 'modify' event in its turn, and puts the mark back right after. A write that finds the mark
 * false in its turn began while an earlier write was under way: that one put the mark back, and
 * this one puts back true. When the queue next has nothing to do, a mark that is true is such a
 * write's: stale. A mark seen false meanwhile, or as the sync looks, ends that: if it is set
 * again, a write sets it. A mark found set as the plugin starts is heeded, unless an earlier run
 * of the plugin in this session of Obsidian judged it stale.
 *
 * A stale mark tells nothing of the file's later writes, which keep it set. Those go through the
 * queue: the sync's reads and writes that join it after one wait for it, and the sync writes a
 * note only over the text it read. One thing comes after the sync's read though it began first:
 * a tab closed, or moved to another note, saves its note once the queue has done what it had,
 * and the sync's read may have joined it meanwhile. So a file with a stale mark that the sync
 * read while more work joined the queue behind the read counts as being written, until the
 * queue has nothing to do.
 *
 * A save does not mark its note at once, though. As a tab closes, or moves to another note,
 * Obsidian 1.8.7 to 1.15 takes the editor's text as written, then waits until the queue has done
 * the work it has now, and only then writes the note, marking it, and joins the queue: behind
 * whatever joined meanwhile. A write of the sync's that joins then goes first, unmarked, and the
 * save puts the editor's text over it. So the sync writes into a note's file only once the queue
 * has had nothing to do for a turn of the event loop: by then each save begun has marked its note
 * and written it, and none waits for the queue. `quiet` waits for that.
 */
export class SavingMarks {
  /** The files with a stale mark that a read found work joining the queue behind. */
  private readonly followed = new WeakSet<TFile>();
  /**
   * The files a write of which ended since the queue last had nothing to do, to judge once it
   * has: true for one whose writes overlapped meanwhile, as far as the plugin saw.
   */
  private readonly ended = new Map<TFile, boolean>();
  private judging = false;
  private stopped = false;
  /** Whether the last `quiet` gave up, the queue still busy: the next waits a moment only. */
  private crowded = false;

  /**
   * @param stale The files whose mark is stale, which the plugin's earlier runs found too; kept
   *   while Obsidian runs, unless a test gives its own.
   */
  constructor(
    private readonly vault: Vault,
    private readonly timers: Timers,
    private readonly now: () => number = Date.now,
    private readonly stale: WeakSet<TFile> = keptStale(),
  ) {}

  /** From now on, judges a file's mark each time a write of it ends. */
  watch(register: (ref: EventRef) => void): void {
    register(
      this.vault.on("modify", (file) => {
        if (file instanceof TFile && typeof markOf(file) === "boolean") this.judge(file);
      }),
    );
  }

  /** Stops judging, as the plugin unloads. */
  stop(): void {
    this.stopped = true;
    this.ended.clear();
  }

  /** Whether the vault is writing the file now, as far as its mark tells. */
  writing(file: TFile): boolean {
    const mark = markOf(file);
    if (typeof mark === "number") return mark > 0;
    if (mark !== true) {
      // Put back: if it is set again, a write sets it.
      this.stale.delete(file);
      return false;
    }
    return !this.stale.has(file) || this.followed.has(file);
  }

  /**
   * Reads a file through `read`, which joins the adapter's queue at once, as the vault's reads do,
   * and tells, through `writing`, whether a write of it may have joined the queue behind.
   */
  async read(file: TFile, read: () => Promise<string>): Promise<string> {
    const reading = read();
    const joined = this.tail();
    const text = await reading;
    if (this.stale.has(file) && this.tail() !== joined) {
      this.followed.add(file);
      void this.idle(PATIENCE).then(() => this.followed.delete(file));
    }
    return text;
  }

  /**
   * Whether the file's mark is heeded though the adapter has nothing to do: a write may yet join
   * the queue, or two writes may have left it without the plugin seeing them. Then the plugin
   * cannot tell when the note may go.
   */
  async unsure(file: TFile): Promise<boolean> {
    if (markOf(file) !== true || this.stale.has(file)) return false;
    return (await this.idle(GLANCE)) && markOf(file) === true && !this.stale.has(file);
  }

  /**
   * Waits until no save Obsidian began waits for the adapter's queue before it marks its note and
   * writes it: true once the queue has had nothing to do for a turn, and a write that joins it
   * now, in the same turn, goes after every such save. False when the queue still has work after
   * `SETTLE` milliseconds; once one wait gave up so, the next waits a moment, until the queue is
   * seen with nothing to do again. True at once without a queue the plugin can see, which it
   * cannot wait for: the sync writes as it did before.
   */
  async quiet(): Promise<boolean> {
    if (!(this.tail() instanceof Promise)) return true;
    const free = await this.idle(this.crowded ? MOMENT : SETTLE);
    this.crowded = !free && !this.stopped;
    return free;
  }

  /** The last of the work the adapter's queue has, outside Obsidian's API; none without one. */
  private tail(): unknown {
    return (this.vault.adapter as unknown as { promise?: unknown }).promise;
  }

  /** Takes note of a write of a file in its turn, to judge the file's mark after. */
  private judge(file: TFile): void {
    if (this.stopped) return;
    const overlapped = markOf(file) === false;
    if (overlapped) this.stale.delete(file);
    this.ended.set(file, overlapped || this.ended.get(file) === true);
    if (this.judging) return;
    this.judging = true;
    void this.settle();
  }

  private async settle(): Promise<void> {
    try {
      while (this.ended.size > 0 && !this.stopped) {
        const idle = await this.idle(PATIENCE, () => this.look());
        if (this.stopped) return;
        if (!idle) {
          // Without a queue to see, nothing is judged; one still busy is waited for again.
          if (!(this.tail() instanceof Promise)) this.ended.clear();
          continue;
        }
        const files = [...this.ended];
        this.ended.clear();
        for (const [file, overlapped] of files) {
          if (markOf(file) !== true) this.stale.delete(file);
          else if (overlapped) this.stale.add(file);
          // Otherwise set all along: a write may hold it yet, as one waiting to join the queue.
        }
      }
    } finally {
      this.judging = false;
    }
  }

  /** Forgets an overlap of a file's writes once its mark is put back to false after it. */
  private look(): void {
    for (const [file, overlapped] of this.ended)
      if (overlapped && markOf(file) === false) this.ended.set(file, false);
  }

  /**
   * Waits until the adapter has nothing left to do, and the writes it did have put their marks
   * back: true then; false when it cannot tell, as without the queue Obsidian keeps outside its
   * API, or when the queue still has work after `patience` milliseconds. `look` is called each
   * time the work the queue had is done.
   */
  private async idle(patience: number, look?: () => void): Promise<boolean> {
    const until = this.now() + patience;
    while (!this.stopped) {
      // Each read or write joins the queue after the one before.
      const last = this.tail();
      if (!(last instanceof Promise)) return false;
      if (!(await this.within(last, until - this.now()))) return false;
      // What a write does right after its turn, as putting its mark back, is done by then.
      await this.turn();
      look?.();
      if (this.tail() === last) return true;
    }
    return false;
  }

  /** Waits a turn of the event loop. */
  private turn(): Promise<void> {
    return new Promise((resolve) => {
      this.timers.setTimeout(resolve, 0);
    });
  }

  /** Whether a promise settles within `ms` milliseconds; false at once for none left. */
  private within(promise: Promise<unknown>, ms: number): Promise<boolean> {
    if (ms < 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const id = this.timers.setTimeout(() => resolve(false), ms);
      const settled = (): void => {
        this.timers.clearTimeout(id);
        resolve(true);
      };
      promise.then(settled, settled);
    });
  }
}
