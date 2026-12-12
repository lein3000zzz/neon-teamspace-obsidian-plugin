import { TFile, type EventRef, type Vault } from "obsidian";

/**
 * How long to wait for the vault's adapter to have nothing left to do, before giving up for now:
 * as long as Obsidian lets one read or write of a file take.
 */
const PATIENCE = 60_000;

/** How long a sync waits for it, to tell why a note it left alone waits. */
const GLANCE = 2_000;

/** The window's timers, which the tests replace. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/** A file's mark, outside Obsidian's API: true or false up to 1.12, a count from 1.13. */
function markOf(file: TFile): unknown {
  return (file as unknown as { saving?: unknown }).saving;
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
 * Every write of Obsidian's sets the mark and joins the queue of the vault's adapter in one step,
 * and puts the mark back once its turn in that queue is over; the adapter does every read and
 * write of the vault in that queue, one at a time. So once a write of a file has ended, and the
 * queue has nothing left to do, a mark still set is one no write will put back. Such a mark is
 * stale, and is no longer heeded for that file. The marks set as the plugin starts watching are
 * judged the same way. A mark seen set at any other time is heeded, as a write may set it before
 * it joins the queue: another plugin may hold the adapter's writes back.
 *
 * A stale mark tells nothing of the file's later writes, which keep it set. Those go through the
 * queue: the sync's reads and writes that join it after one wait for it, and the sync writes a
 * note only over the text it read. One thing comes after the sync's read though it began first:
 * a tab closed, or moved to another note, saves its note once the queue has done what it had,
 * and the sync's read may have joined it meanwhile. So a file with a stale mark that the sync
 * read while more work joined the queue behind the read counts as being written, until the
 * queue has nothing to do.
 */
export class SavingMarks {
  /** The files whose mark is stale. */
  private readonly stale = new WeakSet<TFile>();
  /** The files with a stale mark that a read found work joining the queue behind. */
  private readonly followed = new WeakSet<TFile>();
  /** The files a write of which ended, to judge once the queue has nothing to do. */
  private readonly ended = new Set<TFile>();
  private judging = false;
  private stopped = false;

  constructor(
    private readonly vault: Vault,
    private readonly timers: Timers,
    private readonly now: () => number = Date.now,
  ) {}

  /** Judges the marks set now, and from then on a file's each time a write of it ends. */
  watch(register: (ref: EventRef) => void): void {
    register(
      this.vault.on("modify", (file) => {
        if (file instanceof TFile && typeof markOf(file) === "boolean") this.judge(file);
      }),
    );
    for (const file of this.vault.getMarkdownFiles()) if (markOf(file) === true) this.judge(file);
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
    return mark === true && (!this.stale.has(file) || this.followed.has(file));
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
   * the queue, or the mark be stale without the plugin having seen a write of the file end since.
   * Then the plugin cannot tell when the note may go.
   */
  async unsure(file: TFile): Promise<boolean> {
    if (markOf(file) !== true || this.stale.has(file)) return false;
    return (await this.idle(GLANCE)) && markOf(file) === true && !this.stale.has(file);
  }

  /** The last of the work the adapter's queue has, outside Obsidian's API; none without one. */
  private tail(): unknown {
    return (this.vault.adapter as unknown as { promise?: unknown }).promise;
  }

  private judge(file: TFile): void {
    if (this.stopped) return;
    this.ended.add(file);
    if (this.judging) return;
    this.judging = true;
    void this.settle();
  }

  private async settle(): Promise<void> {
    try {
      while (this.ended.size > 0 && !this.stopped) {
        const idle = await this.idle(PATIENCE);
        const files = [...this.ended];
        this.ended.clear();
        // Unable to tell, a file waits for its next write to end.
        if (!idle) continue;
        for (const file of files) {
          if (markOf(file) === true) this.stale.add(file);
          else this.stale.delete(file);
        }
      }
    } finally {
      this.judging = false;
    }
  }

  /**
   * Waits until the adapter has nothing left to do, and the writes it did have put their marks
   * back: true then; false when it cannot tell, as without the queue Obsidian keeps outside its
   * API, or when the queue still has work after `patience` milliseconds.
   */
  private async idle(patience: number): Promise<boolean> {
    const until = this.now() + patience;
    while (!this.stopped) {
      // Each read or write joins the queue after the one before.
      const last = this.tail();
      if (!(last instanceof Promise)) return false;
      if (!(await this.within(last, until - this.now()))) return false;
      // What a write does right after its turn, as putting its mark back, is done by then.
      await this.turn();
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
