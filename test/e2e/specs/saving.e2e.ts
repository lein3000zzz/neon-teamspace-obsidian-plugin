/**
 * A note Obsidian marks as being written, outside its API, as the sync reads the mark to leave a
 * note alone while Obsidian writes it. From Obsidian 1.13 the mark counts the writes under way.
 * Up to 1.12 each write sets it, and puts back once done what it found there: two writes of one
 * note that overlap leave it set for good, as when another plugin stamps the note's front matter
 * as Obsidian saves it. Such a note still syncs, once the plugin saw the two writes; one the sync
 * cannot tell about waits, and the panel says why.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { seed, text, type Seed } from "../support/neon";
import {
  connect,
  cursorAfter,
  editorText,
  openNote,
  openPanel,
  panelRows,
  read,
  sync,
  type,
  until,
  version,
} from "../support/obsidian";
import { NeonProxy } from "../support/proxy";
import { STAMP, type StampPlugin } from "../support/stamp";

/** Opens a note in the editor, and waits until it shows the note's text. */
async function show(path: string): Promise<void> {
  await openNote(path);
  const note = await read(path);
  if (note === null) throw new Error(`No note at ${path}.`);
  await until(async () => (await editorText(path)) === note, "The editor did not show the note.");
}

/** Turns the plugin stamp on, for the notes at `paths`. */
async function stampOn(paths: string[]): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, id, paths) => {
      const plugins = (
        app as unknown as {
          plugins: { enablePlugin(id: string): Promise<void>; plugins: Record<string, unknown> };
        }
      ).plugins;
      await plugins.enablePlugin(id);
      const stamp = plugins.plugins[id] as StampPlugin | undefined;
      if (stamp === undefined) throw new Error("The plugin stamp did not load.");
      stamp.paths = new Set(paths);
    },
    STAMP,
    paths,
  );
}

async function stampOff(): Promise<void> {
  await browser.executeObsidian(async ({ app }, id) => {
    await (
      app as unknown as { plugins: { disablePlugin(id: string): Promise<void> } }
    ).plugins.disablePlugin(id);
  }, STAMP);
}

/** How many stamps the plugin stamp began, and how many it is writing now. */
function stamps(): Promise<{ stamped: number; writing: number }> {
  return browser.executeObsidian(({ app }, id) => {
    const stamp = (app as unknown as { plugins: { plugins: Record<string, unknown> } }).plugins
      .plugins[id] as StampPlugin | undefined;
    return { stamped: stamp?.stamped ?? 0, writing: stamp?.stamping.size ?? 0 };
  }, STAMP);
}

/** Saves the editor open on a note, as Obsidian does 2 s after the last change. */
async function saveNow(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app, obsidian }, path) => {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof obsidian.MarkdownView && view.file?.path === path) {
        await view.save();
        return;
      }
    }
    throw new Error(`No editor open on ${path}.`);
  }, path);
}

/** Obsidian's mark on a note's file: true or false up to 1.12, a count of writes from 1.13. */
function marked(path: string): Promise<unknown> {
  return browser.executeObsidian(
    ({ app }, path) => (app.vault.getFileByPath(path) as unknown as { saving?: unknown }).saving,
    path,
  );
}

/** Sets Obsidian's mark on a note's file. */
async function mark(path: string, value: boolean | number): Promise<void> {
  await browser.executeObsidian(
    ({ app }, path, value) => {
      (app.vault.getFileByPath(path) as unknown as { saving: unknown }).saving = value;
    },
    path,
    value,
  );
}

/** The notes the last sync left for the next. */
function waiting(): Promise<string[]> {
  return browser.executeObsidian(({ plugins }) => [
    ...(plugins.neonTeamspace.ui?.state.last?.result.waiting ?? []),
  ]);
}

/** The detail line of each note the panel lists as waiting. */
function waitingDetails(): Promise<string[]> {
  return browser.execute(() => {
    const toggle = document.querySelector(
      '.neon-teamspace-panel [data-neon-key="section:waiting"]',
    );
    const body = toggle
      ?.closest(".neon-teamspace-section")
      ?.querySelector(".neon-teamspace-section-body");
    return [...(body?.querySelectorAll(".neon-teamspace-row .neon-teamspace-detail") ?? [])].map(
      (detail) => detail.textContent ?? "",
    );
  });
}

/** Whether the Obsidian running marks a file as being written with true or false. */
async function before113(): Promise<boolean> {
  const [major = 0, minor = 0] = (await version()).split(".").map(Number);
  return major < 1 || (major === 1 && minor < 13);
}

describe("a note Obsidian marks as being written", function () {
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

  it("still syncs when another plugin stamps it as Obsidian saves it", async function () {
    const path = neon.paths.handbook;
    await show(path);
    await stampOn([path]);
    try {
      await cursorAfter(path, "How the team works.");
      await type(" Typed, then stamped.", 20);
      // Obsidian saves the note; the stamp's write begins before Obsidian's is done.
      await saveNow(path);
      await until(async () => {
        const { stamped, writing } = await stamps();
        return stamped > 0 && writing === 0 && (await read(path))?.includes("updated:") === true;
      }, "The note was not stamped.");
      // Up to 1.12 the two writes leave the note marked as being written, for good.
      assert.equal(await marked(path), (await before113()) ? true : 0);

      const first = await sync();
      const firstWaiting = await waiting();
      const firstPage = await text(neon.mate, neon.pages.handbook);

      // Typed in again, and stamped again as Obsidian saves it, while a teammate adds a paragraph.
      const { stamped } = await stamps();
      await neon.mate.client.editMarkdown(neon.pages.handbook, {
        operations: [{ op: "append", markdown: "The mate's paragraph." }],
      });
      await cursorAfter(path, "Typed, then stamped.");
      await type(" Again.", 20);
      await saveNow(path);
      await until(async () => {
        const now = await stamps();
        return now.stamped > stamped && now.writing === 0;
      }, "The note was not stamped again.");
      const second = await sync();
      const secondWaiting = await waiting();
      const page = await text(neon.mate, neon.pages.handbook);
      assert.deepEqual(
        [first, second].map((outcome, at) => ({
          errors: outcome.errors,
          pushed: outcome.pushed,
          conflicts: outcome.conflicts,
          waiting: at === 0 ? firstWaiting : secondWaiting,
        })),
        [
          { errors: [], pushed: [{ kind: "merged", path }], conflicts: [], waiting: [] },
          { errors: [], pushed: [{ kind: "merged", path }], conflicts: [], waiting: [] },
        ],
      );
      assert.ok(firstPage.includes("How the team works. Typed, then stamped."), firstPage);
      assert.ok(page.includes("Typed, then stamped. Again."), page);
      assert.ok(page.includes("The mate's paragraph."), page);
      await until(
        async () => (await editorText(path))?.includes("The mate's paragraph.") === true,
        "The teammate's paragraph did not reach the note.",
      );
    } finally {
      await stampOff();
    }
  });

  it("waits, and the panel says why, while the sync cannot tell whether Obsidian writes it", async function () {
    const path = neon.paths.roadmap;
    const old = await before113();
    // Marked as being written, with nothing writing it that the plugin sees: up to 1.12, as two
    // writes that overlapped before it started leave a note, or a write another plugin holds
    // back before Obsidian's queue; from 1.13, as a write under way leaves it.
    await mark(path, old ? true : 1);
    try {
      await openPanel();
      const first = await sync();
      assert.ok((await waiting()).includes(path), JSON.stringify(await waiting()));
      assert.deepEqual(
        [first.errors, first.pushed.filter((change) => change.path === path)],
        [[], []],
      );
      await until(
        async () => (await panelRows("waiting")).length > 0,
        "The panel does not list the note.",
      );
      assert.deepEqual(
        (await panelRows("waiting")).map((row) => row.name),
        ["Roadmap"],
      );
      const [detail = ""] = await waitingDetails();
      assert.match(
        detail,
        old ? /still marks this note as being saved/ : /Obsidian was saving this note/,
      );

      if (old) {
        // Obsidian saves the note again: that write puts back the mark it found, which tells
        // nothing of how the mark came, and the note still waits.
        await browser.executeObsidian(async ({ app }, path) => {
          const file = app.vault.getFileByPath(path)!;
          await app.vault.modify(file, `${await app.vault.read(file)}\nA line saved later.\n`);
        }, path);
        assert.equal(await marked(path), true);
        const again = await sync();
        assert.ok((await waiting()).includes(path), JSON.stringify(await waiting()));
        assert.deepEqual(
          [again.errors, again.pushed.filter((change) => change.path === path)],
          [[], []],
        );
      }
      // The mark goes, as when the write is done, or Obsidian starts again with its files anew.
      await mark(path, old ? false : 0);
      const second = await sync();
      assert.deepEqual(
        [second.errors, second.conflicts, await waiting(), await panelRows("waiting")],
        [[], [], [], []],
      );
      if (old) {
        assert.deepEqual(second.pushed, [{ kind: "merged", path }]);
        assert.ok((await text(neon.mate, neon.pages.roadmap)).includes("A line saved later."));
      }
    } finally {
      await mark(path, old ? false : 0);
    }
  });

  it("rewrites the links in a note of the person's own left marked, as a teammate renames the page they name, unless a write of it is counted", async function () {
    const page = (
      await neon.mate.client.createPage(
        neon.workspace,
        { teamspace_id: neon.general },
        { title: "Notebook", markdown: "Things to keep.\n" },
      )
    ).id;
    const pulled = await sync();
    assert.deepEqual(pulled.errors, []);
    const path = `${neon.paths.root}/General/Notebook.md`;
    const mine = "Mine/Plans.md";
    await browser.executeObsidian(async ({ app }, mine) => {
      if (app.vault.getFolderByPath("Mine") === null) await app.vault.createFolder("Mine");
      await app.vault.create(mine, "See [[Notebook]].\n");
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
    const old = await before113();
    // Up to 1.12, as two writes that overlapped before the plugin started leave the note, until
    // Obsidian restarts; from 1.13, as a write another plugin holds back before the queue does.
    await mark(mine, old ? true : 1);
    try {
      await neon.mate.client.renamePage(page, "Journal");
      const renamed = await sync();
      assert.deepEqual(
        { errors: renamed.errors, note: await read(mine) },
        old
          ? { errors: [], note: "See [[Journal]].\n" }
          : {
              errors: [
                `Could not update the links in ${mine}: Obsidian is still writing the note; its links are left as they are.`,
              ],
              note: "See [[Notebook]].\n",
            },
      );
    } finally {
      await mark(mine, old ? false : 0);
    }
  });
});
