/**
 * A note open in the editor, read and written by a sync before Obsidian saves it. Obsidian takes
 * an editor's text as its view's data 10 ms after each change to it, the person's typing or the
 * sync's, and saves it to the file 2 s after the last; meanwhile the editor's text is the note's,
 * which a sync sends, and writes through. As Obsidian saves it, it takes the editor's text as
 * written before the file has it. Each test holds back Obsidian's saves of the note while it
 * syncs, so that the editor's text is not in the file yet, however long the sync takes. As a tab
 * moves to another note, Obsidian saves the note it leaves; before 1.15 it empties the editor
 * first, and a tab whose save is under way moves on at once.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, seed, text, type Seed } from "../support/neon";
import {
  clearNotices,
  connect,
  cursorAfter,
  editorText,
  finished,
  localChanges,
  openNote,
  PLUGIN,
  pluginLoaded,
  read,
  startSync,
  sync,
  type,
  until,
  version,
} from "../support/obsidian";
import { NeonProxy, route } from "../support/proxy";

/** A markdown view, as far as these tests reach into it beyond Obsidian's API. */
interface Inside {
  requestSave: () => void;
  saveImmediately?: () => unknown;
  dirty?: boolean;
  /** Obsidian's own `requestSave`, while the tests hold it back. */
  neonHeld?: () => void;
}

/** What the window keeps of the writes of a note held back, and of a tab moving on. */
interface Held {
  /** Each write's go-ahead. */
  neonWrites?: Array<() => void>;
  /** The tab `moveTab` moves, and the opening of the note it moves to. */
  neonTab?: unknown;
  neonOpening?: Promise<unknown>;
  /** Each read's go-ahead, of a note as a tab loads it. */
  neonLoads?: Array<() => void>;
  /** The go-ahead of the work `busyQueue` keeps Obsidian's queue busy with. */
  neonQueue?: () => void;
  /** How many times the vault's `process` began on the note `watchProcess` watches. */
  neonProcessed?: number;
  /** The go-ahead of the work `holdReads` keeps Obsidian's metadata cache busy with. */
  neonReads?: () => void;
}

/** Opens a note in the editor, and waits until it shows the note's text, which it gives. */
async function show(path: string): Promise<string> {
  await openNote(path);
  const note = await read(path);
  if (note === null) throw new Error(`No note at ${path}.`);
  await until(async () => (await editorText(path)) === note, "The editor did not show the note.");
  return note;
}

/**
 * Holds back Obsidian's saves of the editor open on a note until `release`: its changes stay out
 * of the file, as they do for 2 s after the last one, though the view takes them as its data.
 * The save as the editor loses focus waits too, as another window may take it meanwhile.
 */
async function hold(path: string): Promise<void> {
  await browser.executeObsidian(({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
      const inside = view as unknown as Inside;
      inside.neonHeld ??= inside.requestSave;
      // What Obsidian's does at once: it marks the view as having changes to save.
      inside.requestSave = () => {
        inside.dirty = true;
      };
      inside.saveImmediately = () => undefined;
      return;
    }
    throw new Error(`No editor open on ${path}.`);
  }, path);
}

/** Lets Obsidian save its editors again, wherever their tabs went, and saves the one on a note. */
async function release(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView)) continue;
      const inside = view as unknown as Inside;
      if (inside.neonHeld !== undefined) inside.requestSave = inside.neonHeld;
      delete inside.neonHeld;
      // Obsidian's own again, from its prototype.
      delete inside.saveImmediately;
      if (view.file?.path === path) await view.save();
    }
  }, path);
}

/** Puts text into the editor open on a note right after `after`, as the person types it. */
async function insert(path: string, after: string, text: string): Promise<string> {
  return browser.executeObsidian(
    ({ app, obsidian }, path, after, text) => {
      for (const leaf of app.workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
        const at = view.editor.getValue().indexOf(after);
        if (at < 0) throw new Error(`No "${after}" in ${path}.`);
        view.editor.replaceRange(text, view.editor.offsetToPos(at + after.length));
        return view.editor.getValue();
      }
      throw new Error(`No editor open on ${path}.`);
    },
    path,
    after,
    text,
  );
}

/** Starts Obsidian's save of the editor open on a note, as it does 2 s after the last change. */
async function startSave(path: string): Promise<void> {
  await browser.executeObsidian(({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof obsidian.MarkdownView && view.file?.path === path) {
        void view.save();
        return;
      }
    }
    throw new Error(`No editor open on ${path}.`);
  }, path);
}

/** Opens another note in the tab of a note, as the person does, without waiting for it. */
async function moveTab(path: string, other: string): Promise<void> {
  await browser.executeObsidian(
    ({ app, obsidian }, path, other) => {
      const leaf = app.workspace
        .getLeavesOfType("markdown")
        .find(
          (each) => each.view instanceof obsidian.MarkdownView && each.view.file?.path === path,
        );
      if (leaf === undefined) throw new Error(`No editor open on ${path}.`);
      const held = window as unknown as Held;
      held.neonTab = leaf;
      held.neonOpening = leaf.openFile(app.vault.getFileByPath(other)!).catch(() => undefined);
    },
    path,
    other,
  );
}

/** Waits until the tab `moveTab` moved shows the other note. */
async function moved(other: string): Promise<void> {
  await browser.executeObsidian(async () => {
    await (window as unknown as Held).neonOpening;
  });
  const note = await read(other);
  await until(async () => (await editorText(other)) === note, "The tab did not move on.");
}

/** The data of the view open on a note: Obsidian sets it to the editor's text. */
function viewData(path: string): Promise<string | null> {
  return browser.executeObsidian(({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof obsidian.MarkdownView && view.file?.path === path) return view.data;
    }
    return null;
  }, path);
}

/** Whether the Obsidian running marks a file as being written with true or false. */
async function before113(): Promise<boolean> {
  const [major = 0, minor = 0] = (await version()).split(".").map(Number);
  return major < 1 || (major === 1 && minor < 13);
}

/** Whether the Obsidian running is older than 1.15, whose tabs wait for a save under way. */
async function before115(): Promise<boolean> {
  const [major = 0, minor = 0] = (await version()).split(".").map(Number);
  return major < 1 || (major === 1 && minor < 15);
}

/**
 * Holds back Obsidian's next write of a note to its file, as a slow disk would: the vault waits on
 * its adapter, with the file marked as being written, until `releaseWrites`.
 */
async function holdWrites(path: string): Promise<void> {
  await browser.executeObsidian(({ app }, path) => {
    const adapter = app.vault.adapter;
    const write = adapter.write.bind(adapter);
    const held = window as unknown as Held;
    held.neonWrites = [];
    let next = true;
    adapter.write = async (file, data, options) => {
      if (next && file === path) {
        next = false;
        await new Promise<void>((done) => held.neonWrites?.push(done));
      }
      return write(file, data, options);
    };
  }, path);
}

/** Whether a write `holdWrites` holds back waits now. */
function writesHeld(): Promise<boolean> {
  return browser.execute(() => ((window as unknown as Held).neonWrites?.length ?? 0) > 0);
}

/**
 * Holds back Obsidian's read of a note as a tab loads it, as slow storage would, until
 * `releaseLoads`. The plugin's reads of it go ahead.
 */
async function holdLoad(path: string): Promise<void> {
  await browser.executeObsidian(({ app }, path) => {
    const vault = app.vault;
    const read = vault.read.bind(vault);
    const held = window as unknown as Held;
    held.neonLoads = [];
    vault.read = async (file) => {
      // A view loads its note in loadFileInternal, which Obsidian's code keeps the name of.
      if (file.path === path && (new Error().stack ?? "").includes("loadFileInternal"))
        await new Promise<void>((done) => held.neonLoads?.push(done));
      return read(file);
    };
  }, path);
}

/** How many reads `holdLoad` holds back wait now. */
function loadsHeld(): Promise<number> {
  return browser.execute(() => (window as unknown as Held).neonLoads?.length ?? 0);
}

/** Lets the reads held back go ahead, and reads no longer wait. */
async function releaseLoads(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const held = window as unknown as Held;
    delete (app.vault as { read?: unknown }).read;
    for (const done of held.neonLoads ?? []) done();
    delete held.neonLoads;
  });
}

/** What the tab `moveTab` moves shows now, as far as these tests reach into it. */
function tab(): Promise<{ file: string | null; editor: string; saved: unknown; saving: unknown }> {
  return browser.execute(() => {
    const leaf = (window as unknown as Held).neonTab as {
      view: {
        file?: { path: string } | null;
        editor: { getValue(): string };
        lastSavedData?: unknown;
        saving?: unknown;
      };
    };
    const view = leaf.view;
    return {
      file: view.file?.path ?? null,
      editor: view.editor.getValue(),
      saved: view.lastSavedData,
      saving: view.saving,
    };
  });
}

/** Lets the writes held back go ahead, and writes no longer wait. */
async function releaseWrites(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const held = window as unknown as Held;
    delete (app.vault.adapter as { write?: unknown }).write;
    for (const done of held.neonWrites ?? []) done();
    delete held.neonWrites;
  });
}

/** Closes the tab of the editor open on a note: Obsidian takes it off, then saves the note. */
async function closeTab(path: string): Promise<void> {
  await browser.executeObsidian(({ app, obsidian }, path) => {
    const leaf = app.workspace
      .getLeavesOfType("markdown")
      .find((each) => each.view instanceof obsidian.MarkdownView && each.view.file?.path === path);
    if (leaf === undefined) throw new Error(`No editor open on ${path}.`);
    leaf.detach();
  }, path);
}

/** Obsidian's mark on a note's file: true or false up to 1.12, a count of writes from 1.13. */
function marked(path: string): Promise<unknown> {
  return browser.executeObsidian(
    ({ app }, path) => (app.vault.getFileByPath(path) as unknown as { saving?: unknown }).saving,
    path,
  );
}

/** Waits until Obsidian's vault has had nothing to read or write for a moment. */
async function queueIdle(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    // Outside Obsidian's API: the last of the reads and writes its adapter does in turn.
    const adapter = app.vault.adapter as unknown as { promise?: Promise<unknown> };
    for (let round = 0; round < 3; round += 1) {
      await adapter.promise;
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    }
  });
}

/**
 * Keeps Obsidian's vault busy until `freeQueue`, as a slow disk busy with another file does: a
 * step of the queue of its adapter, outside Obsidian's API, that every read and write of the vault
 * waits behind.
 */
async function busyQueue(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const adapter = app.vault.adapter as unknown as {
      queue(work: () => Promise<unknown>): Promise<unknown>;
    };
    const held = window as unknown as Held;
    void adapter.queue(
      () =>
        new Promise<void>((done) => {
          held.neonQueue = done;
        }),
    );
  });
}

/** Lets the work `busyQueue` holds go ahead. */
async function freeQueue(): Promise<void> {
  await browser.execute(() => {
    const held = window as unknown as Held;
    held.neonQueue?.();
    delete held.neonQueue;
  });
}

/** Counts, from now, the vault's `process` calls on a note: how the sync writes into its file. */
async function watchProcess(path: string): Promise<void> {
  await browser.executeObsidian(({ app }, path) => {
    const vault = app.vault;
    const process = vault.process.bind(vault);
    const held = window as unknown as Held;
    held.neonProcessed = 0;
    vault.process = (file, change, options) => {
      if (file.path === path) held.neonProcessed = (held.neonProcessed ?? 0) + 1;
      return process(file, change, options);
    };
  }, path);
}

/** How many `process` calls `watchProcess` counted. */
function processed(): Promise<number> {
  return browser.execute(() => (window as unknown as Held).neonProcessed ?? 0);
}

/** Stops counting. */
async function unwatchProcess(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    delete (app.vault as { process?: unknown }).process;
    delete (window as unknown as Held).neonProcessed;
  });
}

/**
 * Holds back Obsidian's reading of the notes written from now on, which tells where their links
 * are, until `releaseReads`: a step of its metadata cache's queue, outside Obsidian's API, that
 * each such reading waits behind.
 */
async function holdReads(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const cache = app.metadataCache as unknown as {
      workQueue: { queue(work: () => Promise<unknown>): Promise<unknown> };
    };
    const held = window as unknown as Held;
    void cache.workQueue.queue(
      () =>
        new Promise<void>((done) => {
          held.neonReads = done;
        }),
    );
  });
}

/** Lets the readings `holdReads` holds go ahead. */
async function releaseReads(): Promise<void> {
  await browser.execute(() => {
    const held = window as unknown as Held;
    held.neonReads?.();
    delete held.neonReads;
  });
}

/** Turns the plugin off and on, as an update of it does, and waits until it loaded again. */
async function restartPlugin(): Promise<void> {
  await browser.executeObsidian(async ({ app }, id) => {
    const plugins = (
      app as unknown as {
        plugins: {
          disablePlugin(id: string): Promise<void>;
          enablePlugin(id: string): Promise<void>;
        };
      }
    ).plugins;
    await plugins.disablePlugin(id);
    await plugins.enablePlugin(id);
  }, PLUGIN);
  await pluginLoaded();
}

describe("a note open in the editor, before Obsidian saves it", function () {
  let neon: Seed;
  let proxy: NeonProxy;

  before(async function () {
    neon = await seed();
    proxy = await NeonProxy.start();
    await connect(proxy.url, neon.bea.token, [neon.workspace]);
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
  });

  after(async function () {
    await proxy.close();
  });

  /**
   * Types into a note while a teammate appends a paragraph to its page, then closes its tab while
   * another plugin holds Obsidian's write of the typed text back before Obsidian's queue: the
   * note is marked as being written, and the queue has nothing to do. Does `meanwhile`, syncs,
   * lets the write go, and syncs twice more. The note waits at the first sync, as nothing of it
   * is surely the note's, and the second takes in both the typed text and the paragraph.
   */
  async function closeHeld(
    path: string,
    page: string,
    meanwhile: () => Promise<void>,
  ): Promise<void> {
    const note = await show(path);
    // Not left marked by two writes at once, as Obsidian 1.12 and earlier may leave a note.
    const mark = await marked(path);
    assert.ok(mark === false || mark === 0, `${path} is marked: ${String(mark)}`);
    const line = note.split("\n").find((each) => each.trim() !== "") ?? "";
    await hold(path);
    try {
      await cursorAfter(path, line);
      await type(" Typed before closing.", 20);
      const typed = (await editorText(path))!;
      await neon.mate.client.editMarkdown(page, {
        operations: [{ op: "append", markdown: "The mate's late paragraph." }],
      });
      await until(
        async () => (await viewData(path)) === typed,
        "Obsidian did not take the typed text as its view's data.",
      );
      await holdWrites(path);
      await closeTab(path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      await meanwhile();
      await queueIdle();
      const first = await sync();
      const { waiting, why } = await browser.executeObsidian(({ plugins }, path) => {
        const result = plugins.neonTeamspace.ui?.state.last?.result;
        return {
          waiting: result?.waiting ?? [],
          why: result?.saving.find((note) => note.path === path)?.why ?? null,
        };
      }, path);
      const during = await read(path);
      await releaseWrites();
      await until(async () => (await read(path)) === typed, "Obsidian did not write the note.");
      const second = await sync();
      const third = await sync();
      assert.deepEqual(
        {
          first: [first.errors, first.pushed, first.pulled, first.conflicts],
          waiting: waiting.includes(path),
          why,
          during: during?.includes("The mate's late paragraph."),
          second: [second.errors, second.conflicts],
          third: [third.errors, third.pushed, third.pulled, third.conflicts],
        },
        {
          first: [[], [], [], []],
          waiting: true,
          // Up to 1.12 the sync cannot tell the mark from one two writes left, and says so.
          why: (await before113()) ? "marked" : "saving",
          during: false,
          second: [[], []],
          third: [[], [], [], []],
        },
      );
      for (const each of [await text(neon.mate, page), (await read(path))!]) {
        assert.ok(each.includes(`${line} Typed before closing.`), each);
        assert.equal(each.split("The mate's late paragraph.").length, 2, each);
      }
    } finally {
      await releaseWrites();
      await release(path);
    }
  }

  it("sends the text the person typed", async function () {
    const path = neon.paths.q1;
    const note = await show(path);
    await hold(path);
    try {
      await cursorAfter(path, "Quarter one.");
      await type(" Typed now.", 20);
      const typed = (await editorText(path))!;
      await until(
        async () => (await viewData(path)) === typed,
        "Obsidian did not take the typed text as its view's data.",
      );
      const outcome = await sync();
      assert.deepEqual(
        {
          errors: outcome.errors,
          pushed: outcome.pushed,
          conflicts: outcome.conflicts,
          file: await read(path),
        },
        { errors: [], pushed: [{ kind: "merged", path }], conflicts: [], file: note },
      );
      assert.ok((await text(neon.mate, neon.pages.q1)).includes("Quarter one. Typed now."));
      assert.equal(await editorText(path), typed);
    } finally {
      await release(path);
    }
    await until(
      async () => (await read(path))?.includes("Typed now.") === true,
      "Obsidian did not save the note.",
    );
  });

  it("keeps no copy at a sync right after a pull into the note", async function () {
    const path = neon.paths.handbook;
    const note = await show(path);
    await edit(
      neon.mate,
      neon.pages.handbook,
      "How the team works.",
      "How the team works, together.",
    );
    await hold(path);
    let pulled = "";
    try {
      const pull = await sync("pull");
      assert.deepEqual([pull.errors, pull.pulled], [[], [{ kind: "updated", path }]]);
      pulled = (await editorText(path))!;
      assert.ok(pulled.includes("How the team works, together."), pulled);
      await until(
        async () => (await viewData(path)) === pulled,
        "Obsidian did not take the pulled text as its view's data.",
      );
      const again = await sync();
      assert.deepEqual(
        {
          errors: again.errors,
          pulled: again.pulled,
          pushed: again.pushed,
          conflicts: again.conflicts,
          editor: await editorText(path),
          file: await read(path),
        },
        { errors: [], pulled: [], pushed: [], conflicts: [], editor: pulled, file: note },
      );
    } finally {
      await release(path);
    }
    await until(async () => (await read(path)) === pulled, "Obsidian did not save the note.");
    const last = await sync();
    assert.deepEqual([last.errors, last.pulled, last.pushed, last.conflicts], [[], [], [], []]);
  });

  it("keeps no copy at a sync while Obsidian writes a note the sync wrote through its editor", async function () {
    const path = neon.paths.january;
    const note = await show(path);
    await edit(neon.mate, neon.pages.january, "Month one.", "Month one, planned.");
    await hold(path);
    let pulled = "";
    try {
      const pull = await sync("pull");
      assert.deepEqual([pull.errors, pull.pulled], [[], [{ kind: "updated", path }]]);
      pulled = (await editorText(path))!;
      assert.ok(pulled.includes("Month one, planned."), pulled);
      // Obsidian saves the note, and its write waits while a sync runs.
      await holdWrites(path);
      await startSave(path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      const saving = await browser.executeObsidian(async ({ app, obsidian }, path) => {
        for (const leaf of app.workspace.getLeavesOfType("markdown")) {
          const view = leaf.view;
          if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
          const inside = view as unknown as { lastSavedData?: unknown; saving?: unknown };
          return {
            saved: inside.lastSavedData,
            saving: inside.saving === true,
            file: await app.vault.adapter.read(path),
          };
        }
        return null;
      }, path);
      assert.deepEqual(saving, { saved: pulled, saving: true, file: note });
      const again = await sync();
      assert.deepEqual(
        {
          errors: again.errors,
          pulled: again.pulled,
          pushed: again.pushed,
          conflicts: again.conflicts,
        },
        { errors: [], pulled: [], pushed: [], conflicts: [] },
      );
    } finally {
      await releaseWrites();
      await release(path);
    }
    await until(async () => (await read(path)) === pulled, "Obsidian did not save the note.");
    const last = await sync();
    assert.deepEqual([last.errors, last.pulled, last.pushed, last.conflicts], [[], [], [], []]);
  });

  it("sends nothing of an editor Obsidian emptied to leave its note, when the write failed", async function () {
    const path = neon.paths.palette;
    const other = neon.paths.handbook;
    const note = await show(path);
    const page = await text(neon.mate, neon.pages.palette);
    await hold(path);
    try {
      await cursorAfter(path, "The colours we use.");
      await type(" Typed now.", 20);
      const typed = (await editorText(path))!;
      // The tab moves to another note, and Obsidian's write of this one fails, as on a full disk.
      const left = await browser.executeObsidian(
        async ({ app, obsidian }, path, other) => {
          const vault = app.vault;
          const modify = vault.modify.bind(vault);
          vault.modify = (file, data, options) =>
            file.path === path
              ? Promise.reject(new Error("ENOSPC: no space left on device"))
              : modify(file, data, options);
          try {
            const leaf = app.workspace
              .getLeavesOfType("markdown")
              .find(
                (each) =>
                  each.view instanceof obsidian.MarkdownView && each.view.file?.path === path,
              );
            if (leaf === undefined) throw new Error(`No editor open on ${path}.`);
            await leaf.openFile(vault.getFileByPath(other)!).catch(() => undefined);
            const view = leaf.view as unknown as {
              file?: { path: string } | null;
              data?: unknown;
              editor: { getValue(): string };
            };
            return {
              file: view.file?.path ?? null,
              editor: view.editor.getValue(),
              data: view.data ?? null,
            };
          } finally {
            delete (vault as { modify?: unknown }).modify;
          }
        },
        path,
        other,
      );
      const since = proxy.seen.length;
      const outcome = await sync();
      const result = {
        errors: outcome.errors,
        pushed: outcome.pushed.filter((change) => change.path === path),
        sent: proxy.seen
          .slice(since)
          .filter((request) => !request.startsWith("GET ") && request.includes(neon.pages.palette)),
        file: await read(path),
      };
      const now = await text(neon.mate, neon.pages.palette);
      if (await before115()) {
        // Emptied before the write, and left so on the note: the file is the note, unchanged.
        assert.deepEqual(left, { file: path, editor: "", data: null });
        assert.deepEqual(result, { errors: [], pushed: [], sent: [], file: note });
        assert.equal(now, page);
      } else {
        // Obsidian 1.15 empties the editor once the write is done: the typed text is the note's.
        assert.deepEqual(left, { file: path, editor: typed, data: typed });
        assert.deepEqual([result.errors, result.pushed], [[], [{ kind: "merged", path }]]);
        assert.ok(now.includes("The colours we use. Typed now."), now);
      }
    } finally {
      // The note's text back in an editor left empty, which Obsidian would save over the file.
      await browser.executeObsidian(async ({ app, obsidian }, path) => {
        for (const leaf of app.workspace.getLeavesOfType("markdown")) {
          const view = leaf.view;
          if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
          if ((view as unknown as { data?: unknown }).data === null)
            view.editor.setValue(await app.vault.read(view.file));
        }
      }, path);
      await until(
        async () => (await viewData(path)) !== null,
        "Obsidian did not take the editor's text as its view's data.",
      );
      await release(path);
      await clearNotices();
    }
  });

  it("keeps no copy when a tab moves on as Obsidian writes a note the sync merges into", async function () {
    const path = neon.paths.roadmap;
    const other = neon.paths.q1;
    await show(path);
    await hold(path);
    try {
      await insert(path, "The second goal is calm.", "\n\nA typed paragraph.");
      await edit(
        neon.mate,
        neon.pages.roadmap,
        "The first goal is speed.",
        "The first goal is speed, always.",
      );
      // The tab moves to another note at once: Obsidian writes the note it leaves, which waits
      // while a sync runs.
      await holdWrites(path);
      await moveTab(path, other);
      await until(writesHeld, "Obsidian did not start writing the note.");
      const first = await sync();
      await releaseWrites();
      await moved(other);
      await until(
        async () => (await read(path))?.includes("A typed paragraph.") === true,
        "Obsidian did not save the note.",
      );
      const second = await sync();
      const third = await sync();
      assert.deepEqual(
        [first, second, third].map((outcome) => [outcome.errors, outcome.conflicts]),
        [
          [[], []],
          [[], []],
          [[], []],
        ],
      );
      for (const each of [(await read(path))!, await text(neon.mate, neon.pages.roadmap)]) {
        assert.ok(each.includes("The first goal is speed, always."), each);
        assert.equal(each.split("A typed paragraph.").length, 2, each);
      }
    } finally {
      await releaseWrites();
      await release(path);
    }
  });

  it("keeps no copy when a tab moves on after a sync merged into a note being saved", async function () {
    const path = neon.paths.handbook;
    const other = neon.paths.january;
    await show(path);
    await hold(path);
    try {
      await insert(path, "together.", "\n\nA typed paragraph.");
      await edit(
        neon.mate,
        neon.pages.handbook,
        "How the team works, together.",
        "How the whole team works, together.",
      );
      // Obsidian saves the note, as it does 2 s after the last change, and the write waits while
      // a sync runs; then the tab moves to another note before the write is done.
      await holdWrites(path);
      await startSave(path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      const first = await sync();
      await moveTab(path, other);
      await browser.pause(300);
      await releaseWrites();
      await moved(other);
      await until(
        async () => (await read(path))?.includes("A typed paragraph.") === true,
        "Obsidian did not save the note.",
      );
      const second = await sync();
      const third = await sync();
      assert.deepEqual(
        [first, second, third].map((outcome) => [outcome.errors, outcome.conflicts]),
        [
          [[], []],
          [[], []],
          [[], []],
        ],
      );
      for (const each of [(await read(path))!, await text(neon.mate, neon.pages.handbook)]) {
        assert.ok(each.includes("How the whole team works, together."), each);
        assert.equal(each.split("A typed paragraph.").length, 2, each);
      }
    } finally {
      await releaseWrites();
      await release(path);
    }
  });

  it("takes no other note's text for the note a tab moves to while it saves", async function () {
    const path = neon.paths.q1;
    const other = neon.paths.handbook;
    await show(path);
    const otherNote = (await read(other))!;
    const otherPage = await text(neon.mate, neon.pages.handbook);
    await hold(path);
    try {
      const typed = await insert(path, "Quarter one.", " Typed in Q1.");
      // Obsidian saves the note, and the write waits; meanwhile the tab moves to another note,
      // whose read as the tab loads it waits too, as on slow storage.
      await holdWrites(path);
      await holdLoad(other);
      await startSave(path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      await moveTab(path, other);
      if (await before115()) {
        // On the other note at once, still writing this one, whose text its editor holds.
        await until(async () => (await loadsHeld()) > 0, "The tab did not load the other note.");
        assert.deepEqual(await tab(), { file: other, editor: typed, saved: typed, saving: true });
      } else {
        // Obsidian 1.15 stays on the note until its write is done.
        await browser.pause(300);
        assert.equal((await tab()).file, path);
      }
      const since = proxy.seen.length;
      const local = await localChanges();
      const first = await sync();
      assert.deepEqual(
        {
          local: local.changes.filter((change) => change.path === other),
          errors: first.errors,
          conflicts: first.conflicts,
          pushed: first.pushed.filter((change) => change.path === other),
          sent: proxy.seen
            .slice(since)
            .filter(
              (request) => !request.startsWith("GET ") && request.includes(neon.pages.handbook),
            ),
          page: await text(neon.mate, neon.pages.handbook),
          file: await read(other),
        },
        {
          local: [],
          errors: [],
          conflicts: [],
          pushed: [],
          sent: [],
          page: otherPage,
          file: otherNote,
        },
      );
      await releaseLoads();
      await releaseWrites();
      await moved(other);
      await until(async () => (await read(path)) === typed, "Obsidian did not save the note.");
      const last = await sync();
      assert.deepEqual([last.errors, last.conflicts], [[], []]);
      assert.ok((await text(neon.mate, neon.pages.q1)).includes("Quarter one. Typed in Q1."));
      assert.equal(await text(neon.mate, neon.pages.handbook), otherPage);
      assert.equal(await read(other), otherNote);
    } finally {
      await releaseLoads();
      await releaseWrites();
      await release(path);
    }
  });

  it("keeps no copy at a sync while Obsidian writes a note the sync pulled into, its tab closed", async function () {
    const path = neon.paths.january;
    const note = await show(path);
    await edit(neon.mate, neon.pages.january, "Month one, planned.", "Month one, planned well.");
    await hold(path);
    try {
      const pull = await sync("pull");
      assert.deepEqual([pull.errors, pull.pulled], [[], [{ kind: "updated", path }]]);
      const pulled = (await editorText(path))!;
      assert.ok(pulled.includes("Month one, planned well."), pulled);
      // The tab closes: Obsidian takes it off the workspace, then writes the note, which waits
      // while a sync runs.
      await holdWrites(path);
      await browser.executeObsidian(({ app, obsidian }, path) => {
        const leaf = app.workspace
          .getLeavesOfType("markdown")
          .find(
            (each) => each.view instanceof obsidian.MarkdownView && each.view.file?.path === path,
          );
        if (leaf === undefined) throw new Error(`No editor open on ${path}.`);
        leaf.detach();
      }, path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      assert.deepEqual([await editorText(path), await read(path)], [null, note]);
      const first = await sync();
      await releaseWrites();
      await until(async () => (await read(path)) === pulled, "Obsidian did not save the note.");
      const second = await sync();
      assert.deepEqual(
        [first, second].map((outcome) => [outcome.errors, outcome.pushed, outcome.conflicts]),
        [
          [[], [], []],
          [[], [], []],
        ],
      );
      assert.ok((await text(neon.mate, neon.pages.january)).includes("Month one, planned well."));
    } finally {
      await releaseWrites();
      await release(path);
    }
  });

  it("keeps no copy at a sync while Obsidian writes a note the sync pulled into, its tab moved on", async function () {
    const path = neon.paths.palette;
    const other = neon.paths.roadmap;
    await show(path);
    await edit(neon.mate, neon.pages.palette, "The colours we use", "The colours we all use");
    await hold(path);
    try {
      const pull = await sync("pull");
      assert.deepEqual([pull.errors, pull.pulled], [[], [{ kind: "updated", path }]]);
      const pulled = (await editorText(path))!;
      assert.ok(pulled.includes("The colours we all use"), pulled);
      // The tab moves to another note: Obsidian writes the note it leaves, which waits while a
      // sync runs. Before 1.15 the editor is emptied first, and the view forgets what it read.
      await holdWrites(path);
      await moveTab(path, other);
      await until(writesHeld, "Obsidian did not start writing the note.");
      const first = await sync();
      await releaseWrites();
      await moved(other);
      await until(async () => (await read(path)) === pulled, "Obsidian did not save the note.");
      const second = await sync();
      assert.deepEqual(
        [first, second].map((outcome) => [outcome.errors, outcome.pushed, outcome.conflicts]),
        [
          [[], [], []],
          [[], [], []],
        ],
      );
      assert.ok((await text(neon.mate, neon.pages.palette)).includes("The colours we all use"));
    } finally {
      await releaseWrites();
      await release(path);
    }
  });

  it("sends typed text once Obsidian wrote it, its tab closed meanwhile, with a teammate's paragraph, and no copy", async function () {
    const path = neon.paths.q1;
    const note = await show(path);
    await hold(path);
    try {
      await cursorAfter(path, "Quarter one.");
      await type(" Typed before closing.", 20);
      const typed = (await editorText(path))!;
      await neon.mate.client.editMarkdown(neon.pages.q1, {
        operations: [{ op: "append", markdown: "The mate's paragraph." }],
      });
      await until(
        async () => (await viewData(path)) === typed,
        "Obsidian did not take the typed text as its view's data.",
      );
      // The tab closes: Obsidian takes it off the workspace, then writes the typed text, which
      // waits while a sync runs. Neither the editor nor the file holds the note meanwhile.
      await holdWrites(path);
      await browser.executeObsidian(({ app, obsidian }, path) => {
        const leaf = app.workspace
          .getLeavesOfType("markdown")
          .find(
            (each) => each.view instanceof obsidian.MarkdownView && each.view.file?.path === path,
          );
        if (leaf === undefined) throw new Error(`No editor open on ${path}.`);
        leaf.detach();
      }, path);
      await until(writesHeld, "Obsidian did not start writing the note.");
      const since = proxy.seen.length;
      const first = await sync();
      const waiting = await browser.executeObsidian(({ plugins }) => [
        ...(plugins.neonTeamspace.ui?.state.last?.result.waiting ?? []),
      ]);
      const sent = proxy.seen
        .slice(since)
        .filter((request) => !request.startsWith("GET ") && request.includes(neon.pages.q1));
      const during = await read(path);
      await releaseWrites();
      await until(async () => (await read(path)) === typed, "Obsidian did not write the note.");
      const second = await sync();
      const third = await sync();
      assert.deepEqual(
        {
          first: [first.errors, first.pushed, first.pulled, first.conflicts],
          waiting: waiting.includes(path),
          sent,
          during,
          second: [second.errors, second.conflicts],
          third: [third.errors, third.pushed, third.pulled, third.conflicts],
        },
        {
          first: [[], [], [], []],
          waiting: true,
          sent: [],
          during: note,
          second: [[], []],
          third: [[], [], [], []],
        },
      );
      for (const each of [await text(neon.mate, neon.pages.q1), (await read(path))!]) {
        assert.ok(each.includes("Quarter one. Typed before closing."), each);
        assert.equal(each.split("The mate's paragraph.").length, 2, each);
      }
    } finally {
      await releaseWrites();
      await release(path);
    }
  });

  it("leaves a note alone while its closed tab's write waits to join Obsidian's queue, though another write of it ends", async function () {
    const path = neon.paths.handbook;
    // Another write of the note has its turn and ends meanwhile, as a front matter edit's, or
    // Obsidian's rewrite of its links.
    await closeHeld(path, neon.pages.handbook, async () => {
      await browser.executeObsidian(async ({ app }, path) => {
        await app.fileManager.processFrontMatter(
          app.vault.getFileByPath(path)!,
          (front: Record<string, unknown>) => {
            front.tags = ["team"];
          },
        );
      }, path);
    });
  });

  it("leaves a note alone while its closed tab's write waits to join Obsidian's queue, as the plugin starts again", async function () {
    // The plugin is turned off and on meanwhile, as an update of it does.
    await closeHeld(neon.paths.palette, neon.pages.palette, restartPlugin);
  });

  it("writes nothing into a note whose closed tab's save waits for Obsidian's busy vault, and loses no teammate's paragraph", async function () {
    const path = neon.paths.q1;
    const page = neon.pages.q1;
    const note = await show(path);
    const mark = await marked(path);
    assert.ok(mark === false || mark === 0, `${path} is marked: ${String(mark)}`);
    const line = note.split("\n").find((each) => each.trim() !== "") ?? "";
    await neon.mate.client.editMarkdown(page, {
      operations: [{ op: "append", markdown: "The mate's queued paragraph." }],
    });
    // The sync reads the note, as its editor has it, then waits for Neon's page.
    const late = proxy.hold(route("GET", new RegExp(`/pages/${page}/markdown`)));
    await hold(path);
    try {
      await startSync();
      await until(async () => late.count() > 0, "The sync did not read the page.");
      // Meanwhile the person types, and closes the tab while the vault is busy with other work:
      // the tab's save waits for that work before it marks the note, or joins the queue.
      await cursorAfter(path, line);
      await type(" Typed as the sync ran.", 20);
      const typed = (await editorText(path))!;
      await until(
        async () => (await viewData(path)) === typed,
        "Obsidian did not take the typed text as its view's data.",
      );
      await busyQueue();
      await closeTab(path);
      const closed = { editor: await editorText(path), mark: await marked(path) };
      await watchProcess(path);
      late.release();
      // A write of the sync's into the file joins the queue at once, ahead of the save.
      await browser
        .waitUntil(async () => (await processed()) > 0, { timeout: 2_000 })
        .catch(() => {
          // None: the sync waits for the vault.
        });
      const busyWrites = await processed();
      await freeQueue();
      const first = await finished();
      const waiting = await browser.executeObsidian(({ plugins }) => [
        ...(plugins.neonTeamspace.ui?.state.last?.result.waiting ?? []),
      ]);
      await queueIdle();
      const during = await read(path);
      const second = await sync();
      const third = await sync();
      for (const each of [await text(neon.mate, page), (await read(path))!]) {
        assert.ok(each.includes(`${line} Typed as the sync ran.`), each);
        assert.equal(each.split("The mate's queued paragraph.").length, 2, each);
      }
      assert.deepEqual(
        {
          closed,
          busyWrites,
          first: [first.errors, first.pushed, first.pulled, first.conflicts],
          waiting: waiting.includes(path),
          during,
          second: [second.errors, second.conflicts],
          third: [third.errors, third.pushed, third.pulled, third.conflicts],
        },
        {
          closed: { editor: null, mark: (await before113()) ? false : 0 },
          busyWrites: 0,
          first: [[], [], [], []],
          waiting: true,
          // Obsidian's save, and nothing of the sync's.
          during: typed,
          second: [[], []],
          third: [[], [], [], []],
        },
      );
    } finally {
      late.release();
      await freeQueue();
      await unwatchProcess();
      await release(path);
    }
  });

  it("rewrites a link in a note of the person's own that its closed tab's save moved, as a teammate renames the page it names", async function () {
    const page = (
      await neon.mate.client.createPage(
        neon.workspace,
        { teamspace_id: neon.general },
        { title: "Glossary", markdown: "Words we use.\n" },
      )
    ).id;
    const pulled = await sync();
    assert.deepEqual(pulled.errors, []);
    const path = `${neon.paths.root}/General/Glossary.md`;
    const renamed = `${neon.paths.root}/General/Terms.md`;
    const mine = "Mine/Links.md";
    await browser.executeObsidian(async ({ app }, mine) => {
      if (app.vault.getFolderByPath("Mine") === null) await app.vault.createFolder("Mine");
      await app.vault.create(mine, "See [[Glossary]].\n");
    }, mine);
    await until(
      () =>
        browser.executeObsidian(
          ({ app }, mine, path) => app.metadataCache.resolvedLinks[mine]?.[path] !== undefined,
          mine,
          path,
        ),
      "Obsidian did not resolve the link.",
    );
    await show(mine);
    await hold(mine);
    try {
      // The person types above the link, and closes the tab while the vault is busy: its save
      // waits for the vault, and Obsidian reads the note again only after the sync reached it.
      const typed = await insert(mine, "", "Typed first. ");
      await until(
        async () => (await viewData(mine)) === typed,
        "Obsidian did not take the typed text as its view's data.",
      );
      await neon.mate.client.renamePage(page, "Terms");
      await holdReads();
      await busyQueue();
      await closeTab(mine);
      await watchProcess(mine);
      await startSync();
      await freeQueue();
      await until(async () => (await processed()) > 0, "The sync did not rewrite the links.");
      const saved = await read(mine);
      await releaseReads();
      const first = await finished();
      const second = await sync();
      assert.deepEqual(
        {
          saved,
          first: [first.errors, first.pulled],
          rewrites: await processed(),
          note: await read(mine),
          moved: [await read(path), (await read(renamed)) !== null],
          second: [second.errors, second.pulled, second.pushed],
        },
        {
          saved: typed,
          first: [[], [{ kind: "renamed", path: renamed }]],
          // Once where Obsidian last read the link, which it no longer is, then once it read
          // the note again.
          rewrites: 2,
          note: "Typed first. See [[Terms]].\n",
          moved: [null, true],
          second: [[], [], []],
        },
      );
    } finally {
      await releaseReads();
      await freeQueue();
      await unwatchProcess();
      await release(mine);
    }
  });

  it("rewrites a link in a note of the person's own that begins with a byte-order mark, as a teammate renames the page it names", async function () {
    const page = (
      await neon.mate.client.createPage(
        neon.workspace,
        { teamspace_id: neon.general },
        { title: "Index", markdown: "Where things are.\n" },
      )
    ).id;
    const pulled = await sync();
    assert.deepEqual(pulled.errors, []);
    const path = `${neon.paths.root}/General/Index.md`;
    const mine = "Mine/Marked.md";
    await browser.executeObsidian(async ({ app }, mine) => {
      if (app.vault.getFolderByPath("Mine") === null) await app.vault.createFolder("Mine");
      await app.vault.create(mine, "\uFEFFSee [[Index]].\n");
    }, mine);
    await until(
      () =>
        browser.executeObsidian(
          ({ app }, mine, path) => app.metadataCache.resolvedLinks[mine]?.[path] !== undefined,
          mine,
          path,
        ),
      "Obsidian did not resolve the link.",
    );
    await neon.mate.client.renamePage(page, "Contents");
    const moved = await sync();
    // As the file has it: Obsidian's vault reads a note without the mark.
    const file = await browser.executeObsidian(
      ({ app }, mine) => app.vault.adapter.read(mine),
      mine,
    );
    assert.deepEqual(
      { errors: moved.errors, file },
      { errors: [], file: "\uFEFFSee [[Contents]].\n" },
    );
  });
});
