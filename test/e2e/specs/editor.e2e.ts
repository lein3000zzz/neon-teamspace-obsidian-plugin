/**
 * A note open in the editor, read and written by a sync before Obsidian saves it. Obsidian takes
 * an editor's text as its view's data 10 ms after each change to it, the person's typing or the
 * sync's, and saves it to the file 2 s after the last; meanwhile the editor's text is the note's,
 * which a sync sends, and writes through. As Obsidian saves it, it takes the editor's text as
 * written before the file has it. Each test holds back Obsidian's saves of the note while it
 * syncs, so that the editor's text is not in the file yet, however long the sync takes.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, seed, text, type Seed } from "../support/neon";
import {
  connect,
  cursorAfter,
  editorText,
  openNote,
  read,
  sync,
  type,
  until,
} from "../support/obsidian";
import { NeonProxy } from "../support/proxy";

/** A markdown view, as far as these tests reach into it beyond Obsidian's API. */
interface Inside {
  requestSave: () => void;
  dirty?: boolean;
  /** Obsidian's own `requestSave`, while the tests hold it back. */
  neonHeld?: () => void;
}

/** What the window keeps of the writes of a note held back: each one's go-ahead. */
interface Held {
  neonWrites?: Array<() => void>;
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
      return;
    }
    throw new Error(`No editor open on ${path}.`);
  }, path);
}

/** Lets Obsidian save the editor open on a note again, and saves it. */
async function release(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof obsidian.MarkdownView) || view.file?.path !== path) continue;
      const inside = view as unknown as Inside;
      if (inside.neonHeld !== undefined) inside.requestSave = inside.neonHeld;
      delete inside.neonHeld;
      await view.save();
      return;
    }
  }, path);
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

/** Holds back each write of a note to its file through the vault, as a slow disk would. */
async function holdWrites(path: string): Promise<void> {
  await browser.executeObsidian(({ app }, path) => {
    const vault = app.vault;
    const modify = vault.modify.bind(vault);
    const held = window as unknown as Held;
    held.neonWrites = [];
    vault.modify = async (file, data, options) => {
      if (file.path === path) await new Promise<void>((done) => held.neonWrites?.push(done));
      return modify(file, data, options);
    };
  }, path);
}

/** Lets the writes held back go ahead, and writes no longer wait. */
async function releaseWrites(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    const held = window as unknown as Held;
    delete (app.vault as { modify?: unknown }).modify;
    for (const done of held.neonWrites ?? []) done();
    delete held.neonWrites;
  });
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
      await until(
        () => browser.execute(() => ((window as unknown as Held).neonWrites?.length ?? 0) > 0),
        "Obsidian did not start writing the note.",
      );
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
});
