/**
 * Deleting a folder in Obsidian's file explorer: the sync asks about each note in it, in the
 * panel, and trashes nothing in Neon.
 */

import assert from "node:assert/strict";

import { browser } from "@wdio/globals";
import { after, before, describe, it } from "mocha";

import { edit, listing, seed, type Seed } from "../support/neon";
import {
  connect,
  finished,
  inside,
  menuItem,
  modalButton,
  notices,
  openPanel,
  panelRows,
  read,
  screenshot,
  statusBar,
  sync,
  until,
} from "../support/obsidian";
import { NeonProxy } from "../support/proxy";

const CHAPTERS = ["Hiring", "Leave", "Tools", "Travel"];

/** Shows a file in the file explorer, its folders open. */
async function reveal(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, path) => {
    const leaf = app.workspace.getLeavesOfType("file-explorer")[0]!;
    await app.workspace.revealLeaf(leaf);
    const view = leaf.view as unknown as { revealInFolder(file: unknown): void };
    view.revealInFolder(app.vault.getFileByPath(path)!);
  }, path);
}

/** When the last sync from the panel's controller ended, or 0. */
function lastAt(): Promise<number> {
  return browser.executeObsidian(({ plugins }) => plugins.neonTeamspace.ui?.state.last?.at ?? 0);
}

describe("a folder deleted in the file explorer", function () {
  let neon: Seed;
  let proxy: NeonProxy;
  let folder: string;
  const chapters: Record<string, string> = {};

  before(async function () {
    neon = await seed();
    for (const title of CHAPTERS) {
      chapters[title] = (
        await neon.mate.client.createPage(
          neon.workspace,
          { parent_id: neon.pages.handbook },
          { title, markdown: `About ${title.toLowerCase()}.\n` },
        )
      ).id;
    }
    folder = `${neon.paths.root}/General/Handbook`;
    proxy = await NeonProxy.start();
    await connect(proxy.url, neon.bea.token, [neon.workspace]);
    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    for (const title of CHAPTERS) assert.ok((await read(`${folder}/${title}.md`)) !== null);
  });

  after(async function () {
    await proxy.close();
  });

  it("syncs one note alone from its menu in the file explorer", async function () {
    await edit(
      neon.mate,
      neon.pages.handbook,
      "How the team works.",
      "How the team works, in short.",
    );
    await edit(
      neon.mate,
      neon.pages.roadmap,
      "The first goal is speed.",
      "The first goal is pace.",
    );
    const before = await lastAt();
    await reveal(neon.paths.handbook);
    await menuItem(
      browser.$(`.nav-file-title[data-path="${neon.paths.handbook}"]`),
      "Sync this only",
    );
    await until(
      async () => (await lastAt()) > before,
      `Sync this only did not sync: ${JSON.stringify(await notices())}`,
    );
    const outcome = await finished();
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.pulled, [{ kind: "updated", path: neon.paths.handbook }]);
    assert.equal(await read(neon.paths.handbook), "How the team works, in short.\n");
    assert.ok(
      !((await read(neon.paths.roadmap)) ?? "").includes("pace"),
      "Roadmap was pulled too.",
    );
  });

  it("asks one question per note in the panel, and trashes nothing", async function () {
    // The file explorer shows the folder, and its menu deletes it, after Obsidian's question.
    await reveal(`${folder}/Hiring.md`);
    await menuItem(browser.$(`.nav-folder-title[data-path="${folder}"]`), "Delete");
    const confirm = modalButton("Delete");
    if (await confirm.isExisting()) await confirm.click();
    await until(
      () =>
        browser.executeObsidian(
          ({ app }, path) => app.vault.getFolderByPath(path) === null,
          folder,
        ),
      "The folder was not deleted.",
    );
    await browser.pause(500);

    const deletes = (await inside()).events.filter((event) => event.kind === "delete");
    console.log(`Deletes written down: ${JSON.stringify(deletes)}`);
    assert.deepEqual(
      deletes.map((event) => event.path).sort(),
      CHAPTERS.map((title) => `${folder}/${title}.md`),
      "Not one delete per note.",
    );
    assert.ok(
      deletes.every((event) => event.many === true),
      "The deletes are not marked as many.",
    );

    // The panel tells of each before any sync, and a sync inside the 10 seconds' grace leaves
    // them waiting.
    await openPanel();
    await until(
      async () =>
        (await panelRows("local")).filter((row) => row.tags.includes("deleted")).length === 4,
      `The panel does not list the four deletes: ${JSON.stringify(await panelRows("local"))}`,
    );
    const details = await browser.execute(() =>
      [...document.querySelectorAll(".neon-teamspace-panel .neon-teamspace-detail")].map(
        (detail) => detail.textContent ?? "",
      ),
    );
    assert.equal(
      details.filter((detail) => detail.startsWith("Deleted with more than three others at once."))
        .length,
      4,
      JSON.stringify(details),
    );
    await browser.pause(11_000);

    const outcome = await sync();
    assert.deepEqual(outcome.errors, []);
    assert.deepEqual(outcome.pushed, [], "The sync sent something to Neon.");
    assert.deepEqual(
      outcome.ask.map((item) => [item.kind, item.path]).sort(),
      CHAPTERS.map((title) => ["deleted", `${folder}/${title}.md`]),
    );
    const pages = await listing(neon.mate, neon.workspace);
    for (const title of CHAPTERS)
      assert.equal(
        pages.find((page) => page.id === chapters[title])?.trashed_at ?? null,
        null,
        `${title} went to Neon's trash.`,
      );

    const rows = await panelRows("ask");
    assert.deepEqual(
      rows.map((row) => row.name).sort(),
      CHAPTERS,
      `Not one question per note: ${JSON.stringify(rows)}`,
    );
    for (const row of rows)
      assert.deepEqual(row.buttons, ["Restore the note", "Stop syncing", "Trash in Neon"]);
    assert.match((await statusBar()).text, /^Neon: synced \d\d:\d\d, 4 to look at$/);
    await screenshot("panel-questions");

    await browser
      .$(`.neon-teamspace-panel button[data-neon-key="ask:${chapters.Hiring}:restore"]`)
      .click();
    await until(
      async () => (await panelRows("ask")).length === 3,
      "Answering a question did not settle it.",
    );
    assert.equal(await read(`${folder}/Hiring.md`), "About hiring.\n");
  });
});
