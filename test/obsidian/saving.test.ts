/**
 * Obsidian's marks on the files it writes, as the sync heeds them, over a vault that writes as
 * Obsidian's does: every read and write goes through one queue, its adapter's, one at a time; a
 * write marks its file as it joins the queue, and puts the mark back once its turn is over, as
 * Obsidian 1.12 and earlier do with true or false, and 1.13 on with a count. A note marked so is
 * busy; one whose mark two overlapping writes left behind syncs again, once the plugin saw them.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { busy } from "../../src/sync/vault";
import * as obsidian from "../fixtures/obsidian";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

const { SavingMarks } = await import("../../src/obsidian/saving");
const { ObsidianVault } = await import("../../src/obsidian/vault");

const PATH = "Neon/Acme/General/Handbook.md";

type Handler = (file: obsidian.TFile) => void;

/** A held step of the queue, and its go-ahead. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** Obsidian's vault as far as the marks go: its files, its 'modify' event, and its adapter. */
class FakeVault {
  readonly texts = new Map<string, string>();
  readonly files = new Map<string, obsidian.TFile>();
  private readonly handlers: Handler[] = [];
  /** Whether it marks files as Obsidian 1.13 on does, counting the writes under way. */
  counts = false;
  /** Holds back the next write's turn in the queue until it opens. */
  holdNext: Promise<void> | null = null;
  /**
   * Holds back the next write, its file marked, before it joins the queue until it opens: as
   * another plugin that holds the adapter's writes back makes it wait.
   */
  holdBefore: Promise<void> | null = null;

  /** The last of the queue's work. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Whether the queue is out of the plugin's sight, as though Obsidian no longer kept it so. */
  hidden = false;

  readonly adapter = ((vault: FakeVault) => ({
    get promise(): Promise<unknown> | undefined {
      return vault.hidden ? undefined : vault.chain;
    },
    queue<T>(work: () => Promise<T>): Promise<T> {
      const next = vault.chain.then(work, work);
      vault.chain = next;
      return next;
    },
  }))(this);

  constructor(texts: Record<string, string> = { [PATH]: "How the team works.\n" }) {
    for (const [path, text] of Object.entries(texts)) {
      this.texts.set(path, text);
      this.files.set(path, new obsidian.TFile(path));
    }
  }

  on(name: string, handler: Handler): { name: string } {
    if (name === "modify") this.handlers.push(handler);
    return { name };
  }

  getFileByPath(path: string): obsidian.TFile | null {
    return this.files.get(path) ?? null;
  }

  read(file: obsidian.TFile): Promise<string> {
    return this.adapter.queue(() => Promise.resolve(this.texts.get(file.path)!));
  }

  /** Writes a file as Obsidian's `vault.modify` does, and tells of it from inside its turn. */
  async modify(file: obsidian.TFile, text: string): Promise<void> {
    const held = this.holdNext;
    this.holdNext = null;
    const before = this.holdBefore;
    this.holdBefore = null;
    const write = async (): Promise<void> => {
      if (held !== null) await held;
      this.texts.set(file.path, text);
      for (const handler of this.handlers) handler(file);
    };
    // Obsidian's adapter joins the queue at once; another plugin may make it wait first.
    const join = (): Promise<void> =>
      before === null ? this.adapter.queue(write) : before.then(() => this.adapter.queue(write));
    if (this.counts) {
      file.saving = Number(file.saving) + 1;
      try {
        await join();
      } finally {
        file.saving = Number(file.saving) - 1;
      }
      return;
    }
    // Obsidian 1.12 and earlier: what the mark was, put back once the write is done.
    const was = file.saving;
    file.saving = true;
    try {
      await join();
    } finally {
      file.saving = was;
    }
  }

  /**
   * Writes a file over what it has as Obsidian's `vault.process` does, unless `change` leaves it
   * as it is, and tells of it from inside its turn.
   */
  async process(file: obsidian.TFile, change: (data: string) => string): Promise<string> {
    const write = (): Promise<string> => {
      const data = this.texts.get(file.path)!;
      const text = change(data);
      if (text === data) return Promise.resolve(data);
      this.texts.set(file.path, text);
      for (const handler of this.handlers) handler(file);
      return Promise.resolve(text);
    };
    if (this.counts) {
      file.saving = Number(file.saving) + 1;
      try {
        return await this.adapter.queue(write);
      } finally {
        file.saving = Number(file.saving) - 1;
      }
    }
    const was = file.saving;
    file.saving = true;
    try {
      return await this.adapter.queue(write);
    } finally {
      file.saving = was;
    }
  }

  /**
   * Saves a note as a tab closes, as Obsidian's editor does: it takes its text as written, waits
   * until the queue has done the work it has now, then writes the note, marking it.
   */
  async closeTab(file: obsidian.TFile, text: string): Promise<void> {
    const before = this.adapter.promise!;
    await new Promise((resolve) => {
      before.then(resolve, resolve);
    });
    await this.modify(file, text);
  }

  /** Holds the queue's next turn back, as a slow disk busy with another file does. */
  block(): () => void {
    const held = latch();
    void this.adapter.queue(() => held.wait);
    return held.open;
  }
}

const timers = {
  setTimeout: (callback: () => void, ms: number): number =>
    setTimeout(callback, ms) as unknown as number,
  clearTimeout: (id: number): void => clearTimeout(id),
};

/**
 * The marks and the vault adapter over a fake vault, watching from the start; `kept` holds the
 * files whose mark the plugin judged stale, its earlier runs too.
 */
function setUp(vault = new FakeVault(), kept = new WeakSet<obsidian.TFile>()) {
  const marks = new SavingMarks(vault as never, timers, Date.now, kept as never);
  marks.watch(() => undefined);
  const app = {
    vault,
    workspace: { getLeavesOfType: () => [] },
  };
  const adapter = new ObsidianVault(app as never, marks);
  return { vault, marks, adapter, file: vault.files.get(PATH)! };
}

/** Until the queue has had nothing to do for a while, as the marks wait for it. */
async function settled(vault: FakeVault): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await vault.adapter.promise;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Obsidian's mark on a file it writes", () => {
  it("makes the note busy while a write of it is under way, and not once it is done", async () => {
    const { vault, adapter, file } = setUp();
    const held = latch();
    vault.holdNext = held.wait;

    const writing = vault.modify(file, "Saved.\n");
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);
    expect(busy(adapter, PATH, null)).toBe(true);
    // The write takes its time: the mark is heeded, however long that is.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapter.writing(PATH)).toBe(true);

    held.open();
    await writing;
    expect(file.saving).toBe(false);
    expect(adapter.writing(PATH)).toBe(false);
  });

  it("is taken as left behind once two overlapping writes ended and the queue has nothing to do", async () => {
    const { vault, adapter, file } = setUp();

    // As the editor saves a note and another plugin stamps it as it is written: the second
    // write begins before the first is done.
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    expect(file.saving).toBe(true);

    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
    expect(busy(adapter, PATH, null)).toBe(false);
    expect(await adapter.unsure(PATH)).toBe(false);
    expect(await adapter.read(PATH)).toBe("Stamped.\n");
  });

  it("is taken as left behind by a plugin that writes the note from the vault's 'modify' event", async () => {
    const vault = new FakeVault();
    let stamping = false;
    vault.on("modify", (changed) => {
      if (stamping) return;
      stamping = true;
      void vault.modify(
        changed,
        `---\nupdated: 2026-12-12\n---\n${vault.texts.get(changed.path)!}`,
      );
    });
    const { adapter, file } = setUp(vault);

    await vault.modify(file, "How the team works, typed.\n");
    await settled(vault);

    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
    expect(await adapter.read(PATH)).toBe(
      "---\nupdated: 2026-12-12\n---\nHow the team works, typed.\n",
    );
  });

  it("is heeded after overlapping writes ended while the queue still writes the note", async () => {
    const { vault, adapter, file } = setUp();
    const open = vault.block();
    const first = vault.modify(file, "Saved.\n");
    const second = vault.modify(file, "Stamped.\n");
    const held = latch();
    vault.holdNext = held.wait;
    const third = vault.modify(file, "Saved again.\n");

    open();
    await Promise.all([first, second]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The third write has its turn and takes its time: the mark it found set is heeded.
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);
    // Not a mark the vault cannot tell about: the queue writes the note.
    expect(await adapter.unsure(PATH)).toBe(false);
    expect(adapter.writing(PATH)).toBe(true);

    held.open();
    await third;
    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
  });

  it("is heeded when set with nothing in the queue, and the vault cannot tell", async () => {
    const { vault, adapter, file } = setUp();

    // As a write whose turn another plugin holds back, before it joins the queue, leaves it.
    file.saving = true;
    await settled(vault);

    expect(adapter.writing(PATH)).toBe(true);
    expect(busy(adapter, PATH, null)).toBe(true);
    expect(await adapter.unsure(PATH)).toBe(true);
  });

  it("is judged anew once a write of the note ends with the mark put back", async () => {
    const { vault, adapter, file } = setUp();
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(false);

    // Put back by something else: a later write marks the note, and puts the mark back.
    file.saving = false;
    await vault.modify(file, "Saved later.\n");
    await settled(vault);
    // As a write whose turn another plugin holds back, before it joins the queue, leaves it.
    file.saving = true;
    expect(adapter.writing(PATH)).toBe(true);
  });

  it("is heeded as the plugin starts, when it did not see the writes that left it", async () => {
    const vault = new FakeVault();
    const file = vault.files.get(PATH)!;
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    expect(file.saving).toBe(true);

    const { adapter } = setUp(vault);
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(true);
    expect(await adapter.unsure(PATH)).toBe(true);
    // Writes the plugin sees now tell nothing of how the mark came: each puts back true.
    await vault.modify(file, "Saved later.\n");
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(true);
  });

  it("is heeded while a write of the note waits to join the queue, though another write of it ends", async () => {
    const { vault, adapter, file } = setUp();
    // As a tab closes, and another plugin holds Obsidian's write of its note back before the
    // queue: the note is marked, and the queue has nothing to do.
    const held = latch();
    vault.holdBefore = held.wait;
    const closing = vault.modify(file, "Typed, then the tab closed.\n");
    expect(file.saving).toBe(true);

    // Meanwhile another write of the note, as of its front matter, has its turn and ends.
    await vault.modify(file, "---\ntags: [plan]\n---\nHow the team works.\n");
    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);
    expect(busy(adapter, PATH, null)).toBe(true);
    expect(await adapter.unsure(PATH)).toBe(true);

    held.open();
    await closing;
    await settled(vault);
    expect(file.saving).toBe(false);
    expect(adapter.writing(PATH)).toBe(false);
    expect(await adapter.read(PATH)).toBe("Typed, then the tab closed.\n");
  });

  it("is heeded as the plugin starts again while a write of the note waits to join the queue", async () => {
    const vault = new FakeVault();
    const file = vault.files.get(PATH)!;
    const kept = new WeakSet<obsidian.TFile>();
    const earlier = setUp(vault, kept);
    const held = latch();
    vault.holdBefore = held.wait;
    const closing = vault.modify(file, "Typed, then the tab closed.\n");
    await settled(vault);
    expect(earlier.adapter.writing(PATH)).toBe(true);

    // Turned off and on, or updated, while the write waits.
    earlier.marks.stop();
    const { adapter } = setUp(vault, kept);
    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);

    held.open();
    await closing;
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(false);
  });

  it("left behind, stays so as the plugin starts again", async () => {
    const vault = new FakeVault();
    const file = vault.files.get(PATH)!;
    const kept = new WeakSet<obsidian.TFile>();
    const earlier = setUp(vault, kept);
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);
    expect(earlier.adapter.writing(PATH)).toBe(false);

    earlier.marks.stop();
    const { adapter } = setUp(vault, kept);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
    expect(await adapter.unsure(PATH)).toBe(false);
  });

  it("is taken as left behind by a plugin that hears of the note's write after the marks do", async () => {
    const { vault, adapter, file } = setUp();
    // Its write joins the queue once the marks heard of the first.
    let stamping = false;
    vault.on("modify", (changed) => {
      if (stamping) return;
      stamping = true;
      void vault.modify(
        changed,
        `---\nupdated: 2026-12-12\n---\n${vault.texts.get(changed.path)!}`,
      );
    });

    await vault.modify(file, "How the team works, typed.\n");
    await settled(vault);

    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
  });

  it("is heeded when put back after the writes overlapped, then set again before the queue had nothing to do", async () => {
    const { vault, adapter, file } = setUp();
    const open = vault.block();
    const both = Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    open();
    await both;
    expect(file.saving).toBe(true);

    // More work joins the queue. Meanwhile the mark is put back, as a write begun after the
    // overlap puts it back once done, then set again, as by a write held back before the queue.
    const more = vault.block();
    file.saving = false;
    await new Promise((resolve) => setTimeout(resolve, 20));
    file.saving = true;
    more();
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(true);
  });

  it("left behind, is heeded again once the sync sees it put back and set again", async () => {
    const { vault, adapter, file } = setUp();
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(false);

    // Put back by something else, then set by a write held back before the queue.
    file.saving = false;
    expect(adapter.writing(PATH)).toBe(false);
    file.saving = true;
    expect(adapter.writing(PATH)).toBe(true);
  });

  it("left behind, is heeded again while work that may be a write of the note joined the queue behind a read of it", async () => {
    const { vault, adapter, file } = setUp();
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(false);

    // The queue is busy; the sync's read joins it; a tab closed meanwhile saves its note once
    // the queue has done what it had, after the read.
    const open = vault.block();
    const reading = adapter.read(PATH);
    const saving = vault.modify(file, "Typed, then the tab closed.\n");
    open();
    expect(await reading).toBe("Stamped.\n");
    expect(adapter.writing(PATH)).toBe(true);
    expect(busy(adapter, PATH, null)).toBe(true);

    await saving;
    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);
    expect(await adapter.read(PATH)).toBe("Typed, then the tab closed.\n");
    expect(adapter.writing(PATH)).toBe(false);
  });

  it("left behind, gives the text a later write leaves to a read that joins the queue after it", async () => {
    const { vault, adapter, file } = setUp();
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);

    const open = vault.block();
    const saving = vault.modify(file, "Saved later.\n");
    const reading = adapter.read(PATH);
    open();

    expect(await reading).toBe("Saved later.\n");
    await saving;
  });

  it("counts the writes under way from Obsidian 1.13, and is never taken as left behind", async () => {
    const vault = new FakeVault();
    vault.counts = true;
    const file = vault.files.get(PATH)!;
    file.saving = 0;
    const { adapter } = setUp(vault);
    const open = vault.block();

    const both = Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    expect(file.saving).toBe(2);
    expect(adapter.writing(PATH)).toBe(true);
    open();
    await both;
    expect(file.saving).toBe(0);
    expect(adapter.writing(PATH)).toBe(false);

    // Set with nothing in the queue, as a write held back before its turn leaves it.
    file.saving = 1;
    await settled(vault);
    expect(adapter.writing(PATH)).toBe(true);
    expect(await adapter.unsure(PATH)).toBe(false);
  });

  it("is heeded as set when the vault keeps no queue the plugin can see", async () => {
    const vault = new FakeVault();
    const file = vault.files.get(PATH)!;
    const { adapter } = setUp(vault);
    // As though Obsidian no longer kept its queue where the plugin reads it.
    vault.hidden = true;
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);
    expect(await adapter.unsure(PATH)).toBe(false);
  });

  it("judges nothing once the plugin unloads", async () => {
    const { vault, marks, adapter, file } = setUp();
    const open = vault.block();
    const both = Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    marks.stop();
    open();
    await both;
    await settled(vault);

    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(true);
  });
});

describe("a write into a note's file", () => {
  it("waits for the save of the note's tab, closed while the queue was busy", async () => {
    const { vault, adapter, file } = setUp();
    const open = vault.block();
    // The tab closes: its save waits for the queue before it marks the note, or joins it.
    const saving = vault.closeTab(file, "Typed, then the tab closed.\n");
    expect(file.saving).toBe(false);
    expect(adapter.writing(PATH)).toBe(false);
    let settled = false;
    const settling = adapter.settle(PATH).then((quiet) => {
      settled = true;
      return quiet;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    open();
    expect(await settling).toBe(true);
    // The save wrote the note by then: a write over the text the sync read goes no further.
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
    expect(adapter.writing(PATH)).toBe(false);
    expect(await adapter.write(PATH, "Pulled.\n", "How the team works.\n")).toBe(false);
    await saving;
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
  });

  it("made without waiting, goes first, and the save of the note's tab puts its text over it", async () => {
    const { vault, adapter, file } = setUp();
    const open = vault.block();
    const saving = vault.closeTab(file, "Typed, then the tab closed.\n");
    const writing = adapter.write(PATH, "Pulled.\n", "How the team works.\n");

    open();
    expect(await writing).toBe(true);
    await saving;
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
  });

  it("waits for the save of the note's tab, closed while the queue was busy, on a note left marked", async () => {
    const { vault, adapter, file } = setUp();
    await Promise.all([vault.modify(file, "Saved.\n"), vault.modify(file, "Stamped.\n")]);
    await settled(vault);
    expect(file.saving).toBe(true);
    expect(adapter.writing(PATH)).toBe(false);

    const open = vault.block();
    const saving = vault.closeTab(file, "Typed, then the tab closed.\n");
    const settling = adapter.settle(PATH);
    open();
    expect(await settling).toBe(true);
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
    // The mark tells nothing here; the text the sync read does.
    expect(await adapter.write(PATH, "Pulled.\n", "Stamped.\n")).toBe(false);
    await saving;
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
  });

  it("waits for the save of a tab closed while it waited", async () => {
    const { vault, adapter, file } = setUp();
    const open = vault.block();
    const settling = adapter.settle(PATH);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const saving = vault.closeTab(file, "Typed, then the tab closed.\n");

    open();
    expect(await settling).toBe(true);
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
    await saving;
  });

  it("waits for the save of a tab closed as the queue had nothing to do", async () => {
    const { vault, adapter, file } = setUp();
    const saving = vault.closeTab(file, "Typed, then the tab closed.\n");

    expect(await adapter.settle(PATH)).toBe(true);
    expect(vault.texts.get(PATH)).toBe("Typed, then the tab closed.\n");
    await saving;
  });

  it("gives up waiting while the queue stays busy, then waits a moment only, until it had nothing to do", async () => {
    vi.useFakeTimers();
    const { vault, adapter } = setUp();
    const open = vault.block();
    /** A wait begun now: what it told, or that it still waits. */
    const begin = (): (() => boolean | "waiting") => {
      let answer: boolean | "waiting" = "waiting";
      void adapter.settle(PATH).then((quiet) => {
        answer = quiet;
      });
      return () => answer;
    };

    const first = begin();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(first()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(first()).toBe(false);
    const next = begin();
    await vi.advanceTimersByTimeAsync(100);
    expect(next()).toBe(false);

    open();
    const free = begin();
    await vi.advanceTimersByTimeAsync(10);
    expect(free()).toBe(true);
    // Busy again: the next wait is as long as the first.
    const again = vault.block();
    const busy = begin();
    await vi.advanceTimersByTimeAsync(100);
    expect(busy()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(busy()).toBe(false);
    again();
  });

  it("does not wait without a queue the plugin can see", async () => {
    const { vault, adapter } = setUp();
    const open = vault.block();
    vault.hidden = true;

    expect(await adapter.settle(PATH)).toBe(true);
    open();
  });
});

const LINKS = "Neon/Acme/General/Links.md";
const FROM = "Neon/Acme/General/Old.md";
const TO = "Neon/Acme/General/New.md";

/** Where each wikilink is in a note's text, as Obsidian's metadata cache reads it. */
function linksIn(text: string) {
  return {
    links: [...text.matchAll(/\[\[([^\]|]*)(\|[^\]]*)?\]\]/g)].map((found) => ({
      original: found[0],
      link: found[1]!,
      position: {
        start: { offset: found.index },
        end: { offset: found.index + found[0].length },
      },
    })),
  };
}

type Changed = (file: obsidian.TFile, text: string, cache: ReturnType<typeof linksIn>) => void;

/**
 * Obsidian's metadata cache as far as a note's links go: where each wikilink is in the text it
 * last read of the note, without the byte-order mark it may begin with. It reads a note again a
 * moment after each write of it, unless `asleep`, and tells of it through its 'changed' event.
 */
class FakeIndex {
  private readonly read = new Map<string, string>();
  private readonly handlers = new Map<object, Changed>();
  asleep = false;

  constructor(private readonly vault: FakeVault) {
    for (const [path, text] of vault.texts) this.read.set(path, text.replace(/^\uFEFF/, ""));
    vault.on("modify", (file) => {
      setTimeout(() => {
        if (!this.asleep) this.index(file);
      }, 5);
    });
  }

  getFileCache(file: obsidian.TFile) {
    const text = this.read.get(file.path);
    return text === undefined ? null : linksIn(text);
  }

  on(name: string, handler: Changed): object {
    const ref = { name };
    if (name === "changed") this.handlers.set(ref, handler);
    return ref;
  }

  offref(ref: object): void {
    this.handlers.delete(ref);
  }

  getFirstLinkpathDest(): null {
    return null;
  }

  fileToLinktext(): string {
    return "New";
  }

  /** Reads the note as its file has it now, and tells of it. */
  index(file: obsidian.TFile): void {
    const text = this.vault.texts.get(file.path)!.replace(/^\uFEFF/, "");
    this.read.set(file.path, text);
    for (const handler of this.handlers.values()) handler(file, text, linksIn(text));
  }
}

/**
 * The adapter over a vault whose note at LINKS names FROM, moved to TO, as Obsidian read it:
 * `text`. `before` sets the vault up before the plugin starts.
 */
function linking(text = "See [[Old]].\n", before?: (vault: FakeVault) => void) {
  const vault = new FakeVault({ [PATH]: "How the team works.\n", [LINKS]: text, [TO]: "" });
  before?.(vault);
  const marks = new SavingMarks(vault as never, timers, Date.now, new WeakSet());
  marks.watch(() => undefined);
  const index = new FakeIndex(vault);
  const app = { vault, workspace: { getLeavesOfType: () => [] }, metadataCache: index };
  const adapter = new ObsidianVault(app as never, marks, timers);
  return { vault, index, adapter, file: vault.files.get(LINKS)! };
}

describe("a rewrite of a note's links to a note Neon moved", () => {
  it("waits for the save of its tab, closed while the queue was busy, and rewrites what it wrote", async () => {
    const { vault, adapter, file } = linking();

    const open = vault.block();
    const saving = vault.closeTab(file, "See [[Old]], typed.\n");
    const relinking = adapter.relink(LINKS, FROM, TO);
    open();
    await relinking;
    await saving;
    expect(vault.texts.get(LINKS)).toBe("See [[New]], typed.\n");
  });

  it("rewrites a link the save of its tab moved, once Obsidian read the note again", async () => {
    const { vault, adapter, file } = linking();

    const open = vault.block();
    // Typed above the link: where Obsidian read the link is no longer where it is.
    const saving = vault.closeTab(file, "Typed first. See [[Old]].\n");
    const relinking = adapter.relink(LINKS, FROM, TO);
    open();
    await relinking;
    await saving;
    expect(vault.texts.get(LINKS)).toBe("Typed first. See [[New]].\n");
  });

  it("rewrites a link the save of its tab moved, though the note is written again before Obsidian reads it", async () => {
    const { vault, index, adapter, file } = linking();
    index.asleep = true;

    const open = vault.block();
    const saving = vault.closeTab(file, "Typed first. See [[Old]].\n");
    const relinking = adapter.relink(LINKS, FROM, TO);
    open();
    await saving;
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Obsidian reads the file only as it is once written again: never as the save left it.
    await vault.modify(file, "Typed first, then more. See [[Old]].\n");
    index.asleep = false;
    index.index(file);
    await relinking;
    expect(vault.texts.get(LINKS)).toBe("Typed first, then more. See [[New]].\n");
  });

  it("leaves the links, and says so, when Obsidian does not read the note again in time", async () => {
    vi.useFakeTimers();
    const { vault, index, adapter, file } = linking();
    index.asleep = true;

    const open = vault.block();
    const saving = vault.closeTab(file, "Typed first. See [[Old]].\n");
    const relinking = adapter.relink(LINKS, FROM, TO).then(
      () => null,
      (error: Error) => error.message,
    );
    open();
    await vi.advanceTimersByTimeAsync(4_000);
    await saving;
    expect(vault.texts.get(LINKS)).toBe("Typed first. See [[Old]].\n");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await relinking).toMatch(/has not read the note again/);
    expect(vault.texts.get(LINKS)).toBe("Typed first. See [[Old]].\n");
  });

  it("rewrites the links in a note that begins with a byte-order mark, which Obsidian reads without", async () => {
    const { vault, adapter } = linking("\uFEFFSee [[Old]].\n");

    await adapter.relink(LINKS, FROM, TO);
    expect(vault.texts.get(LINKS)).toBe("\uFEFFSee [[New]].\n");
  });

  it("goes ahead on a note Obsidian 1.12 left marked before the plugin started", async () => {
    // As two writes of it at once leave it, with no write under way since.
    const { vault, adapter } = linking("See [[Old]].\n", (vault) => {
      vault.files.get(LINKS)!.saving = true;
    });
    await settled(vault);

    await adapter.relink(LINKS, FROM, TO);
    expect(vault.texts.get(LINKS)).toBe("See [[New]].\n");
  });

  it("leaves the links, and says why, while the queue stays too busy to tell whether a save of the note is to come", async () => {
    vi.useFakeTimers();
    const { vault, adapter } = linking();
    const open = vault.block();

    const relinking = adapter.relink(LINKS, FROM, TO).then(
      () => null,
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(10_100);
    expect(await relinking).toMatch(
      /^Obsidian was too busy to tell whether it was saving the note/,
    );
    expect(vault.texts.get(LINKS)).toBe("See [[Old]].\n");
    open();
  });

  it("leaves the links while Obsidian 1.13 counts a write of the note that has not joined the queue", async () => {
    // As another plugin holds the write back before the queue: it would put its text over them.
    const { vault, adapter, file } = linking();
    vault.counts = true;
    file.saving = 1;
    await settled(vault);

    await expect(adapter.relink(LINKS, FROM, TO)).rejects.toThrow(/still writing the note/);
    expect(vault.texts.get(LINKS)).toBe("See [[Old]].\n");
  });
});
